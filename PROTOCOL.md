# Protocol — bus-protocol-demo

Two parts: the **serial format** between the page and the board (line commands in, line-JSON
out), and the **tick schedules**: exactly what the board puts on the pins for each bus, one tick
at a time. The page's simulator (`js/sim.js`, `js/bus.js`) follows the same schedules, and
`tests/firmware_test.py` checks that it produces the same captures as the firmware, tick for tick.

## Link

- USB serial (native USB Serial/JTAG on the XIAO C3), **115200 baud, 8N1**.
- The board prints line-JSON and accepts one-line commands.

## Page → board commands

One per line, case-insensitive, at most 200 characters (a longer line gets an `error` and is not
run). **Addresses and registers are hex** (`48`, `0x48`; a register is `00`–`ff`); counts, rates
and modes are decimal digits only. Byte lists are hex, spaced or run together (`48 69`, `4869` or
`0x48 0x69`), at most 16; a token is one hex digit or an even number of them, so `486` and `-1`
are errors.

```
HELLO?                       repeat the hello line
RATE <ticks/s>               10 … 2000 (default 200: 4 ticks per bit, so 50 bits a second)
PULLUPS <0|1>                the chip's internal pull-ups on SDA and SCL (default 1)
UARTCFG <5-8> <N|E|O> <1|2>  data bits, parity, stop bits (default 8 N 1)
UART <hex bytes>             send the bytes on TX, capture TX and RX
I2CW <addr> <hex bytes>      START, address+W, the bytes, STOP
I2CR <addr> <n> [reg]        [START, address+W, reg, repeated START,] address+R, n bytes, STOP (n 1-16, reg 00-ff)
SPI <mode 0-3> <hex bytes>   CS low, the bytes out on MOSI (MSB first) while MISO is read, CS high
SCAN                         I²C scan at 100 kHz with the chip's I²C hardware
```

A bad command gets an `error` line and changes nothing.

## Board → page: line-JSON

One compact JSON object per line. The page ignores unknown `t` values and extra keys.

### `hello` — at start-up and on HELLO?; `cfg` — after RATE, PULLUPS, UARTCFG
```json
{"t":"hello","role":"bus","proto":1,"rate":200,"tpb":4,"uart":{"bits":8,"parity":"N","stop":1},"pullups":true,
 "pins":{"uart_tx":"D6","uart_rx":"D7","sda":"D4","scl":"D5","sck":"D8","miso":"D9","mosi":"D10","cs":"D3"}}
```

### `part` — while a capture runs, every 32 ticks
```json
{"t":"part","bus":"i2c","from":64,"s":"01100110011001122310233201100110"}
```
`from` is the index of the first tick in `s`. The page draws these as they arrive.

### `cap` — when a capture is complete
```json
{"t":"cap","bus":"i2c","ch":["SCL","SDA"],"tpb":4,"rate":200,"addr":72,"op":"read","reg":0,
 "acks":"AAA","read":"19 40","s":"3333110023320110…"}
```
- `s` — the whole capture, **one hex digit per tick**. Bit *k* of the digit is the level of
  channel `ch[k]` as the board read it back after that tick.
- `tpb` — ticks per bit (4).
- UART adds `cfg` (`"8N1"`) and `sent`.
- I²C adds `addr`, `op` (`read` / `write`), `reg` (if given), `sent` (write), `read` (read),
  and `acks`: one letter per byte the master sent, `A` (ACK) or `N` (NACK). A NACK ends the
  transfer.
- SPI adds `mode`, `sent` and `read` (what MISO carried, byte for byte).

### `scan` and `error`
```json
{"t":"scan","found":[72]}
{"t":"error","msg":"7-bit address 0x00-0x7f"}
```

## Channels

| Bus | bit 0 | bit 1 | bit 2 | bit 3 |
|---|---|---|---|---|
| UART | TX | RX | | |
| I²C | SCL | SDA | | |
| SPI | SCK | MOSI | MISO | CS |

## Tick schedules

Every bit is **4 ticks**. A tick is: set the outputs, wait out the tick, read every channel.

### UART

2 idle bits (high), then for each byte: start bit (0), the data bits **least significant
first**, the parity bit if any (even: makes the number of 1s even; odd: odd), the stop bit(s)
(1); then 2 idle bits. Each bit is 4 ticks of the same level.

### I²C (open drain: 0 = pull low, 1 = let go)

| step | ticks (SCL, SDA) |
|---|---|
| idle | 4 × (1, 1) |
| START | (1, 0) (1, 0) (0, 0) (0, 0) |
| bit *b* | (0, *b*) (1, *b*) (1, *b*) ← read SDA here (0, *b*) |
| ACK from the device | a bit with *b* = 1: the device pulls SDA low |
| repeated START | (0, 1) (1, 1) (1, 0) (0, 0) |
| STOP | (0, 0) (1, 0) (1, 1) (1, 1), then idle |

Bytes go **most significant bit first**. Within a tick the board sets SCL first, then SDA. When
reading, the master lets go of SDA for the 8 data bits and drives the ninth: 0 (ACK) for every
byte but the last, 1 (NACK) for the last.

### SPI (push-pull; CPOL = idle clock level, CPHA = which edge samples)

| step | ticks |
|---|---|
| idle | 4 ticks, CS = 1, SCK = CPOL |
| select | CS = 0 (in mode 0 and 2, MOSI already carries the first bit), then 1 tick |
| bit, CPHA = 0 | SCK active (leading edge: **sample**) · hold · SCK idle and MOSI = next bit (trailing edge: shift) · hold |
| bit, CPHA = 1 | SCK active and MOSI = this bit (leading edge: shift) · hold · SCK idle (trailing edge: **sample**) · hold |
| deselect | 1 tick, CS = 1, then 4 ticks idle |

Within a tick the board writes SCK, then MOSI, then CS. It samples MISO **just before** it moves
the clock, as a flip-flop would: a bit that changes on that very edge is too late. The page's
decoder does the same (it reads each line one tick before the sampling edge).

## The simulated devices

The simulator (and the firmware test) wire these to the pins:

- **I²C sensor at 0x48**, TMP102-like: a pointer register (the first byte of a write) picks one
  of four 16-bit registers: 0 temperature (`19 40`, 25.25 °C), 1 configuration (`60 a0`),
  2 T_low (`4b 00`), 3 T_high (`50 00`). Writes after the pointer fill the register, keeping
  only what a real TMP102 keeps (normal 12-bit mode): the temperature register is read-only;
  the limit registers keep 12 bits (the low 4 bits read 0, so `12 34` reads back `12 30`); in
  the configuration register R1/R0 read `11`, OS reads 0, AL is read-only (it reads the
  inactive level, the inverse of POL: no alert is modelled) and the low nibble reads 0. The EM
  bit is stored, but extended (13-bit) mode is not modelled.
- **The TMP102's timeout**: like the real chip, the simulated sensor drops a transfer (releases
  SDA, waits for a new START) if SCL stays low for 30 ms between START and STOP. That is TI's
  typical figure; a real chip may wait up to 40 ms (no minimum is given). The schedule above
  holds SCL low for at most 3 ticks, so the simulated sensor stops answering at 100 ticks/s or
  slower, while a real one is only sure to at 75 ticks/s or slower. The page warns below
  150 ticks/s.
- **SPI flash**, W25Q-like: `9f` → JEDEC ID `ef 40 18` (a W25Q128; a real W25Q32 answers
  `ef 40 16`, a W25Q64 `ef 40 17`), `05` → status `00`, anything else `ff`. It samples MOSI on **rising** SCK edges and changes MISO on **falling** ones, as the
  real chip does, so it answers in modes 0 and 3 and returns garbage in 1 and 2.
- **Loopback jumpers**: D6 → D7 (UART), D10 → D9 (SPI).
- Faults the page can switch on: no jumper, no external pull-ups (and PULLUPS 0 for none at
  all), the sensor at another address or absent, nothing on MISO, a glitch on the data line.
  The glitch is two one-tick spikes per capture, placed so the lesson shows (`GLITCH` in
  `js/bus.js`): UART, one on the sampling point of data bit 2 of the first byte and one
  between sampling points; I²C, SDA pulled low once while SCL is low (ignored) and once while
  SCL is high (a START, then a STOP); SPI, one on MISO just before a sampling edge in the
  second byte and one just after it.

## Installing (the Firmware tab)

Not part of the bus protocol: this is how the page gets `code.py` onto a board, over the same
port. It is CircuitPython's raw REPL (the exchange Thonny and mpremote use):

| step | page sends | expects |
|---|---|---|
| interrupt | `\r\x03\x03` (up to 4×, with `\r` and `\x02` fallbacks) | `>>> ` |
| enter raw | `\r\x01` | `raw REPL; CTRL-B to exit\r\n>` |
| exec | code in 128-byte chunks, 8 ms apart, then `\x04` | `OK` · stdout · `\x04` · stderr · `\x04` · `>` |
| write | `code.py.new` in 384-byte `f.write()` chunks, then its size and CRC32 checked on the board | |
| swap | an existing `code.py` that is not this firmware is renamed `code.py.bak`; then `code.py.new` → `code.py` | `new`, `backed-up` or `replaced-ours` |
| exit raw | `\r\x02` | `>>> ` |
| soft reboot | `\x04` at the friendly prompt | boot output until `{"t":"hello"` (15 s max) |

The write is verified by size and CRC32 on the board before it replaces `code.py`, so an
interrupted install leaves the old `code.py` in place. If the board does not report itself as a
XIAO ESP32-C3, the page asks before writing anything. A bare board (no REPL)
gets CircuitPython first through `flasher/` (esptool-js).

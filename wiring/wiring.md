# Wiring — bus-protocol-demo

Source of truth for the page's wiring table. One Seeed XIAO ESP32-C3 on USB, jumper wires, and
optionally an I²C sensor and an SPI flash chip. Everything is 3.3 V.

## Pin names

| This doc says | Printed on the board | ESP32-C3 GPIO | Used for |
|---|---|---|---|
| D3 | D3 / A3 | GPIO5 | SPI CS |
| D4 | D4 / SDA | GPIO6 | I²C SDA |
| D5 | D5 / SCL | GPIO7 | I²C SCL |
| D6 | D6 / TX | GPIO21 | UART TX |
| D7 | D7 / RX | GPIO20 | UART RX |
| D8 | D8 / SCK | GPIO8 | SPI SCK (strapping pin) |
| D9 | D9 / MISO | GPIO9 | SPI MISO (strapping pin, BOOT button) |
| D10 | D10 / MOSI | GPIO10 | SPI MOSI |

D8 and D9 are sampled at reset to choose the boot mode. A device that holds D9 low while the
board resets puts it in its bootloader: unplug MISO, press reset, plug it back.

## Minimum: two jumpers

| From | To | For |
|---|---|---|
| D6 | D7 | UART loopback: RX reads what TX sends |
| D10 | D9 | SPI loopback: MISO reads what MOSI sends |

I²C needs no jumper to try: with nothing attached every address gets a NACK, which is a lesson
in itself.

## I²C sensor

| Sensor pin | XIAO pin |
|---|---|
| VCC | 3V3 |
| GND | GND |
| SDA | D4, and 4.7 kΩ to 3V3 |
| SCL | D5, and 4.7 kΩ to 3V3 |

Many breakouts already carry the pull-ups. The chip's internal pull-ups (about 45 kΩ) are enough
at the demo's slow speed but not for **Scan the bus**, which runs at 100 kHz. A TMP102 at 0x48
matches the simulator; with anything else, scan first and use its address.

A TMP102 (like many SMBus-style sensors) gives up on a transfer if SCL stays low too long:
30 ms typical, 40 ms at most, per TI's datasheet (no minimum is given). The demo holds SCL low
for at most 3 ticks: 15 ms at the default 200 ticks/s. At 75 ticks/s or slower (40 ms) a real
sensor always gives up; around 100 ticks/s it may or may not. Keep I²C at 150 ticks/s or
faster (the page warns below that).

## SPI flash (W25Q-series, 3.3 V)

A W25Q128 answers the JEDEC ID command (`9f`) with `ef 40 18`, which is what the simulator
shows; the last byte is the size, so a W25Q32 gives `ef 40 16` and a W25Q64 `ef 40 17`.

| Flash pin | XIAO pin |
|---|---|
| VCC | 3V3 |
| GND | GND |
| CLK | D8 |
| DI | D10 |
| DO | D9 |
| /CS | D3 |
| /WP, /HOLD | 3V3 |

Remove the D10–D9 loopback jumper first.

## Optional: LEDs on the lines

An LED and 1 kΩ resistor from a line to GND shows its level as the bits go by at 50 bits a
second. Good lines for it: D6 (UART TX), D10 (MOSI), D8 (SCK) and D3 (CS), which the board
drives hard.

- **Not on D9 (MISO).** D9 is the BOOT strapping pin: at reset only a weak pull-up holds it high,
  and an LED to GND can drag it low enough that the board starts in its bootloader instead of
  running the demo. If you want to see MISO, use an LED from 3V3 through 1 kΩ to D9 (it lights
  when the line is low), or add it after the board has booted.
- **On SDA/SCL only with the external 4.7 kΩ pull-ups fitted**, and then through 10 kΩ with a
  bright LED. On the internal pull-ups alone (about 45 kΩ) an LED holds the line near its own
  forward voltage, which reads as 0: every transfer fails.

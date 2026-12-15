# bus-protocol-demo

A browser demo of the wired buses that sit between a sensor and a radio: **UART**, **I²C** and
**SPI**, sent in slow motion by a Seeed XIAO ESP32-C3 on real pins. The board bit-bangs each bus
one tick at a time (4 ticks per bit, 50 bits a second by default) and reads back what the wires
actually carry; the page draws every tick as a timing diagram and decodes it the way a logic
analyser does. Over Web Serial, no install, no server.

**Live page:** <https://interactive-hardware-interfacing.github.io/bus-protocol-demo/>
· **Try without hardware** runs the whole page against a built-in simulator.

Part of [Interactive Hardware Interfacing](https://interactive-hardware-interfacing.github.io/).
Self-contained: copies nothing from the other demos at runtime.

## What you see

- **On the wires**: every channel as a waveform, drawn as the ticks arrive, with the decoded
  fields on top: start and stop bits and the receiver's sampling points (UART); START, address,
  R/W, ACK/NACK, data, repeated START and STOP (I²C); CS and the bytes each way (SPI).
- **Decoded**: the same fields as a table (bit position, hex, binary, character, a note).
- **Receiver** settings that change only how the page reads the capture: a UART receiver at the
  wrong baud rate, an SPI decoder in the wrong mode.
- **Tiles**: payload bytes, bits or clocks on the wire, efficiency, and how long the transfer
  would take at a real bus speed.
- **Simulated wiring** (simulator only): pull the loopback jumper, remove the I²C pull-ups, move
  or remove the sensor, put nothing on MISO, add a glitch.

Things to try are on the page (*What to look for*) and on the About tab.

## Hardware

One XIAO ESP32-C3 and jumper wires: D6→D7 for UART, D10→D9 for SPI. Optionally a 3.3 V I²C
sensor on D4/D5 with 4.7 kΩ pull-ups (a TMP102 at 0x48 matches the simulator, including its bus timeout of about 30 ms: keep I²C at 150 ticks/s or faster) and a W25Q-series
SPI flash on D8/D9/D10/D3. See [`wiring/wiring.md`](wiring/wiring.md).

## Putting the firmware on the board

The page does it: **Firmware** tab → **Install firmware** → pick the port. It writes
[`firmware/bus/code.py`](firmware/bus/code.py) through CircuitPython's raw REPL, verifies size and
CRC32 on the board, keeps any other `code.py` it finds as `code.py.bak`, reboots it and waits for
its hello line. A bare board needs CircuitPython
once (the same tab flashes it with esptool-js, kept in [`flasher/`](flasher/)).

## Driving it without the page

Any serial terminal at 115200: type `I2CR 48 2 00` or `SPI 0 9f 00 00 00` and read the JSON that
comes back. Commands, the line format and the exact tick schedule of each bus are in
[`PROTOCOL.md`](PROTOCOL.md).

## What's in the repo

| Path | What it is |
|---|---|
| `index.html`, `css/`, `js/app.js` | The page: controls, timing diagram, decoded table, Hardware / Firmware / About views. |
| `js/bus.js` | The buses with no DOM: tick schedules, simulated wires and devices, decoders. |
| `js/bridge.js`, `js/sim.js` | Web Serial reader for the board's line-JSON, and the simulator that stands in for the board. |
| `js/install.js`, `js/device/`, `flasher/` | The Firmware tab (CircuitPython raw REPL; esptool-js for bare boards). |
| `js/views.js`, `js/presenter.js` | Tabbed views and presenter mode (as in the other demos). |
| `firmware/bus/code.py` | The board's firmware, one CircuitPython file. |
| `tests/` | See [Checks](#checks). |
| `fonts/`, `favicon.svg` | Self-hosted fonts (OFL-1.1) and the tab icon. |

## Run locally

```
python -m http.server 8000
```

then open <http://localhost:8000/>. Web Serial needs HTTPS or localhost; ES modules won't load
from `file://`.

## Checks

`.github/workflows/check.yml` runs on every push and pull request, and the Pages deploy
(`pages.yml`) runs it first and only publishes if it passes. None of it needs a board:

| check | runs |
|---|---|
| page files | `node tests/check_imports.mjs`: modules parse, imports and element ids resolve, nothing loads (or is imported, in `js/` and `flasher/`) from another site, and the page's Content-Security-Policy hash matches its inline style |
| decoders | `node tests/decode_test.mjs`: every UART format (5–8 bits, N/E/O, 1–2 stop), every SPI mode, I²C writes, register reads, NACKs, missing pull-ups, wrong baud rates and wrong modes, through encoder and decoder; the ticks each UART dot marks; what each glitch does; the TMP102's register rules and timeout; the tiles' byte and clock counts; which board lines the page accepts |
| firmware | `python tests/firmware_test.py`: `code.py` on mocked CircuitPython modules wired to simulated devices (`tests/busworld.py`), checked for the right ACKs and bytes, refused commands, over-long lines and read-after-wait timing, and compared **tick for tick** (and error message for error message) with the page's simulator on the cases in `tests/cases.json`; also the Python the installer runs on the board to swap `code.py` in place |
| page | `python tests/page_test.py`: headless Chrome through all three buses in the simulator, the faults, the speed warning, the serial-log command box and the exports; a fake serial port feeding malformed lines and another demo's firmware; the flasher with the vendored esptool-js; a phone-width layout; fails on any script error, console error, CSP violation or request to another site |

The hardware test is still you and the board.

## Browser support

Chrome or Edge on a laptop or desktop. The simulator works anywhere.

## License

GPL-2.0 (see [`LICENSE`](LICENSE)), except `flasher/`, which is Apache-2.0 because it bundles
esptool-js; see [`LICENSES.md`](LICENSES.md). Maintained by [LC Linkous](https://github.com/LC-Linkous).

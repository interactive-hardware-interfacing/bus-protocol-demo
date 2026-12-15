# code.py — bus-protocol-demo firmware for a Seeed XIAO ESP32-C3 (CircuitPython 9 or later;
# every module and call it uses was checked against CircuitPython 11.0's source for this board)
#
# The board is a slow-motion bus master. It bit-bangs UART, I2C or SPI on real pins, one
# "tick" at a time (default 200 ticks/s, so 50 bits a second: slow enough to watch on LEDs),
# and after every tick it reads back what the wires actually carry. The page gets those
# levels and decodes them, so what it shows is what was on the pins: a missing pull-up, a
# loose jumper, or a device that answers NACK shows up as it really is.
#
# Every bit takes 4 ticks (see PROTOCOL.md for the exact schedule of each bus). Wiring:
#   UART  TX = D6 (out), RX = D7 (in)      jumper D6 → D7 for a loopback, or a real device
#   I2C   SDA = D4, SCL = D5 (open drain)  4.7 kΩ pull-ups to 3V3 (the internal ones, about
#                                          45 kΩ, are enough at this speed; PULLUPS 0 turns them off)
#   SPI   SCK = D8, MISO = D9, MOSI = D10, CS = D3     jumper D10 → D9 for a loopback
#
# Commands, one per line (see PROTOCOL.md):
#   HELLO?                       the hello line again
#   RATE <ticks/s>               10 … 2000
#   UARTCFG <5-8> <N|E|O> <1|2>  frame format, default 8 N 1
#   PULLUPS <0|1>                the chip's internal pull-ups on the I2C lines, default on
#   UART <hex bytes>             send bytes, capture TX and RX
#   I2CW <addr> <hex bytes>      write transaction
#   I2CR <addr> <n> [reg]        read n bytes (after writing reg, with a repeated START, if given)
#   SPI <mode 0-3> <hex bytes>   full-duplex transfer with CS
#   SCAN                         I2C scan at full speed with the hardware peripheral
#
# Output: line-JSON. {"t":"hello"}, {"t":"part"} while a capture runs, {"t":"cap"} when it is
# done, {"t":"scan"}, {"t":"cfg"}, {"t":"error"}.

import sys
import time
import json
import board
import digitalio
import supervisor

PROTO = 1
TPB = 4               # ticks per bit
MAX_BYTES = 16        # per command, so a capture stays a few thousand ticks
PART_EVERY = 32       # ticks per progress line
RATE = 200            # ticks per second (the RATE command changes it)

UART_CFG = {"bits": 8, "parity": "N", "stop": 1}
INTERNAL_PULL = True  # the ESP32-C3's own pull-ups on SDA and SCL

PINS = {"uart_tx": "D6", "uart_rx": "D7", "sda": "D4", "scl": "D5", "sck": "D8", "miso": "D9", "mosi": "D10", "cs": "D3"}


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")))
    sys.stdout.write("\n")


def hello(t="hello"):
    emit({"t": t, "role": "bus", "proto": PROTO, "rate": RATE, "tpb": TPB, "uart": UART_CFG, "pullups": INTERNAL_PULL, "pins": PINS})


# ---- pins ---------------------------------------------------------------------------------

def out_pin(name, value):
    p = digitalio.DigitalInOut(getattr(board, name))
    p.switch_to_output(value=value)
    return p


def in_pin(name):
    p = digitalio.DigitalInOut(getattr(board, name))
    p.switch_to_input(pull=digitalio.Pull.UP)
    return p


class OpenDrain:
    """An I2C line: drive low, or let go and let the pull-up raise it."""

    def __init__(self, name):
        self.name = name
        self.p = digitalio.DigitalInOut(getattr(board, name))
        self.low = True
        self.set(1)

    def release(self):
        self.p.switch_to_input(pull=digitalio.Pull.UP if INTERNAL_PULL else None)

    def set(self, v):
        if v:
            if self.low:
                self.release()
                self.low = False
        elif not self.low:
            self.p.switch_to_output(value=False)
            self.low = True

    @property
    def value(self):
        return False if self.low else self.p.value

    def deinit(self):
        self.p.deinit()


uart_tx = out_pin(PINS["uart_tx"], True)
uart_rx = in_pin(PINS["uart_rx"])
sda = OpenDrain(PINS["sda"])
scl = OpenDrain(PINS["scl"])
sck = out_pin(PINS["sck"], False)
mosi = out_pin(PINS["mosi"], False)
miso = in_pin(PINS["miso"])
cs = out_pin(PINS["cs"], True)


# ---- the tick clock and the capture --------------------------------------------------------

class Capture:
    """Holds the line levels read after every tick, as one hex digit per tick."""

    def __init__(self, bus, channels):
        self.bus = bus
        self.channels = channels
        self.s = []
        self.sent = 0
        self.next = time.monotonic_ns()
        self.period = 1_000_000_000 // RATE

    def tick(self, read):
        # the outputs are already set: wait out the rest of this tick, THEN read the wires, so a
        # slow edge (a weak pull-up, a long wire) has the whole tick to settle, as PROTOCOL.md says
        self.next += self.period
        while time.monotonic_ns() < self.next:
            pass
        mask = read()
        self.s.append("0123456789abcdef"[mask])
        if len(self.s) - self.sent >= PART_EVERY:
            emit({"t": "part", "bus": self.bus, "from": self.sent, "s": "".join(self.s[self.sent:])})
            self.sent = len(self.s)
        return mask

    def text(self):
        return "".join(self.s)


# ---- UART ---------------------------------------------------------------------------------

def uart_frame_bits(byte):
    bits = [0]  # start bit
    data = [(byte >> i) & 1 for i in range(UART_CFG["bits"])]  # LSB first
    bits += data
    if UART_CFG["parity"] != "N":
        ones = sum(data)
        bits.append(ones & 1 if UART_CFG["parity"] == "E" else 1 - (ones & 1))
    bits += [1] * UART_CFG["stop"]
    return bits


def uart(data):
    cap = Capture("uart", ["TX", "RX"])

    def level(v):
        uart_tx.value = bool(v)
        cap.tick(lambda: (1 if v else 0) | (2 if uart_rx.value else 0))

    for _ in range(2 * TPB):  # idle before
        level(1)
    for b in data:
        for bit in uart_frame_bits(b):
            for _ in range(TPB):
                level(bit)
    for _ in range(2 * TPB):  # idle after
        level(1)
    cfg = "%d%s%d" % (UART_CFG["bits"], UART_CFG["parity"], UART_CFG["stop"])
    emit({"t": "cap", "bus": "uart", "ch": cap.channels, "tpb": TPB, "rate": RATE, "cfg": cfg, "sent": hexs(data), "s": cap.text()})


# ---- I2C ----------------------------------------------------------------------------------

class I2CMaster:
    """Slow-motion I2C. Each bit: SCL low and set SDA, SCL high, SCL high (sample), SCL low."""

    def __init__(self):
        self.cap = Capture("i2c", ["SCL", "SDA"])

    def t(self, c, d):
        scl.set(c)
        sda.set(d)
        mask = self.cap.tick(lambda: (1 if scl.value else 0) | (2 if sda.value else 0))
        return bool(mask & 2)

    def idle(self, n=TPB):
        for _ in range(n):
            self.t(1, 1)

    def start(self):
        self.t(1, 0)
        self.t(1, 0)
        self.t(0, 0)
        self.t(0, 0)

    def restart(self):
        self.t(0, 1)
        self.t(1, 1)
        self.t(1, 0)
        self.t(0, 0)

    def stop(self):
        self.t(0, 0)
        self.t(1, 0)
        self.t(1, 1)
        self.t(1, 1)

    def bit(self, b):
        self.t(0, b)
        self.t(1, b)
        got = self.t(1, b)
        self.t(0, b)
        return 1 if got else 0

    def write_byte(self, v):
        for i in range(7, -1, -1):
            self.bit((v >> i) & 1)
        return self.bit(1) == 0  # ACK: the device pulls SDA low on the ninth clock

    def read_byte(self, ack):
        v = 0
        for _ in range(8):
            v = (v << 1) | self.bit(1)
        self.bit(0 if ack else 1)
        return v


def i2c_write(addr, data):
    m = I2CMaster()
    acks = []
    m.idle()
    m.start()
    acks.append(m.write_byte((addr << 1) | 0))
    if acks[0]:
        for b in data:
            acks.append(m.write_byte(b))
            if not acks[-1]:
                break
    m.stop()
    m.idle()
    emit({"t": "cap", "bus": "i2c", "ch": m.cap.channels, "tpb": TPB, "rate": RATE, "addr": addr, "op": "write",
          "sent": hexs(data), "acks": "".join("A" if a else "N" for a in acks), "s": m.cap.text()})


def i2c_read(addr, n, reg=None):
    m = I2CMaster()
    acks = []
    got = []
    m.idle()
    m.start()
    if reg is not None:
        acks.append(m.write_byte((addr << 1) | 0))
        if acks[-1]:
            acks.append(m.write_byte(reg))
        if all(acks):
            m.restart()
    if all(acks):
        acks.append(m.write_byte((addr << 1) | 1))
        if acks[-1]:
            for i in range(n):
                got.append(m.read_byte(i < n - 1))
    m.stop()
    m.idle()
    out = {"t": "cap", "bus": "i2c", "ch": m.cap.channels, "tpb": TPB, "rate": RATE, "addr": addr, "op": "read",
           "acks": "".join("A" if a else "N" for a in acks), "read": hexs(got), "s": m.cap.text()}
    if reg is not None:
        out["reg"] = reg
    emit(out)


def scan():
    """Full-speed scan with the hardware I2C peripheral: the bit-banged pins step aside for it."""
    import busio
    sda.deinit()
    scl.deinit()
    found = []
    try:
        bus = busio.I2C(getattr(board, PINS["scl"]), getattr(board, PINS["sda"]), frequency=100000)
        try:
            while not bus.try_lock():
                pass
            found = bus.scan()
            bus.unlock()
        finally:
            bus.deinit()
    except Exception as ex:  # no external pull-ups: busio refuses to start (the internal ones are off once the pins are released)
        emit({"t": "error", "msg": "scan failed: %s (are the SDA/SCL pull-ups fitted?)" % ex})
    sda.__init__(PINS["sda"])
    scl.__init__(PINS["scl"])
    emit({"t": "scan", "found": found})


# ---- SPI ----------------------------------------------------------------------------------

def spi(mode, data):
    cpol, cpha = (mode >> 1) & 1, mode & 1
    cap = Capture("spi", ["SCK", "MOSI", "MISO", "CS"])
    state = {"sck": cpol, "mosi": 0, "cs": 1}

    def t(**kw):
        # sample MISO just before moving the clock (that is, at the end of the previous tick), as a
        # flip-flop does: a bit the device changes on this very edge is too late for it
        before = 1 if miso.value else 0
        state.update(kw)
        sck.value = bool(state["sck"])   # this order (SCK, MOSI, CS) is part of the schedule
        mosi.value = bool(state["mosi"])
        cs.value = bool(state["cs"])
        cap.tick(lambda: state["sck"] | (state["mosi"] << 1) | ((1 if miso.value else 0) << 2) | (state["cs"] << 3))
        return before

    idle, active = cpol, 1 - cpol
    flat = [(b >> (7 - i)) & 1 for b in data for i in range(8)]
    got = []
    for _ in range(TPB):
        t()
    t(cs=0, mosi=flat[0] if (flat and cpha == 0) else 0)  # CPHA 0: the first bit is out as CS falls
    t()
    v = 0
    for k, bit in enumerate(flat):
        if cpha == 0:
            v = (v << 1) | t(sck=active)                          # leading edge: both sides sample
            t()
            t(sck=idle, mosi=flat[k + 1] if k + 1 < len(flat) else 0)  # trailing edge: both sides shift
            t()
        else:
            t(sck=active, mosi=bit)                               # leading edge: both sides shift
            t()
            v = (v << 1) | t(sck=idle)                            # trailing edge: both sides sample
            t()
        if k % 8 == 7:
            got.append(v)
            v = 0
    t()
    t(cs=1)
    for _ in range(TPB):
        t()
    emit({"t": "cap", "bus": "spi", "ch": cap.channels, "tpb": TPB, "rate": RATE, "mode": mode, "sent": hexs(data), "read": hexs(got), "s": cap.text()})


# ---- commands -----------------------------------------------------------------------------

def hexs(bs):
    return " ".join("%02x" % b for b in bs)


HEXDIGITS = "0123456789abcdef"


def is_hex(s):
    return len(s) > 0 and all(c in HEXDIGITS for c in s.lower())


def parse_bytes(parts):
    """Hex bytes, spaced or run together: "48 65 6c", "48656c", "0x48 0x65"; a lone digit is one byte.
    Anything else (a sign, an odd run like "486", a stray letter) is an error, not a guess."""
    out = []
    for p in parts:
        q = p[2:] if p.lower().startswith("0x") else p
        if not is_hex(q) or (len(q) > 1 and len(q) % 2):
            raise ValueError('"%s" is not hex bytes' % p)
        if len(q) == 1:
            out.append(int(q, 16))
        for i in range(0, len(q) - 1, 2):
            out.append(int(q[i:i + 2], 16))
    if len(out) > MAX_BYTES:
        raise ValueError("at most %d bytes" % MAX_BYTES)
    return out


def num(s):
    """Addresses and registers are hex, with or without 0x: 48, 0x48 and 0X48 are all 72."""
    q = s[2:] if s.lower().startswith("0x") else s
    if not is_hex(q):
        raise ValueError('"%s" is not a hex number' % s)
    return int(q, 16)


def dec(s):
    """Counts, rates, modes: decimal digits only (no sign, no point)."""
    if not s or not all(c in "0123456789" for c in s):
        raise ValueError('"%s" is not a decimal number' % s)
    return int(s)


def command(line):
    global RATE, INTERNAL_PULL
    parts = line.split()
    if not parts:
        return
    op = parts[0].upper()
    try:
        if op == "HELLO?":
            hello()
        elif op == "RATE" and len(parts) == 2:
            r = dec(parts[1])
            if not 10 <= r <= 2000:
                raise ValueError("rate 10-2000 ticks/s")
            RATE = r
            hello("cfg")
        elif op == "PULLUPS" and len(parts) == 2 and parts[1] in ("0", "1"):
            INTERNAL_PULL = parts[1] == "1"
            for line_ in (scl, sda):
                if not line_.low:
                    line_.release()
            hello("cfg")
        elif op == "UARTCFG" and len(parts) == 4:
            bits, par, stop = dec(parts[1]), parts[2].upper(), dec(parts[3])
            if bits not in (5, 6, 7, 8) or par not in ("N", "E", "O") or stop not in (1, 2):
                raise ValueError("UARTCFG <5-8> <N|E|O> <1|2>")
            UART_CFG.update(bits=bits, parity=par, stop=stop)
            hello("cfg")
        elif op == "UART" and len(parts) >= 2:
            data = parse_bytes(parts[1:])
            if UART_CFG["bits"] < 8 and any(b >> UART_CFG["bits"] for b in data):
                raise ValueError("a byte does not fit in %d data bits" % UART_CFG["bits"])
            uart(data)
        elif op == "I2CW" and len(parts) >= 2:
            addr = num(parts[1])
            if not 0 <= addr <= 0x7F:
                raise ValueError("7-bit address 0x00-0x7f")
            i2c_write(addr, parse_bytes(parts[2:]))
        elif op == "I2CR" and len(parts) in (3, 4):
            addr, n = num(parts[1]), dec(parts[2])
            reg = num(parts[3]) if len(parts) == 4 else None
            if not 0 <= addr <= 0x7F or not 1 <= n <= MAX_BYTES or not (reg is None or 0 <= reg <= 0xFF):
                raise ValueError("I2CR <addr 0x00-0x7f> <n 1-%d> [reg 0x00-0xff]" % MAX_BYTES)
            i2c_read(addr, n, reg)
        elif op == "SPI" and len(parts) >= 3:
            mode = dec(parts[1])
            if mode not in (0, 1, 2, 3):
                raise ValueError("SPI mode 0-3")
            spi(mode, parse_bytes(parts[2:]))
        elif op == "SCAN":
            scan()
        else:
            emit({"t": "error", "msg": "commands: HELLO? | RATE <n> | PULLUPS <0|1> | UARTCFG <bits> <N|E|O> <stop> | UART <hex> | I2CW <addr> <hex> | I2CR <addr> <n> [reg] | SPI <mode> <hex> | SCAN"})
    except ValueError as ex:
        emit({"t": "error", "msg": str(ex)})
    except Exception as ex:  # anything else is a bug, but it must not stop the firmware (Ctrl-C still does)
        emit({"t": "error", "msg": "%s: %s" % (type(ex).__name__, ex)})


MAX_LINE = 200


def main():
    hello()
    line = ""
    too_long = False
    while True:
        while supervisor.runtime.serial_bytes_available:
            c = sys.stdin.read(1)
            if c in "\r\n":
                if too_long:  # never run the front of a line that was cut off
                    emit({"t": "error", "msg": "line too long (at most %d characters)" % MAX_LINE})
                elif line.strip():
                    command(line.strip())
                line = ""
                too_long = False
            elif len(line) < MAX_LINE:
                line += c
            else:
                too_long = True
        time.sleep(0.001)


if __name__ == "__main__":
    main()

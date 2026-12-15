"""
busworld.py — mock CircuitPython modules wired to simulated buses, so firmware/bus/code.py can
run on a laptop. The devices are line-for-line ports of the ones in js/bus.js (the demo I2C
sensor at 0x48, the W25Q-style SPI flash, the UART and SPI loopback jumpers), so the firmware's
captures can be compared tick for tick with the page's simulator.
"""
import sys
import types

TMP102_TIMEOUT_MS = 30  # js/bus.js: SCL low this long between START and STOP and the chip drops the transfer


def tmp102_keep(ptr, which, b, regs):
    """js/bus.js tmp102Keep: what a TMP102 keeps of a written byte (None = ignored)."""
    if ptr == 0:
        return None
    if ptr == 1:
        if which == 0:
            return (b & 0x1F) | 0x60
        pol = (regs[1][0] >> 2) & 1
        return (b & 0xD0) | (0 if pol else 0x20)
    return b & 0xF0 if which == 1 else b


class I2CDevice:
    def __init__(self, addr=0x48):
        self.addr = addr
        self.regs = [[0x19, 0x40], [0x60, 0xA0], [0x4B, 0x00], [0x50, 0x00]]
        self.ptr = 0
        self.timeouts = 0
        self.reset()

    def timeout(self, low_ms):
        if self.state != "idle" and low_ms >= TMP102_TIMEOUT_MS:
            self.reset()
            self.timeouts += 1
        return self.drive

    def reset(self):
        self.state, self.bits, self.n, self.drive = "idle", 0, 0, 1
        self.reading, self.idx, self.first, self.tx, self.mack = False, 0, True, 0, 1

    def update(self, scl_old, sda_old, scl, sda):
        if scl_old and scl and sda_old and not sda:  # START
            self.reset()
            self.state = "addr"
            return self.drive
        if scl_old and scl and not sda_old and sda:  # STOP
            self.reset()
            return self.drive
        if self.state == "idle":
            return self.drive
        if not scl_old and scl:  # rising: sample
            if self.state in ("addr", "write"):
                self.bits = (self.bits << 1) | sda
                self.n += 1
            elif self.state == "masterAck":
                self.mack = sda
        elif scl_old and not scl:  # falling: move on
            if self.state in ("addr", "write") and self.n == 8:
                b = self.bits & 0xFF
                self.bits, self.n = 0, 0
                if self.state == "addr":
                    if (b >> 1) != self.addr:
                        self.state, self.drive = "idle", 1
                        return 1
                    self.reading = (b & 1) == 1
                    self.state, self.drive, self.first, self.idx = "ack", 0, True, 0
                else:
                    if self.first:
                        self.ptr, self.first, self.idx = b & 3, False, 0
                    else:
                        keep = tmp102_keep(self.ptr, self.idx & 1, b, self.regs)
                        if keep is not None:
                            self.regs[self.ptr][self.idx & 1] = keep
                        self.idx += 1
                    self.state, self.drive = "ack", 0
            elif self.state == "ack":
                if self.reading:
                    self.tx = self.regs[self.ptr][self.idx & 1]
                    self.idx += 1
                    self.state, self.drive, self.n = "read", (self.tx >> 7) & 1, 1
                else:
                    self.state, self.drive = "write", 1
            elif self.state == "read":
                if self.n == 8:
                    self.state, self.drive = "masterAck", 1
                else:
                    self.drive = (self.tx >> (7 - self.n)) & 1
                    self.n += 1
            elif self.state == "masterAck":
                if self.mack == 0:
                    self.tx = self.regs[self.ptr][self.idx & 1]
                    self.idx += 1
                    self.state, self.drive, self.n = "read", (self.tx >> 7) & 1, 1
                else:
                    self.state, self.drive = "idle", 1
        return self.drive


class SPIDevice:
    def __init__(self, kind="flash"):
        self.kind = kind
        self.out = 1
        self.loaded = 0
        self.reset()

    def reset(self):
        self.rx, self.rises, self.queue, self.cur, self.cmd = 0, 0, [], 0xFF, None

    def present(self):
        if self.rises % 8 == 0 and self.rises > 0 and self.loaded != self.rises:
            self.cur = self.queue.pop(0) if self.queue else 0xFF
            self.loaded = self.rises
        self.out = (self.cur >> (7 - (self.rises % 8))) & 1

    def update(self, old, now):
        if self.kind != "flash":
            return
        if old["cs"] and not now["cs"]:
            self.reset()
            self.loaded = 0
            self.present()
            return
        if not old["cs"] and now["cs"]:
            self.out = 1
            return
        if now["cs"]:
            return
        if not old["sck"] and now["sck"]:
            self.rx = (self.rx << 1) | now["mosi"]
            self.rises += 1
            if self.rises % 8 == 0:
                b = self.rx & 0xFF
                self.rx = 0
                if self.cmd is None:
                    self.cmd = b
                    if b == 0x9F:
                        self.queue += [0xEF, 0x40, 0x18]
                    elif b == 0x05:
                        self.queue.append(0x00)
        if old["sck"] and not now["sck"]:
            self.present()

    def miso(self, mosi, cs):
        if self.kind == "loopback":
            return mosi
        return self.out if (self.kind == "flash" and not cs) else 1


class World:
    """The wires. Pin names are the XIAO's (D0…D10)."""

    def __init__(self, uart_loop=True, pullups=True, i2c_addr=0x48, spi_dev="flash"):
        self.uart_loop, self.pullups = uart_loop, pullups
        self.dev = I2CDevice(i2c_addr) if i2c_addr is not None else None
        self.spi = SPIDevice(spi_dev)
        self.out = {}            # push-pull outputs: pin → level
        self.od = {"D4": 1, "D5": 1}  # open-drain masters: 1 = released
        self.dsda = 1
        self.scl, self.sda = 1, 1
        self.spi_state = {"sck": 0, "mosi": 0, "cs": 1}
        self.internal = True  # the chip's internal pull-ups on SDA/SCL (set by the firmware)
        self.now = lambda: 0  # the mocked clock, in ns (install() connects it; reading it does not move it)
        self.t_fall = None    # when SCL last went low
        self.resolve()

    def resolve(self):
        up = 1 if (self.pullups or self.internal) else 0
        scl = self.od["D5"] and up
        if self.scl and not scl:
            self.t_fall = self.now()
        elif scl:
            self.t_fall = None
        self.scl = scl
        self.sda = self.od["D4"] and self.dsda and up

    def check_timeout(self):
        """The TMP102 gives up if SCL has been low too long. Checked whenever the firmware next
        touches the I2C lines, which is always before the next edge the device could see."""
        if self.dev and self.t_fall is not None and not self.scl:
            self.dsda = self.dev.timeout((self.now() - self.t_fall) / 1e6)
            self.resolve()

    def drive(self, pin, level):
        level = 1 if level else 0
        if pin in ("D4", "D5"):  # I2C: open drain
            self.check_timeout()
            if self.od[pin] == level:
                return
            self.od[pin] = level
            old_scl, old_sda = self.scl, self.sda
            self.resolve()
            if self.dev:
                self.dsda = self.dev.update(old_scl, old_sda, self.scl, self.sda)
                self.resolve()
            return
        self.out[pin] = level
        key = {"D8": "sck", "D10": "mosi", "D3": "cs"}.get(pin)
        if key and self.spi_state[key] != level:
            old = dict(self.spi_state)
            self.spi_state[key] = level
            self.spi.update(old, dict(self.spi_state))

    def read(self, pin):
        if pin == "D7":
            return self.out.get("D6", 1) if self.uart_loop else 1
        if pin in ("D4", "D5"):
            self.check_timeout()
            return self.sda if pin == "D4" else self.scl
        if pin == "D9":
            return self.spi.miso(self.spi_state["mosi"], self.spi_state["cs"])
        return self.out.get(pin, 1)


def install(world):
    """Put mock board, digitalio, busio, supervisor and a fast clock into sys.modules."""
    board = types.ModuleType("board")
    for n in ["D%d" % i for i in range(11)]:
        setattr(board, n, n)
    board.SDA, board.SCL = "D4", "D5"

    digitalio = types.ModuleType("digitalio")

    class Pull:
        UP, DOWN = "up", "down"

    class DigitalInOut:
        def __init__(self, pin):
            self.pin = pin
            self.output = False

        def switch_to_output(self, value=False):
            self.output = True
            world.drive(self.pin, value)

        def switch_to_input(self, pull=None):
            self.output = False
            if self.pin in ("D4", "D5"):
                world.check_timeout()
                world.internal = pull == Pull.UP
                world.drive(self.pin, 1)  # released: the pull-up (if any) wins
                world.resolve()

        @property
        def value(self):
            return bool(world.read(self.pin))

        @value.setter
        def value(self, v):
            world.drive(self.pin, v)

        def deinit(self):
            pass

    digitalio.DigitalInOut, digitalio.Pull = DigitalInOut, Pull

    busio = types.ModuleType("busio")

    class I2C:
        def __init__(self, scl, sda, frequency=100000):
            if not world.pullups:  # busio checks for external pull-ups; the internal ones are off once the pins are released
                raise RuntimeError("No pull up found on SDA or SCL; check your wiring")

        def try_lock(self):
            return True

        def unlock(self):
            pass

        def scan(self):
            return [world.dev.addr] if world.dev else []

        def deinit(self):
            pass

    busio.I2C = I2C

    supervisor = types.ModuleType("supervisor")
    supervisor.runtime = types.SimpleNamespace(serial_bytes_available=0)

    fast = types.ModuleType("time")
    clock = {"ns": 0}

    def monotonic_ns():
        clock["ns"] += 1_000_000  # every look at the clock moves it 1 ms: no real waiting
        return clock["ns"]

    fast.monotonic_ns = monotonic_ns
    world.now = lambda: clock["ns"]
    fast.monotonic = lambda: monotonic_ns() / 1e9
    fast.sleep = lambda s: None

    sys.modules.update(board=board, digitalio=digitalio, busio=busio, supervisor=supervisor)
    return fast

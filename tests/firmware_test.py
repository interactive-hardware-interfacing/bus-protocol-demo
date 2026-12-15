#!/usr/bin/env python3
"""
firmware_test.py — runs firmware/bus/code.py on mocked CircuitPython modules wired to the
simulated buses in tests/busworld.py, then checks:
  1. what the firmware reports (ACKs, bytes read) is right for each wiring, and
  2. its captures match the page's simulator (js/bus.js, via tests/sim_dump.mjs) tick for tick,
     so "Try without hardware" shows exactly what a board would.
Needs node for part 2 (skipped with a note if node is missing).
    python tests/firmware_test.py
"""
import contextlib, importlib.util, io, json, os, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import busworld

FW = os.path.join(HERE, "..", "firmware", "bus", "code.py")
failures = []


def check(cond, msg):
    print(("  ok    " if cond else "  FAIL  ") + msg)
    if not cond:
        failures.append(msg)


def load(world):
    fast = busworld.install(world)
    spec = importlib.util.spec_from_file_location("busfw", FW)
    mod = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(io.StringIO()):
        spec.loader.exec_module(mod)
    mod.time = fast  # no real waiting between ticks
    return mod


def run(world_opts, cmds):
    w = busworld.World(**world_opts)
    fw = load(w)
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        fw.hello()
        for c in cmds:
            fw.command(c)
    return [json.loads(l) for l in buf.getvalue().splitlines() if l.startswith("{")]


def caps(lines):
    return [o for o in lines if o["t"] in ("cap", "error")]


print("## firmware on simulated wires")
cases = json.load(open(os.path.join(HERE, "cases.json")))["cases"]
fw_out = {}
for c in cases:
    fw_out[c["name"]] = run(c["world"], c["cmds"])

by = {k: caps(v) for k, v in fw_out.items()}
check(fw_out["UART 8N1 loopback"][0]["t"] == "hello", "first line is hello")
u = by["UART 8N1 loopback"][0]
check(u["sent"] == "48 69" and u["cfg"] == "8N1", "UART cap names what was sent and the format")
check(len(u["s"]) == 4 * (2 + 2 * 10 + 2), "UART 8N1: 10 bits per byte, 4 ticks per bit, 2 idle bits each side")
check(all(int(ch, 16) in (0, 3) for ch in u["s"]), "loopback: RX follows TX on every tick")
nolink = by["UART 8O1, no jumper"][0]
check(all(int(ch, 16) & 2 for ch in nolink["s"]), "no jumper: RX stays high (idle) throughout")
check(by["I2C write to the sensor"][0]["acks"] == "AAAA", "I2C write: address and three bytes ACKed")
r = by["I2C read the temperature register"][0]
check(r["acks"] == "AAA" and r["read"] == "19 40", "I2C read of register 0: 0x19 0x40 (25.25 °C)")
check(by["I2C write a register, read it back"][1]["read"] == "12 30", "a written limit register reads back with its low 4 bits 0 (12-bit, like a real TMP102)")
wr = by["I2C writes only change what a TMP102 lets them"]
check(wr[1]["read"] == "19 40", "a write to the temperature register is ignored (it is read-only)")
check(wr[3]["read"] == "67 c0", "configuration: R1/R0 stay 11, OS reads 0, AL reads the inactive level for POL=1, the low nibble stays 0")
check(wr[5]["read"] == "55 50", "T_high keeps 12 bits")
slow = by["I2C at 50 ticks/s: the TMP102 times out"][0]
check(slow["acks"] == "N" and slow["read"] == "", "at 50 ticks/s SCL stays low 60 ms after the START: the sensor gives up before the address, which gets a NACK")
check(by["I2C at 120 ticks/s: just fast enough"][0]["read"] == "19 40", "at 120 ticks/s (SCL low at most 25 ms) the read works")
check(by["I2C wrong address: NACK"][0]["acks"] == "N" and by["I2C wrong address: NACK"][0]["read"] == "", "wrong address: NACK and nothing read")
np = by["I2C with no pull-ups"][0]
check(set(np["s"]) == {"0"}, "no pull-ups at all: both lines read 0 the whole time")
check(by["I2C on the internal pull-ups only"][0]["read"] == "19 40", "without the external resistors the internal pull-ups still do at this speed")
check(by["SPI flash ID, mode 0"][0]["read"] == "ff ef 40 18", "SPI mode 0: JEDEC ID ef 40 18")
check(by["SPI flash ID, mode 3"][0]["read"] == "ff ef 40 18", "SPI mode 3: JEDEC ID ef 40 18 too")
check(by["SPI flash ID, mode 1 (the chip does not do mode 1)"][0]["read"] != "ff ef 40 18", "SPI mode 1: garbage, as with the real chip")
check(by["SPI flash ID, mode 2 (nor mode 2)"][0]["read"] != "ff ef 40 18", "SPI mode 2: garbage too")
check(by["SPI loopback jumper"][0]["read"] == "12 34", "SPI loopback: MISO reads back MOSI")
check(by["SPI with nothing on MISO"][0]["read"] == "ff ff", "SPI with nothing attached: 0xff (pulled up)")

# errors and settings
e = caps(run({}, ["UART zz", "I2CR 48 99", "SPI 7 00", "RATE 5", "BOGUS"]))
check(len(e) == 5 and all(o["t"] == "error" for o in e), "bad commands answer with error lines")
cfg = [o for o in run({}, ["RATE 500", "UARTCFG 7 E 2"]) if o["t"] == "cfg"]
check(len(cfg) == 2 and cfg[0]["rate"] == 500 and cfg[1]["uart"] == {"bits": 7, "parity": "E", "stop": 2}, "RATE and UARTCFG answer with cfg lines")
sc = [o for o in run({}, ["SCAN"]) if o["t"] == "scan"]
check(sc and sc[0]["found"] == [0x48], "SCAN finds the device at 0x48")
sc = run({"pullups": False}, ["SCAN"])
check(any(o["t"] == "error" for o in sc) and [o for o in sc if o["t"] == "scan"][0]["found"] == [], "SCAN without the external pull-ups reports the problem (the hardware peripheral checks for them)")
parts = [o for o in run({}, ["UART 48 69"]) if o["t"] == "part"]
check(len(parts) >= 2 and all(len(p["s"]) == 32 for p in parts), "part lines stream 32 ticks at a time while a capture runs")

bad = by["bad commands are refused, word for word the same"]
check(len(bad) == 13 and all(o["t"] == "error" for o in bad), "signs, odd hex runs, stray letters, decimals and registers above ff are refused")
check(all(o["t"] == "cap" for o in by["hex forms the board accepts"]), "0x prefixes, run-together bytes and a lone digit are still accepted")
check(by["hex forms the board accepts"][4].get("reg") == 0xFF, "register ff is the top of the range")


def run_lines(raw):
    """Feed raw serial input through main(), the way the board reads it, and return its lines."""
    w = busworld.World()
    fw = load(w)
    import types as _t
    stdin = io.StringIO(raw)
    fw.sys = _t.SimpleNamespace(stdin=stdin, stdout=_t.SimpleNamespace(write=lambda t: sys.stdout.write(t)))

    class Runtime:
        @property
        def serial_bytes_available(self):
            return stdin.tell() < len(raw)
    fw.supervisor = _t.SimpleNamespace(runtime=Runtime())

    class Done(Exception):
        pass

    def sleep(_):
        if stdin.tell() >= len(raw):
            raise Done()
    fw.time.sleep = sleep
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try:
            fw.main()
        except Done:
            pass
    return [json.loads(l) for l in buf.getvalue().splitlines() if l.startswith("{")]


long = "UART " + "48 " * 70  # over 200 characters; its first 200 would be a valid-looking command
out = run_lines(long + "\nHELLO?\n")
check([o["t"] for o in out] == ["hello", "error", "hello"] and "too long" in out[1]["msg"], "a line over 200 characters is refused, not run cut short; the next line works")

# every read of the wires comes after that tick's wait, not straight after setting the outputs
events = []
w = busworld.World()
fw = load(w)
clock = fw.time.monotonic_ns
fw.time.monotonic_ns = lambda: (events.append("C"), clock())[1]
drive, read = w.drive, w.read
w.drive = lambda pin, level: (events.append("D"), drive(pin, level))[1]
w.read = lambda pin: (events.append("R"), read(pin))[1]
with contextlib.redirect_stdout(io.StringIO()):
    for c in ["UART 48", "I2CR 48 2 00", "SPI 0 9f 00", "SPI 1 9f 00"]:
        fw.command(c)
early, since_drive_waited = 0, True
for e in events:
    if e == "D":
        since_drive_waited = False
    elif e == "C":
        since_drive_waited = True
    elif e == "R" and not since_drive_waited:
        early += 1
check(early == 0 and events.count("R") > 100, "every pin read waits out its tick first (%d early reads of %d)" % (early, events.count("R")))

print("\n## firmware against the page's simulator")
node = shutil.which("node")
if not node:
    print("  skip  node not found: install node to compare with js/bus.js")
else:
    sim = json.loads(subprocess.check_output([node, os.path.join(HERE, "sim_dump.mjs")], text=True))
    for c in cases:
        a, b = caps(fw_out[c["name"]]), sim[c["name"]]
        same = len(a) == len(b) and all(
            x["t"] == y["t"] and x.get("s") == y.get("s") and x.get("acks") == y.get("acks") and x.get("read") == y.get("read")
            and x.get("msg") == y.get("msg")
            for x, y in zip(a, b))
        if not same and a and b:
            sa, sb = a[0].get("s", ""), b[0].get("s", "")
            k = next((i for i in range(min(len(sa), len(sb))) if sa[i] != sb[i]), min(len(sa), len(sb)))
            print("        firmware %s…  sim %s…  (first difference at tick %d of %d / %d)" % (sa[k:k + 12], sb[k:k + 12], k, len(sa), len(sb)))
        check(same, "%s: same capture tick for tick" % c["name"])

print("\n## installing: the Python the page runs on the board to put code.py in place")
if not node:
    print("  skip  node not found")
else:
    import tempfile
    snippet = subprocess.check_output([node, "--input-type=module", "-e",
        "const m = await import(process.argv[1]); process.stdout.write(m.replaceSnippet('code.py.new', 'code.py', 'code.py.bak', '# code.py \u2014 bus-protocol-demo firmware'))",
        "file://" + os.path.join(HERE, "..", "js", "device", "repl-device.js")], text=True)
    ours_v1, ours_v2, theirs = "# code.py \u2014 bus-protocol-demo firmware v1\n", "# code.py \u2014 bus-protocol-demo firmware v2\n", "print('my project')\n"
    for name, before, bak_before, want, want_bak in [
        ("empty board", None, None, "new", None),
        ("someone's own code.py", theirs, None, "backed-up", theirs),
        ("someone's code.py, and an old backup", theirs, "old\n", "backed-up", theirs),
        ("a previous install of this firmware", ours_v1, "keep\n", "replaced-ours", "keep\n"),
    ]:
        with tempfile.TemporaryDirectory() as d:
            put = lambda f, t: t is not None and open(os.path.join(d, f), "w", encoding="utf-8").write(t)
            put("code.py.new", ours_v2); put("code.py", before); put("code.py.bak", bak_before)
            got = subprocess.check_output([sys.executable, "-I", "-c", snippet], cwd=d, text=True).strip()
            read = lambda f: open(os.path.join(d, f), encoding="utf-8").read() if os.path.exists(os.path.join(d, f)) else None
            check(got == want and read("code.py") == ours_v2 and read("code.py.bak") == want_bak and read("code.py.new") is None,
                  "%s: %s, new code.py in place, backup %s" % (name, want, "kept" if want_bak == theirs else "untouched" if want_bak else "none"))

print("\n%d problem(s)" % len(failures) if failures else "\nfirmware checks passed")
sys.exit(1 if failures else 0)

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
check(by["I2C write a register, read it back"][1]["read"] == "12 34", "a written register reads back")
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
            for x, y in zip(a, b))
        if not same and a and b:
            sa, sb = a[0].get("s", ""), b[0].get("s", "")
            k = next((i for i in range(min(len(sa), len(sb))) if sa[i] != sb[i]), min(len(sa), len(sb)))
            print("        firmware %s…  sim %s…  (first difference at tick %d of %d / %d)" % (sa[k:k + 12], sb[k:k + 12], k, len(sa), len(sb)))
        check(same, "%s: same capture tick for tick" % c["name"])

print("\n%d problem(s)" % len(failures) if failures else "\nfirmware checks passed")
sys.exit(1 if failures else 0)

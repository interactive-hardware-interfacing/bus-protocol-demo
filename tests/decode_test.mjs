// Encoders against decoders, under node: every bus, every format and mode, and the faults the
// page lets students cause. Run: node tests/decode_test.mjs
import * as B from '../js/bus.js';

let fails = 0, n = 0;
const check = (ok, what) => { n++; if (!ok) { fails++; console.log('  FAIL  ' + what); } else console.log('  ok    ' + what); };
const W = (o) => new B.SimWires(o);

console.log('## UART');
for (const bits of [5, 6, 7, 8]) for (const parity of ['N', 'E', 'O']) for (const stop of [1, 2]) {
  const cfg = { bits, parity, stop }, data = [0x15, 0x0a, 0x1f].map((b) => b & ((1 << bits) - 1));
  const cap = B.simUART(data, cfg, W());
  const [, rx] = B.unpack(cap.s, 2), d = B.decodeUART(rx, { ...cfg });
  check(d.bytes.map((b) => b.value).join() === data.join() && d.bytes.every((b) => b.parityOk && b.framingOk), `${bits}${parity}${stop}: round trip`);
}
{
  const cap = B.simUART([0x48, 0x69], { bits: 8, parity: 'N', stop: 1 }, W()), [, rx] = B.unpack(cap.s, 2);
  const fast = B.decodeUART(rx, { tpb: 3 }), slow = B.decodeUART(rx, { tpb: 6 });
  check(fast.bytes.map((b) => b.value).join() !== '72,105' && slow.bytes.map((b) => b.value).join() !== '72,105', 'receiver at the wrong baud rate reads the wrong bytes');
  check(slow.bytes.some((b) => !b.framingOk) || fast.bytes.some((b) => !b.framingOk), 'and flags a framing error');
  check(B.decodeUART(rx, { tpb: 4.12 }).bytes.map((b) => b.value).join() === '72,105', '3 % off still works (sampling mid-bit)');
  const e = B.simUART([0x48], { bits: 8, parity: 'E', stop: 1 }, W()), [, re] = B.unpack(e.s, 2);
  check(B.decodeUART(re, { parity: 'O' }).bytes[0].parityOk === false, 'odd-parity receiver flags even-parity data');
  const g = B.simUART([0x48, 0x69, 0x21, 0x3f], { bits: 8, parity: 'E', stop: 1 }, W({ glitch: true })), [, rg] = B.unpack(g.s, 2);
  const dg = B.decodeUART(rg, { parity: 'E' });
  check(dg.bytes.some((b) => !b.parityOk || !b.framingOk) || dg.fields.some((f) => f.kind === 'error') || dg.bytes.map((b) => b.value).join() !== '72,105,33,63', 'a glitch shows up as an error or a wrong byte');
  const nl = B.simUART([0x48], { bits: 8, parity: 'N', stop: 1 }, W({ uartLoop: false })), [tx, rxn] = B.unpack(nl.s, 2);
  check(B.decodeUART(rxn).bytes.length === 0 && B.decodeUART(tx).bytes[0].value === 0x48, 'no jumper: nothing on RX, the byte is still on TX');
}

console.log('\n## I2C');
{
  const w = W();
  const cw = B.simI2CWrite(0x48, [0x01, 0x60, 0xa0], w), [scl, sda] = B.unpack(cw.s, 2), d = B.decodeI2C(scl, sda);
  check(d.frames.length === 1 && d.frames[0].addr === 0x48 && d.frames[0].rw === 'W' && d.frames[0].bytes.join() === '1,96,160' && d.frames[0].acks.every(Boolean), 'write: decoded address, W, bytes, all ACKed');
  check(d.fields.filter((f) => f.kind === 'start').length === 1 && d.fields.filter((f) => f.kind === 'stopcond').length === 1, 'one START and one STOP');
  const cr = B.simI2CRead(0x48, 2, 0x00, w), [s2, d2] = B.unpack(cr.s, 2), r = B.decodeI2C(s2, d2);
  check(r.frames.length === 2 && r.fields.some((f) => f.kind === 'restart'), 'register read: a repeated START splits it into two frames');
  check(r.frames[1].rw === 'R' && r.frames[1].bytes.join() === '25,64' && r.frames[1].acks.join() === 'true,true,false', 'read: 0x19 0x40, master ACKs then NACKs the last byte');
  const nk = B.simI2CRead(0x49, 2, null, w), [s3, d3] = B.unpack(nk.s, 2), k = B.decodeI2C(s3, d3);
  check(k.frames[0].acks.join() === 'false' && k.fields.some((f) => f.kind === 'nack'), 'wrong address: NACK field');
  const np = B.simI2CRead(0x48, 1, null, W({ pullups: false, internal: false })), [s4, d4] = B.unpack(np.s, 2);
  check(B.decodeI2C(s4, d4).frames.length === 0 && np.acks === 'A', 'no pull-ups: the decoder sees no START, while the master believes it got an ACK');
  check(B.simI2CRead(0x48, 2, 0, W({ pullups: false })).read === '19 40', 'internal pull-ups alone are enough at this speed');
}

console.log('\n## SPI');
for (const mode of [0, 1, 2, 3]) {
  const lb = B.simSPI(mode, [0xa5, 0x3c], W({ spiDev: 'loopback' })), ch = B.unpack(lb.s, 4), d = B.decodeSPI(...ch, mode);
  check(d.pairs.map((p) => p.mosi).join() === '165,60' && d.pairs.map((p) => p.miso).join() === '165,60', `mode ${mode}: loopback decodes on both lines`);
}
{
  const f0 = B.simSPI(0, [0x9f, 0, 0, 0], W()), c0 = B.unpack(f0.s, 4);
  check(B.decodeSPI(...c0, 0).pairs.map((p) => p.miso).join() === '255,239,64,24', 'flash in mode 0: JEDEC ID ef 40 18');
  const l1 = B.unpack(B.simSPI(1, [0x9f], W({ spiDev: 'loopback' })).s, 4);
  check(B.decodeSPI(...l1, 0).pairs.map((p) => p.mosi)[0] !== 0x9f, 'decoding mode-1 traffic as mode 0 reads the wrong bits (it samples as the data changes)');
  const f1 = B.simSPI(1, [0x9f, 0, 0, 0], W());
  check(f1.read !== 'ff ef 40 18', 'the flash does not answer in mode 1');
  const cs = B.unpack(f0.s, 4)[3];
  check(cs[0] === 1 && cs[cs.length - 1] === 1 && cs.includes(0), 'CS idles high and goes low for the transfer');
}

console.log('\n## helpers');
check(B.parseHex('48 65 6c').join() === '72,101,108' && B.parseHex('48656c').join() === '72,101,108' && B.parseHex('0x48,0x65').join() === '72,101', 'parseHex accepts spaced, run-together and 0x bytes');
let threw = false; try { B.parseHex('zz'); } catch { threw = true; }
check(threw, 'parseHex refuses non-hex');
threw = false; try { B.parseHex('00'.repeat(17)); } catch { threw = true; }
check(threw, `parseHex refuses more than ${B.MAX_BYTES} bytes`);
check(B.overhead('uart', { bytes: 2 }).wire === 20 && B.overhead('uart', { bytes: 2, cfg: { bits: 8, parity: 'E', stop: 2 } }).perByte === 12, 'UART overhead: 10 bits per byte at 8N1, 12 at 8E2');
check(B.overhead('i2c', { bytes: 2 }).wire === 27, 'I2C write of two bytes: 27 clocks (address + 2 bytes, 9 each)');
check(B.byteLabel(0x41) === "0x41 'A'" && B.byteLabel(0x05) === '0x05', 'byte labels show printable characters only');

console.log('\n## what a capture actually moved (the tiles)');
{
  const w = W();
  const nack = B.simI2CWrite(0x49, [0x01, 0x02], w), t1 = B.i2cTally(nack);
  check(nack.acks === 'N' && t1.bytes === 0 && t1.clocks === 9, 'NACKed write: 0 payload bytes, 9 clocks (only the address went out)');
  check(B.overhead('i2c', { bytes: t1.bytes, clocks: t1.clocks }).wire === 9, 'overhead uses the clocks that ran when it is given them');
  const ok = B.i2cTally(B.simI2CWrite(0x48, [0x01, 0x60, 0xa0], w));
  check(ok.bytes === 3 && ok.clocks === 36, 'full write of 3 bytes: 3 payload bytes, 36 clocks');
  const rd = B.i2cTally(B.simI2CRead(0x48, 2, 0, w));
  check(rd.bytes === 2 && rd.clocks === 45 && rd.clocks === B.overhead('i2c', { bytes: 2, reg: 0, op: 'read' }).wire, 'register read of 2 bytes: 45 clocks, the same as the estimate');
  const rn = B.i2cTally(B.simI2CRead(0x49, 2, 0, w));
  check(rn.bytes === 0 && rn.clocks === 9, 'register read from nobody: stops after the address, 9 clocks');
}

console.log('\n## the master\'s ACK/NACK on reads');
{
  const cr = B.simI2CRead(0x48, 2, 0x00, W()), [scl, sda] = B.unpack(cr.s, 2), d = B.decodeI2C(scl, sda);
  const acks = d.fields.filter((f) => f.kind === 'ack' || f.kind === 'nack');
  check(acks.map((f) => (f.byMaster ? 'M' : 'D') + f.label).join(' ') === 'DA DA DA MA MN', 'device ACKs address, register, address; then the master ACKs, then NACKs the last byte');
  const nk = B.simI2CRead(0x49, 1, null, W()), k = B.decodeI2C(...B.unpack(nk.s, 2));
  check(k.fields.some((f) => f.kind === 'nack' && !f.byMaster), 'a NACK on the address is the device\'s (nobody there), not the master\'s');
}

console.log('\n## the sampling dots mark exactly the ticks the receiver read');
{
  let bytes = 0, wrong = 0;
  for (const cfg of [{ bits: 8, parity: 'N', stop: 1 }, { bits: 7, parity: 'E', stop: 2 }]) {
    for (const msg of [[0x48, 0x69, 0x21], [0x55, 0x2a, 0x0f], [0x00, 0x7f, 0x5a]]) {
      const [, rx] = B.unpack(B.simUART(msg, cfg, W()).s, 2);
      for (let pct = 50; pct <= 150; pct++) {
        for (const b of B.decodeUART(rx, { ...cfg, tpb: B.TPB * 100 / pct }).bytes) {
          bytes++;
          const lv = b.samples.map((t) => rx[t]), data = lv.slice(1, 1 + cfg.bits).reduce((a, x, i) => a | (x << i), 0);
          const stopsRead = lv.slice(1 + cfg.bits + (cfg.parity === 'N' ? 0 : 1));
          if (lv[0] !== 0 || data !== b.value || b.framingOk !== stopsRead.every((x) => x === 1) || b.samples.some((t) => !Number.isInteger(t))) wrong++;
        }
      }
    }
  }
  check(wrong === 0 && bytes > 1000, `at every receiver speed 50-150 %, the levels under the dots spell out exactly what was decoded (${bytes} bytes, ${wrong} wrong)`);
}

console.log('\n## the glitch: one spike where the receiver looks, one where it does not');
{
  const cfg = { bits: 8, parity: 'N', stop: 1 }, hi = [0x48, 0x69, 0x21];
  const g = B.simUART(hi, cfg, W({ glitch: true })), [, rx] = B.unpack(g.s, 2), clean = B.unpack(B.simUART(hi, cfg, W()).s, 2)[1];
  const diff = [...rx.keys()].filter((i) => rx[i] !== clean[i]);
  const d = B.decodeUART(rx);
  check(diff.join() === `${B.GLITCH.uart.sampled},${B.GLITCH.uart.missed}` && d.bytes.map((b) => b.value).join() === '76,105,33', 'UART "Hi!": two spikes on RX; the one on a sampling dot turns H (0x48) into L (0x4c), the other is never seen');
  const gp = B.simUART(hi, { bits: 8, parity: 'E', stop: 1 }, W({ glitch: true })), dp = B.decodeUART(B.unpack(gp.s, 2)[1], { parity: 'E' });
  check(!dp.bytes[0].parityOk && dp.bytes.slice(1).every((b) => b.parityOk), 'with even parity the flipped bit is caught');
  const idle = B.simUART(hi, cfg, W({ glitch: true, uartLoop: false })), di = B.decodeUART(B.unpack(idle.s, 2)[1]);
  check(di.bytes.length === 0 && di.fields.filter((f) => f.label === 'glitch').length === 2, 'on an idle line (no jumper) each spike looks like a start bit, and the mid-bit check rejects it');
  const ir = B.simI2CRead(0x48, 2, 0, W({ glitch: true })), dI = B.decodeI2C(...B.unpack(ir.s, 2));
  const stops = dI.fields.filter((f) => f.kind === 'stopcond').length;
  check(ir.read !== '19 40' && ir.acks.includes('N') && stops === 2, `I2C: a spike while SCL is high reads as START then STOP; the sensor drops out (acks ${ir.acks}, read "${ir.read}")`);
  // writing 0x00: after tick 60 SDA is never high while SCL is high, so only the SCL-low spike happens
  const m = B.simI2CWrite(0x48, [0x00], W({ glitch: true })), clean2 = B.simI2CWrite(0x48, [0x00], W());
  check(m.s !== clean2.s && m.acks === 'AA', 'a spike on SDA while SCL is low shows on the wire and changes nothing');
  for (const mode of [0, 1, 3]) {
    const f = B.simSPI(mode, [0x9f, 0, 0, 0], W({ glitch: true, spiDev: mode === 1 ? 'loopback' : 'flash' }));
    const want = mode === 1 ? '9f 40 00 00' : 'ff af 40 18';
    const dd = B.decodeSPI(...B.unpack(f.s, 4), mode).pairs.map((p) => B.hex2(p.miso)).join(' ');
    check(f.read === want && dd === want, `SPI mode ${mode}: the spike before a sampling edge flips one bit of the 2nd byte (${f.read}); the one after it is never seen`);
  }
}

console.log('\n## the TMP102: what a write keeps, and the timeout');
{
  const regs = [[0x19, 0x40], [0x60, 0xa0], [0x4b, 0x00], [0x50, 0x00]];
  check(B.tmp102Keep(0, 0, 0x7f, regs) === null && B.tmp102Keep(2, 1, 0x34, regs) === 0x30 && B.tmp102Keep(2, 0, 0x12, regs) === 0x12, 'temperature register read-only; limit registers keep 12 bits');
  check(B.tmp102Keep(1, 0, 0x00, regs) === 0x60 && B.tmp102Keep(1, 1, 0x0f, regs) === 0x20, 'configuration: R1/R0 read 11, AL and the low nibble are read-only');
  const slow = W({ tickMs: 20 }), r = B.simI2CRead(0x48, 2, 0, slow);
  check(r.acks === 'N' && slow.dev.timeouts >= 1, 'at 20 ms a tick (50 ticks/s) the sensor times out before the address');
  const ok = W({ tickMs: 1000 / 120 }), r2 = B.simI2CRead(0x48, 2, 0, ok);
  check(r2.read === '19 40' && ok.dev.timeouts === 0, 'at 120 ticks/s (SCL low at most 25 ms) it answers');
}

console.log('\n## text messages');
{
  check(B.textBytes('Hi!').join() === '72,105,33', 'short text goes as its UTF-8 bytes');
  let msg = ''; try { B.textBytes('Hello from the bench!'); } catch (e) { msg = e.message; }
  check(/21 bytes: at most 16/.test(msg), 'text over 16 bytes is refused with its length, not cut short');
  msg = ''; try { B.textBytes('aéééééééé'); } catch (e) { msg = e.message; }
  check(/17 bytes \(9 characters, but letters like é take 2 bytes/.test(msg), 'and the message explains when accents make it longer than it looks');
}

console.log('\n## lines from the board the page will use');
{
  const good = [
    { t: 'part', bus: 'uart', from: 0, s: '3333' },
    B.simI2CRead(0x48, 2, 0, W()), B.simUART([0x48], { bits: 8, parity: 'N', stop: 1 }, W()), B.simSPI(0, [0x9f], W()),
    { t: 'scan', found: [72] }, { t: 'hello', role: 'bus' }, { t: 'error', msg: 'x' }, { t: 'something-new' },
  ];
  check(good.every(B.validLine), 'real lines (and unknown types) pass');
  const bad = [
    null, 5, 'cap', {}, { t: 'part', bus: 'cw', from: 0, s: '01' }, { t: 'part', bus: 'uart', from: -1, s: '0' }, { t: 'part', bus: 'uart', from: 0, s: 'zz' },
    { t: 'cap', bus: 'i2c' }, { t: 'cap', bus: 'i2c', s: '33', acks: 'AX', op: 'read', addr: 72 }, { t: 'cap', bus: 'spi', s: '0', mode: 9 },
    { t: 'cap', bus: 'uart', s: 7 }, { t: 'scan', found: 'all' },
  ];
  const leaked = bad.filter(B.validLine);
  check(leaked.length === 0, `malformed lines are refused${leaked.length ? ': ' + JSON.stringify(leaked) : ''}`);
}

console.log(`\n${n - fails} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);

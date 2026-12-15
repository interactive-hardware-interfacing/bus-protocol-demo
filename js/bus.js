'use strict';

/*
 * bus.js — the three buses, with no DOM: what goes on the wires (the same tick-by-tick schedule
 * the firmware uses), simulated wires and devices for "Try without hardware", and decoders that
 * read a capture back into fields. Runs in the page and under node (tests/decode_test.mjs).
 *
 * A capture is one hex digit per tick: bit k of the digit is channel k's level after that tick.
 *   UART  TX, RX               I2C  SCL, SDA               SPI  SCK, MOSI, MISO, CS
 * Every bit is TPB = 4 ticks. The schedules are written out in PROTOCOL.md.
 */

export const TPB = 4;
export const MAX_BYTES = 16;
export const CHANNELS = { uart: ['TX', 'RX'], i2c: ['SCL', 'SDA'], spi: ['SCK', 'MOSI', 'MISO', 'CS'] };

export const hex2 = (b) => b.toString(16).padStart(2, '0');
export const hexs = (bs) => bs.map(hex2).join(' ');

/** "48 65 6c", "48656c" or "0x48 0x65" → [0x48, 0x65, 0x6c]. Throws on anything else. */
export function parseHex(text) {
  const parts = String(text).trim().split(/[\s,]+/).filter(Boolean).map((p) => p.replace(/^0x/i, ''));
  const out = [];
  for (const p of parts) {
    if (!/^([0-9a-f]{2})+$/i.test(p) && !/^[0-9a-f]$/i.test(p)) throw new Error(`"${p}" is not hex bytes`);
    if (p.length === 1) { out.push(parseInt(p, 16)); continue; }
    for (let i = 0; i < p.length; i += 2) out.push(parseInt(p.slice(i, i + 2), 16));
  }
  if (out.length > MAX_BYTES) throw new Error(`at most ${MAX_BYTES} bytes per transfer`);
  return out;
}

/** Text → bytes (UTF-8). Throws if it does not fit in one transfer: never sends half a message (or half a character). */
export function textBytes(t) {
  const out = Array.from(new TextEncoder().encode(t));
  if (out.length > MAX_BYTES) {
    const chars = [...t].length, note = out.length > chars ? ` (${chars} characters, but letters like é take 2 bytes or more)` : '';
    throw new Error(`that is ${out.length} bytes${note}: at most ${MAX_BYTES} per transfer`);
  }
  return out;
}

/** Capture string → one Uint8Array of 0/1 per channel. */
export function unpack(s, nch) {
  const n = s.length, ch = Array.from({ length: nch }, () => new Uint8Array(n));
  for (let i = 0; i < n; i++) { const m = parseInt(s[i], 16); for (let k = 0; k < nch; k++) ch[k][i] = (m >> k) & 1; }
  return ch;
}

// ---- simulated wires and devices ----------------------------------------------------------

/** A TMP102 resets its serial interface if SCL stays low this long between START and STOP (datasheet: 30 ms typical, 40 ms max, no min). */
export const TMP102_TIMEOUT_MS = 30;

/**
 * What a TMP102 keeps of a byte written to register `ptr`, byte `which` (0 = MSB, 1 = LSB), in
 * normal (12-bit) mode: the temperature register is read-only; in the configuration register the
 * resolution bits R1/R0 always read 11, OS reads 0, the alert bit AL is read-only (no alert is
 * modelled, so it reads as the inactive level, the inverse of POL) and the low nibble is 0; the
 * limit registers keep 12 bits, so their low nibble reads 0.  Returns null for "ignored".
 */
export function tmp102Keep(ptr, which, b, regs) {
  if (ptr === 0) return null;
  if (ptr === 1) {
    if (which === 0) return (b & 0x1f) | 0x60;
    const pol = (regs[1][0] >> 2) & 1;
    return (b & 0xd0) | (pol ? 0 : 0x20);
  }
  return which === 1 ? b & 0xf0 : b;
}

/**
 * A demo I2C device at `addr`, shaped like a TMP102 temperature sensor: a pointer register
 * picks one of four 16-bit registers; reads return that register's bytes, writes after the
 * pointer fill it (keeping only the bits a real TMP102 keeps: tmp102Keep). It reacts to SCL
 * and SDA edges exactly as a real slave does, and, like the real chip, gives up on a transfer
 * (releases SDA and waits for a new START) if SCL stays low for TMP102_TIMEOUT_MS.
 */
export class I2CDevice {
  constructor(addr = 0x48) {
    this.addr = addr;
    this.regs = [[0x19, 0x40], [0x60, 0xa0], [0x4b, 0x00], [0x50, 0x00]]; // 25.25 °C, config, T_low 75 °C, T_high 80 °C
    this.reset(); this.ptr = 0; this.timeouts = 0;
  }
  reset() { this.state = 'idle'; this.bits = 0; this.n = 0; this.drive = 1; this.reading = false; this.idx = 0; this.first = true; this.tx = 0; }
  /** SCL has been low for `lowMs` so far: past the timeout, the chip drops the transfer. Returns its SDA drive. */
  timeout(lowMs) {
    if (this.state !== 'idle' && lowMs >= TMP102_TIMEOUT_MS) { this.reset(); this.timeouts++; }
    return this.drive;
  }
  /** Called after every line change with the old and new levels. Returns its SDA drive (1 = released). */
  update(sclOld, sdaOld, scl, sda) {
    if (sclOld && scl && sdaOld && !sda) { this.reset(); this.state = 'addr'; return this.drive; } // START
    if (sclOld && scl && !sdaOld && sda) { this.reset(); return this.drive; }                         // STOP
    if (this.state === 'idle') return this.drive;
    if (!sclOld && scl) { // rising: sample
      if (this.state === 'addr' || this.state === 'write') { this.bits = (this.bits << 1) | sda; this.n++; }
      else if (this.state === 'masterAck') this.mack = sda;
    } else if (sclOld && !scl) { // falling: move on, set SDA for the next bit
      if ((this.state === 'addr' || this.state === 'write') && this.n === 8) {
        const b = this.bits & 0xff; this.bits = 0; this.n = 0;
        if (this.state === 'addr') {
          if ((b >> 1) !== this.addr) { this.state = 'idle'; this.drive = 1; return 1; }
          this.reading = (b & 1) === 1; this.state = 'ack'; this.drive = 0; this.first = true; this.idx = 0;
        } else {
          if (this.first) { this.ptr = b & 3; this.first = false; this.idx = 0; } else {
            const keep = tmp102Keep(this.ptr, this.idx & 1, b, this.regs);
            if (keep != null) this.regs[this.ptr][this.idx & 1] = keep;
            this.idx++;
          }
          this.state = 'ack'; this.drive = 0;
        }
      } else if (this.state === 'ack') {
        if (this.reading) { this.tx = this.regs[this.ptr][this.idx & 1]; this.idx++; this.n = 0; this.state = 'read'; this.drive = (this.tx >> 7) & 1; this.n = 1; }
        else { this.state = 'write'; this.drive = 1; }
      } else if (this.state === 'read') {
        if (this.n === 8) { this.state = 'masterAck'; this.drive = 1; }
        else { this.drive = (this.tx >> (7 - this.n)) & 1; this.n++; }
      } else if (this.state === 'masterAck') {
        if (this.mack === 0) { this.tx = this.regs[this.ptr][this.idx & 1]; this.idx++; this.state = 'read'; this.drive = (this.tx >> 7) & 1; this.n = 1; }
        else { this.state = 'idle'; this.drive = 1; }
      }
    }
    return this.drive;
  }
}

/**
 * A demo SPI device. 'flash' answers like a W25Q-series flash chip (0x9F → JEDEC ID ef 40 18,
 * 0x05 → status 00, anything else 0xff) and, like the real chip, samples MOSI on rising SCK
 * edges and changes MISO on falling ones: so it works in modes 0 and 3 and not in 1 or 2.
 * 'loopback' is a jumper from MOSI to MISO; 'none' leaves MISO pulled up.
 */
export class SPIDevice {
  constructor(kind = 'flash') { this.kind = kind; this.out = 1; this.reset(); }
  reset() { this.rx = 0; this.rises = 0; this.queue = []; this.cur = 0xff; this.cmd = null; }
  present() {
    // the bit to put out is the one the next rising edge will want: number `rises` of the stream
    if (this.rises % 8 === 0 && this.rises > 0 && this.loaded !== this.rises) { this.cur = this.queue.length ? this.queue.shift() : 0xff; this.loaded = this.rises; }
    this.out = (this.cur >> (7 - (this.rises % 8))) & 1;
  }
  update(old, now) {
    if (this.kind !== 'flash') return;
    if (old.cs && !now.cs) { this.reset(); this.loaded = 0; this.present(); return; }
    if (!old.cs && now.cs) { this.out = 1; return; }
    if (now.cs) return;
    if (!old.sck && now.sck) { // rising: take a bit in
      this.rx = (this.rx << 1) | now.mosi; this.rises++;
      if (this.rises % 8 === 0) { const b = this.rx & 0xff; this.rx = 0; if (this.cmd === null) { this.cmd = b; if (b === 0x9f) this.queue.push(0xef, 0x40, 0x18); else if (b === 0x05) this.queue.push(0x00); } }
    }
    if (old.sck && !now.sck) this.present(); // falling: the next bit out
  }
  miso(mosi, cs) { return this.kind === 'loopback' ? mosi : this.kind === 'flash' && !cs ? this.out : 1; }
}

/**
 * The simulated wires. Options: uartLoop (the D6→D7 jumper), pullups (the external I2C
 * resistors), internal (the chip's own pull-ups, set by PULLUPS), i2cAddr (the
 * device's address, or null for none), spiDev ('flash' | 'loopback' | 'none'), glitch (two
 * one-tick spikes on the data line: one where the receiver looks, one where it does not; see
 * GLITCH), tickMs (how long a tick lasts, for the TMP102's timeout).
 */
export class SimWires {
  constructor({ uartLoop = true, pullups = true, internal = true, i2cAddr = 0x48, spiDev = 'flash', glitch = false, tickMs = 5 } = {}) {
    Object.assign(this, { uartLoop, pullups, internal, glitch, tickMs });
    this.dev = i2cAddr == null ? null : new I2CDevice(i2cAddr);
    this.spi = new SPIDevice(spiDev);
    this.scl = 1; this.sda = 1; this.mScl = 1; this.mSda = 1; this.dSda = 1; this.xSda = 1;
    this.lowMs = 0;
  }
  // I2C: master writes SCL then SDA, each followed by the device's reaction (same order as the firmware)
  i2cSet(which, v) {
    if (which === 'scl') this.mScl = v; else this.mSda = v;
    this._i2cChanged();
  }
  /** Something other than the master or the device pulls SDA low (0) or lets go (1): the glitch. */
  i2cExt(v) { this.xSda = v; this._i2cChanged(); }
  _i2cChanged() {
    const oldScl = this.scl, oldSda = this.sda;
    this.resolve();
    if (this.dev) { this.dSda = this.dev.update(oldScl, oldSda, this.scl, this.sda); this.resolve(); }
  }
  /** One tick has passed at the current levels: the TMP102 times out if SCL has been low too long. */
  i2cElapse() {
    this.lowMs = this.scl ? 0 : this.lowMs + this.tickMs;
    if (this.dev) { this.dSda = this.dev.timeout(this.lowMs); this.resolve(); }
  }
  resolve() {
    const up = this.pullups || this.internal ? 1 : 0; // with no pull-up at all a released line drifts low and reads 0
    this.scl = this.mScl && up;
    this.sda = this.mSda && this.dSda && this.xSda && up;
  }
}

/**
 * Where the simulated glitch lands: two one-tick spikes per capture, chosen so the lesson shows.
 *   UART  on RX, in the first byte: one on the sampling point of data bit 2 (that bit is read
 *         flipped), one between two sampling points (never seen).
 *   I2C   SDA pulled low for a tick: once while SCL is low (ignored: data may change then), and
 *         once while SCL is high during a 1 bit (a START and then a STOP: the device drops out).
 *   SPI   on MISO: one just before a sampling edge in the second byte (the master reads that bit
 *         flipped), one just after it (nobody looks).
 */
export const GLITCH = {
  uart: { sampled: 2 * TPB + Math.round(3.5 * TPB), missed: 2 * TPB + 4 * TPB + 1 },
  i2c: { lowFrom: 24, highFrom: 60 },
  spi: (cpha, nbits) => { const k = nbits > 9 ? 9 : Math.min(1, nbits - 1); const hit = (cpha ? 7 : 5) + TPB * k; return { hit, missed: hit + 2 }; },
};

// ---- the masters: the firmware's schedules, tick for tick -------------------------------------

function uartBits(byte, cfg) {
  const data = Array.from({ length: cfg.bits }, (_, i) => (byte >> i) & 1);
  const bits = [0, ...data];
  if (cfg.parity !== 'N') { const ones = data.reduce((a, b) => a + b, 0); bits.push(cfg.parity === 'E' ? ones & 1 : 1 - (ones & 1)); }
  for (let i = 0; i < cfg.stop; i++) bits.push(1);
  return bits;
}

export function simUART(data, cfg, w) {
  const s = [];
  const level = (v) => {
    let rx = w.uartLoop ? v : 1;
    if (w.glitch && (s.length === GLITCH.uart.sampled || s.length === GLITCH.uart.missed)) rx ^= 1;
    s.push((v ? 1 : 0) | (rx ? 2 : 0));
  };
  for (let i = 0; i < 2 * TPB; i++) level(1);
  for (const b of data) for (const bit of uartBits(b, cfg)) for (let i = 0; i < TPB; i++) level(bit);
  for (let i = 0; i < 2 * TPB; i++) level(1);
  return { t: 'cap', bus: 'uart', ch: CHANNELS.uart, tpb: TPB, cfg: `${cfg.bits}${cfg.parity}${cfg.stop}`, sent: hexs(data), s: s.map((m) => m.toString(16)).join('') };
}

class SimI2CMaster {
  constructor(w) { this.w = w; this.s = []; this.hi = false; this.spikes = { low: false, high: false }; this.spiking = false; }
  t(c, d) {
    const w = this.w, k = this.s.length;
    if (this.spiking) { this.spiking = false; w.i2cExt(1); } // last tick's spike ends as this tick starts
    w.i2cSet('scl', c); w.i2cSet('sda', d);
    w.i2cElapse();
    if (w.glitch && w.sda === 1) {
      // a spike while SCL is low changes nothing; one while SCL is high is a START, then (as it ends) a STOP
      if (!this.spikes.low && k >= GLITCH.i2c.lowFrom && w.scl === 0) { this.spikes.low = true; this.spiking = true; w.i2cExt(0); }
      else if (!this.spikes.high && k >= GLITCH.i2c.highFrom && this.hi) { this.spikes.high = true; this.spiking = true; w.i2cExt(0); }
    }
    this.s.push(w.scl | (w.sda << 1));
    return w.sda;
  }
  idle(n = TPB) { for (let i = 0; i < n; i++) this.t(1, 1); }
  start() { this.t(1, 0); this.t(1, 0); this.t(0, 0); this.t(0, 0); }
  restart() { this.t(0, 1); this.t(1, 1); this.t(1, 0); this.t(0, 0); }
  stop() { this.t(0, 0); this.t(1, 0); this.t(1, 1); this.t(1, 1); }
  // `hi` marks the first of a bit's two SCL-high ticks: a spike there ends while SCL is still high
  bit(b) { this.t(0, b); this.hi = true; this.t(1, b); this.hi = false; const got = this.t(1, b); this.t(0, b); return got ? 1 : 0; }
  writeByte(v) { for (let i = 7; i >= 0; i--) this.bit((v >> i) & 1); return this.bit(1) === 0; }
  readByte(ack) { let v = 0; for (let i = 0; i < 8; i++) v = (v << 1) | this.bit(1); this.bit(ack ? 0 : 1); return v; }
  text() { return this.s.map((m) => m.toString(16)).join(''); }
}

export function simI2CWrite(addr, data, w) {
  const m = new SimI2CMaster(w), acks = [];
  m.idle(); m.start();
  acks.push(m.writeByte((addr << 1) | 0));
  if (acks[0]) for (const b of data) { acks.push(m.writeByte(b)); if (!acks[acks.length - 1]) break; }
  m.stop(); m.idle();
  return { t: 'cap', bus: 'i2c', ch: CHANNELS.i2c, tpb: TPB, addr, op: 'write', sent: hexs(data), acks: acks.map((a) => (a ? 'A' : 'N')).join(''), s: m.text() };
}

export function simI2CRead(addr, n, reg, w) {
  const m = new SimI2CMaster(w), acks = [], got = [];
  m.idle(); m.start();
  if (reg != null) {
    acks.push(m.writeByte((addr << 1) | 0));
    if (acks[acks.length - 1]) acks.push(m.writeByte(reg));
    if (acks.every(Boolean)) m.restart();
  }
  if (acks.every(Boolean)) {
    acks.push(m.writeByte((addr << 1) | 1));
    if (acks[acks.length - 1]) for (let i = 0; i < n; i++) got.push(m.readByte(i < n - 1));
  }
  m.stop(); m.idle();
  const out = { t: 'cap', bus: 'i2c', ch: CHANNELS.i2c, tpb: TPB, addr, op: 'read', acks: acks.map((a) => (a ? 'A' : 'N')).join(''), read: hexs(got), s: m.text() };
  if (reg != null) out.reg = reg;
  return out;
}

export function simSPI(mode, data, w) {
  const cpol = (mode >> 1) & 1, cpha = mode & 1, dev = w.spi;
  const st = { sck: cpol, mosi: 0, cs: 1 }, s = [], got = [];
  const spikes = GLITCH.spi(cpha, 8 * data.length);
  let last = 1; // MISO as the previous tick recorded it
  const t = (kw = {}) => {
    const before = last; // the master samples MISO just before it moves the clock, as a flip-flop would
    // the firmware writes SCK, then MOSI, then CS; the device sees each change in that order
    for (const k of ['sck', 'mosi', 'cs']) if (k in kw && kw[k] !== st[k]) { const old = { ...st }; st[k] = kw[k]; dev.update(old, { ...st }); }
    let miso = dev.miso(st.mosi, st.cs);
    if (w.glitch && !st.cs && (s.length === spikes.hit || s.length === spikes.missed)) miso ^= 1;
    s.push(st.sck | (st.mosi << 1) | (miso << 2) | (st.cs << 3));
    last = miso;
    return before;
  };
  const idle = cpol, active = 1 - cpol;
  const flat = data.flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> (7 - i)) & 1));
  for (let i = 0; i < TPB; i++) t();
  t({ cs: 0, mosi: flat.length && cpha === 0 ? flat[0] : 0 }); // CPHA 0: the first bit is out as CS falls
  t();
  let v = 0;
  flat.forEach((bit, k) => {
    if (cpha === 0) {
      v = (v << 1) | t({ sck: active });                // leading edge: both sides sample
      t();
      t({ sck: idle, mosi: k + 1 < flat.length ? flat[k + 1] : 0 }); // trailing edge: both sides shift
      t();
    } else {
      t({ sck: active, mosi: bit });                    // leading edge: both sides shift
      t();
      v = (v << 1) | t({ sck: idle });                  // trailing edge: both sides sample
      t();
    }
    if (k % 8 === 7) { got.push(v); v = 0; }
  });
  t(); t({ cs: 1 });
  for (let i = 0; i < TPB; i++) t();
  return { t: 'cap', bus: 'spi', ch: CHANNELS.spi, tpb: TPB, mode, sent: hexs(data), read: hexs(got), s: s.map((m) => m.toString(16)).join('') };
}

// ---- decoders: from levels back to fields ---------------------------------------------------
// A field is { t0, t1 (ticks), row (channel index), kind, label, value? }. kinds: start, data,
// parity, stop, addr, rw, ack, nack, restart, stopcond, error.

/**
 * UART receiver on one channel. `tpb` is the bit length the RECEIVER assumes, in ticks, so a
 * wrong baud rate is tpb ≠ TPB. Samples each bit in its middle, as a real UART does.
 */
export function decodeUART(line, { tpb = TPB, bits = 8, parity = 'N', stop = 1 } = {}, row = 0) {
  const fields = [], bytes = [], n = line.length;
  let i = 1;
  while (i < n) {
    if (!(line[i - 1] === 1 && line[i] === 0)) { i++; continue; } // falling edge: a start bit begins
    const t0 = i, at = (k) => Math.round(t0 + (k + 0.5) * tpb); // middle of bit k (0 = start)
    if (at(0) >= n || line[at(0)] !== 0) { fields.push({ t0, t1: t0 + 1, row, kind: 'error', label: 'glitch' }); i++; continue; }
    fields.push({ t0, t1: t0 + tpb, row, kind: 'start', label: 'S' });
    const samples = [at(0)]; // the ticks this receiver actually read: the page draws its dots on them
    let v = 0, ones = 0, k = 1, ok = true;
    for (let b = 0; b < bits; b++, k++) {
      if (at(k) >= n) { ok = false; break; }
      samples.push(at(k));
      const x = line[at(k)]; v |= x << b; ones += x;
      fields.push({ t0: t0 + k * tpb, t1: t0 + (k + 1) * tpb, row, kind: 'bit', label: String(x) });
    }
    if (!ok) break;
    let parityOk = true;
    if (parity !== 'N') {
      const pt = Math.min(n - 1, at(k)), x = line[pt], want = parity === 'E' ? ones & 1 : 1 - (ones & 1);
      samples.push(pt);
      parityOk = x === want;
      fields.push({ t0: t0 + k * tpb, t1: t0 + (k + 1) * tpb, row, kind: parityOk ? 'parity' : 'error', label: parityOk ? 'P' : 'P✗' });
      k++;
    }
    let framingOk = true;
    for (let s = 0; s < stop; s++, k++) {
      const x = at(k) < n ? line[at(k)] : 1;
      if (at(k) < n) samples.push(at(k));
      if (x !== 1) framingOk = false;
      fields.push({ t0: t0 + k * tpb, t1: t0 + (k + 1) * tpb, row, kind: x === 1 ? 'stop' : 'error', label: x === 1 ? 'stop' : 'framing' });
    }
    const byte = { t0, t1: t0 + k * tpb, value: v, parityOk, framingOk, samples };
    bytes.push(byte);
    fields.push({ t0: t0 + tpb, t1: t0 + (1 + bits) * tpb, row, kind: 'byte', label: byteLabel(v), value: v });
    // resume after the middle of the (last) stop bit
    i = Math.max(i + 1, Math.round(t0 + (k - 0.5) * tpb));
  }
  return { fields, bytes };
}

/** I2C: START, STOP, then 9-clock groups (8 data bits and the ACK), bits sampled on SCL rising. */
export function decodeI2C(scl, sda) {
  const fields = [], frames = [], n = scl.length;
  let inFrame = false, bits = [], tBits = [], first = false, cur = null;
  for (let i = 1; i < n; i++) {
    if (scl[i - 1] && scl[i] && sda[i - 1] && !sda[i]) { // START (or repeated START)
      fields.push({ t0: i, t1: i + 1, row: 1, kind: inFrame ? 'restart' : 'start', label: inFrame ? 'Sr' : 'S' });
      inFrame = true; bits = []; tBits = []; first = true; cur = { bytes: [], t0: i }; frames.push(cur);
      continue;
    }
    if (scl[i - 1] && scl[i] && !sda[i - 1] && sda[i]) { // STOP
      fields.push({ t0: i, t1: i + 1, row: 1, kind: 'stopcond', label: 'P' });
      inFrame = false; continue;
    }
    if (!inFrame || !(!scl[i - 1] && scl[i])) continue; // only rising SCL edges inside a frame
    bits.push(sda[i]); tBits.push(i);
    if (bits.length === 9) {
      const v = bits.slice(0, 8).reduce((a, b) => (a << 1) | b, 0), ack = bits[8] === 0;
      const t0 = tBits[0] - 1, t1 = tBits[7] + 3;
      if (first) {
        fields.push({ t0, t1: tBits[6] + 3, row: 1, kind: 'addr', label: `0x${hex2(v >> 1)}`, value: v >> 1 });
        fields.push({ t0: tBits[7] - 1, t1, row: 1, kind: 'rw', label: v & 1 ? 'R' : 'W' });
        cur.addr = v >> 1; cur.rw = v & 1 ? 'R' : 'W';
      } else {
        fields.push({ t0, t1, row: 1, kind: 'byte', label: byteLabel(v), value: v });
        cur.bytes.push(v);
      }
      // after an address with R, the ninth bit of each data byte is the master's: ACK for "another", NACK for "that was the last"
      const byMaster = !first && cur.rw === 'R';
      fields.push({ t0: tBits[8] - 1, t1: tBits[8] + 3, row: 1, kind: ack ? 'ack' : 'nack', label: ack ? 'A' : 'N', byMaster });
      (cur.acks ??= []).push(ack);
      bits = []; tBits = []; first = false;
    }
  }
  return { fields, frames };
}

/** SPI in a given mode: while CS is low, sample MOSI and MISO on the mode's sampling edge, MSB first. */
export function decodeSPI(sck, mosi, miso, cs, mode) {
  const cpol = (mode >> 1) & 1, cpha = mode & 1, fields = [], pairs = [], n = sck.length;
  let bm = [], bs = [], tb = [];
  for (let i = 1; i < n; i++) {
    if (cs[i - 1] && !cs[i]) { fields.push({ t0: i, t1: i + 1, row: 3, kind: 'start', label: 'CS↓' }); bm = []; bs = []; tb = []; }
    if (!cs[i - 1] && cs[i]) {
      fields.push({ t0: i, t1: i + 1, row: 3, kind: 'stopcond', label: 'CS↑' });
      if (bm.length) fields.push({ t0: tb[0] - 1, t1: i, row: 1, kind: 'error', label: `${bm.length} stray bits` });
      bm = []; bs = []; tb = [];
    }
    if (cs[i]) continue;
    const leading = sck[i - 1] === cpol && sck[i] !== cpol, trailing = sck[i - 1] !== cpol && sck[i] === cpol;
    if (cpha === 0 ? leading : trailing) {
      // what a flip-flop sees: the level just before the edge (a bit that changes on this very edge is too late)
      bm.push(mosi[i - 1]); bs.push(miso[i - 1]); tb.push(i);
      if (bm.length === 8) {
        const a = bm.reduce((x, b) => (x << 1) | b, 0), b = bs.reduce((x, y) => (x << 1) | y, 0);
        const t0 = tb[0] - 2, t1 = tb[7] + 2;
        fields.push({ t0, t1, row: 1, kind: 'byte', label: byteLabel(a), value: a });
        fields.push({ t0, t1, row: 2, kind: 'byte', label: byteLabel(b), value: b });
        pairs.push({ mosi: a, miso: b, t0, t1 });
        bm = []; bs = []; tb = [];
      }
    }
  }
  return { fields, pairs };
}

export function byteLabel(v) {
  const c = v >= 0x20 && v < 0x7f ? ` '${String.fromCharCode(v)}'` : '';
  return `0x${hex2(v)}${c}`;
}

// ---- bookkeeping -------------------------------------------------------------------------

/**
 * Bits on the wire per payload byte, and what a real bus would take. For I2C, `clocks` (when
 * known from the capture's ACKs) replaces the estimate, so a transfer cut short by a NACK
 * counts only the clocks that actually ran.
 */
export function overhead(bus, { bytes, cfg = { bits: 8, parity: 'N', stop: 1 }, reg = null, op = 'write', clocks: ran = null }) {
  if (bus === 'uart') {
    const per = 1 + cfg.bits + (cfg.parity === 'N' ? 0 : 1) + cfg.stop;
    return { wire: per * bytes, payload: cfg.bits * bytes, perByte: per, real: [['9600 baud', per * bytes / 9600], ['115 200 baud', per * bytes / 115200]] };
  }
  if (bus === 'i2c') {
    // START, address + ACK, (register + ACK, repeated START, address + ACK,) data bytes × 9, STOP
    const clocks = ran ?? 9 + (reg != null && op === 'read' ? 18 : 0) + 9 * bytes;
    return { wire: clocks, payload: 8 * bytes, perByte: 9, real: [['100 kHz', clocks / 100e3], ['400 kHz', clocks / 400e3]] };
  }
  return { wire: 8 * bytes, payload: 8 * bytes, perByte: 8, real: [['1 MHz', 8 * bytes / 1e6], ['20 MHz', 8 * bytes / 20e6]] };
}

/**
 * What an I2C capture actually moved, from its ACK letters: the payload bytes that got through
 * and the SCL clocks that ran. A write sends the address and then data bytes until one is
 * NACKed; a read sends the address (and, with a register, address + register first), then
 * clocks in one byte per read byte.
 */
export function i2cTally(cap) {
  const acks = String(cap.acks ?? ''), sentByMaster = acks.length;
  if (cap.op === 'read') {
    const got = cap.read ? cap.read.split(' ').length : 0;
    return { bytes: got, clocks: 9 * (sentByMaster + got) };
  }
  return { bytes: [...acks.slice(1)].filter((a) => a === 'A').length, clocks: 9 * sentByMaster };
}

/** Is `o` a well-formed line from the bus firmware? Anything else is ignored by the page. */
export function validLine(o) {
  if (!o || typeof o !== 'object' || typeof o.t !== 'string') return false;
  const hexStr = (s) => typeof s === 'string' && /^[0-9a-f]*$/i.test(s);
  if (o.t === 'part') return o.bus in CHANNELS && Number.isInteger(o.from) && o.from >= 0 && hexStr(o.s);
  if (o.t === 'cap') {
    if (!(o.bus in CHANNELS) || !hexStr(o.s)) return false;
    if (o.bus === 'i2c') return typeof o.acks === 'string' && /^[AN]*$/.test(o.acks) && (o.op === 'read' || o.op === 'write') && Number.isInteger(o.addr);
    if (o.bus === 'spi') return [0, 1, 2, 3].includes(o.mode);
    return true;
  }
  if (o.t === 'scan') return Array.isArray(o.found) && o.found.every(Number.isInteger);
  return true; // hello, cfg, error and unknown types are handled (or ignored) field by field
}

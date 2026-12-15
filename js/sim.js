'use strict';

/*
 * sim.js — "Try without hardware": a stand-in for the board that speaks the same line protocol
 * (PROTOCOL.md). It runs the firmware's commands on simulated wires (js/bus.js) and plays the
 * capture back at the board's tick rate, as `part` lines and then a `cap` line, so the page
 * cannot tell it from a board. Sim-only knobs (setWorld) break the wiring on purpose: no
 * loopback jumper, no I2C pull-ups, a device at another address, nothing on MISO, a glitch.
 *
 * tests/sim_dump.mjs runs it with { instant: true } (no timers) and tests/firmware_test.py
 * checks its captures against the firmware's, tick for tick.
 */

import { SimWires, simUART, simI2CWrite, simI2CRead, simSPI, TPB, MAX_BYTES } from './bus.js';

const PART_EVERY = 32;
const MAX_LINE = 200; // the firmware's line buffer: a longer line is refused, never run cut short
const HELP = 'commands: HELLO? | RATE <n> | PULLUPS <0|1> | UARTCFG <bits> <N|E|O> <stop> | UART <hex> | I2CW <addr> <hex> | I2CR <addr> <n> [reg] | SPI <mode> <hex> | SCAN';

export class SimBoard {
  constructor(world = {}, { instant = false } = {}) {
    this.onLine = () => {}; this.onRaw = () => {}; this.onClose = () => {};
    this.connected = false; this.instant = instant;
    this.rate = 200; this.uart = { bits: 8, parity: 'N', stop: 1 }; this.internal = true;
    this.busy = Promise.resolve(); this.timers = new Set();
    this.setWorld(world);
  }

  /** Rewire: { uartLoop, pullups, i2cAddr (or null), spiDev, glitch }. The I2C device keeps its registers if it stays. */
  setWorld(opts) {
    this.worldOpts = { uartLoop: true, pullups: true, i2cAddr: 0x48, spiDev: 'flash', glitch: false, ...this.worldOpts, ...opts };
    const old = this.w;
    this.w = new SimWires({ ...this.worldOpts, internal: this.internal ?? true, tickMs: 1000 / (this.rate ?? 200) });
    if (old?.dev && this.w.dev && old.dev.addr === this.w.dev.addr) { this.w.dev.regs = old.dev.regs; this.w.dev.ptr = old.dev.ptr; }
  }

  _emit(o) { if (!this.connected) return; this.onRaw(JSON.stringify(o) + '\n'); this.onLine(o); }
  _hello(t = 'hello') {
    this._emit({ t, role: 'bus', proto: 1, rate: this.rate, tpb: TPB, uart: { ...this.uart }, pullups: this.internal, pins: { uart_tx: 'D6', uart_rx: 'D7', sda: 'D4', scl: 'D5', sck: 'D8', miso: 'D9', mosi: 'D10', cs: 'D3' }, simulated: true });
  }

  async connect() { this.connected = true; this._hello(); return true; }
  async disconnect() { this.connected = false; for (const t of this.timers) clearTimeout(t); this.timers.clear(); }

  /** Commands queue behind a running capture, as they would on the board. */
  async send(text) {
    const run = this.busy.then(() => this._command(String(text).trim()));
    this.busy = run.catch(() => {});
    return run;
  }

  _sleep(ms) { return new Promise((r) => { const t = setTimeout(() => { this.timers.delete(t); r(); }, ms); this.timers.add(t); }); }

  /** Play a capture back at the tick rate: part lines while it runs, then the cap line. */
  async _play(cap) {
    if (!this.instant) {
      const s = cap.s, ms = 1000 / this.rate;
      for (let i = PART_EVERY; i <= s.length; i += PART_EVERY) {
        await this._sleep(PART_EVERY * ms);
        if (!this.connected) return;
        this._emit({ t: 'part', bus: cap.bus, from: i - PART_EVERY, s: s.slice(i - PART_EVERY, i) });
      }
      await this._sleep((s.length % PART_EVERY) * ms);
    }
    this._emit({ ...cap, rate: this.rate });
  }

  async _command(line) {
    const err = (msg) => this._emit({ t: 'error', msg });
    if (line.length > MAX_LINE) { err(`line too long (at most ${MAX_LINE} characters)`); return; }
    const parts = line.split(/\s+/).filter(Boolean);
    if (!parts.length) return;
    const op = parts[0].toUpperCase();
    // the same rules as the firmware's num(), dec() and parse_bytes(): strict, so the simulator
    // never accepts a command the board would refuse
    const strip0x = (s) => (/^0x/i.test(s) ? s.slice(2) : s);
    const num = (s) => { const q = strip0x(s); if (!/^[0-9a-f]+$/i.test(q)) throw new Error(`"${s}" is not a hex number`); return parseInt(q, 16); };
    const dec = (s) => { if (!/^[0-9]+$/.test(s)) throw new Error(`"${s}" is not a decimal number`); return parseInt(s, 10); };
    const bytes = (ps) => {
      const out = [];
      for (const p of ps) {
        const q = strip0x(p);
        if (!/^[0-9a-f]+$/i.test(q) || (q.length > 1 && q.length % 2)) throw new Error(`"${p}" is not hex bytes`);
        if (q.length === 1) out.push(parseInt(q, 16));
        for (let i = 0; i + 1 < q.length; i += 2) out.push(parseInt(q.slice(i, i + 2), 16));
      }
      if (out.length > MAX_BYTES) throw new Error(`at most ${MAX_BYTES} bytes`);
      return out;
    };
    try {
      if (op === 'HELLO?') this._hello();
      else if (op === 'RATE' && parts.length === 2) {
        const r = dec(parts[1]);
        if (!(r >= 10 && r <= 2000)) throw new Error('rate 10-2000 ticks/s');
        this.rate = r; this.w.tickMs = 1000 / r; this._hello('cfg');
      } else if (op === 'PULLUPS' && parts.length === 2 && ['0', '1'].includes(parts[1])) {
        this.internal = parts[1] === '1'; this.w.internal = this.internal; this.w.resolve(); this._hello('cfg');
      } else if (op === 'UARTCFG' && parts.length === 4) {
        const bits = dec(parts[1]), parity = parts[2].toUpperCase(), stop = dec(parts[3]);
        if (![5, 6, 7, 8].includes(bits) || !['N', 'E', 'O'].includes(parity) || ![1, 2].includes(stop)) throw new Error('UARTCFG <5-8> <N|E|O> <1|2>');
        this.uart = { bits, parity, stop }; this._hello('cfg');
      } else if (op === 'UART' && parts.length >= 2) {
        const data = bytes(parts.slice(1));
        if (this.uart.bits < 8 && data.some((b) => b >> this.uart.bits)) throw new Error(`a byte does not fit in ${this.uart.bits} data bits`);
        await this._play(simUART(data, this.uart, this.w));
      } else if (op === 'I2CW' && parts.length >= 2) {
        const addr = num(parts[1]);
        if (!(addr >= 0 && addr <= 0x7f)) throw new Error('7-bit address 0x00-0x7f');
        await this._play(simI2CWrite(addr, bytes(parts.slice(2)), this.w));
      } else if (op === 'I2CR' && (parts.length === 3 || parts.length === 4)) {
        const addr = num(parts[1]), n = dec(parts[2]), reg = parts.length === 4 ? num(parts[3]) : null;
        if (!(addr >= 0 && addr <= 0x7f) || !(n >= 1 && n <= MAX_BYTES) || !(reg == null || (reg >= 0 && reg <= 0xff))) throw new Error(`I2CR <addr 0x00-0x7f> <n 1-${MAX_BYTES}> [reg 0x00-0xff]`);
        await this._play(simI2CRead(addr, n, reg, this.w));
      } else if (op === 'SPI' && parts.length >= 3) {
        const mode = dec(parts[1]);
        if (![0, 1, 2, 3].includes(mode)) throw new Error('SPI mode 0-3');
        await this._play(simSPI(mode, bytes(parts.slice(2)), this.w));
      } else if (op === 'SCAN') {
        const up = this.worldOpts.pullups; // the hardware peripheral wants real pull-up resistors
        if (!up) err('scan failed: No pull up found on SDA or SCL; check your wiring (are the SDA/SCL pull-ups fitted?)');
        this._emit({ t: 'scan', found: up && this.w.dev ? [this.w.dev.addr] : [] });
      } else err(HELP);
    } catch (e) { err(e.message); }
  }
}

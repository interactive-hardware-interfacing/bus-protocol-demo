'use strict';

/*
 * app.js — bus-protocol-demo UI.
 * Pick a bus, send something, and watch it on the wires: the board (or the simulator) streams
 * the line levels tick by tick, the page draws them as a timing diagram and decodes them the way
 * a logic analyser does. The receiver settings (a UART's baud rate, an SPI decoder's mode) only
 * change how the page reads the capture, so a student can break the receiver without resending.
 */

import { Bridge } from './bridge.js';
import { SimBoard } from './sim.js';
import { initViews } from './views.js';
import { initInstall } from './install.js';
import { initPresenter } from './presenter.js';
import { TPB, CHANNELS, unpack, parseHex, textBytes, hex2, decodeUART, decodeI2C, decodeSPI, overhead, i2cTally, validLine } from './bus.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const logEl = $('#log');
function log(t) { logEl.textContent += t; if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-15000); logEl.scrollTop = logEl.scrollHeight; }

let board = null, simulated = false, bus = 'uart';
let cap = null;          // the capture being shown: { bus, s, ...meta } (s grows while parts arrive)
let live = false;        // parts are still arriving
let foreign = '';
const GLITCH_HINT = {
  uart: 'Two one-tick spikes on RX in the first byte: one lands on a sampling dot and flips that bit; the other falls between dots, so the receiver never sees it. With no jumper, each spike looks like a start bit until the mid-bit check rejects it.',
  i2c: 'Two spikes pulling SDA low: one while SCL is low (ignored: data is allowed to change then), one while SCL is high, which every device reads as a START and then a STOP. The sensor drops out of the transfer.',
  spi: 'Two spikes on MISO in the second byte: one just before a sampling edge, so the master reads that bit flipped; one just after it, when nobody is looking.',
};        // the role a board announced if it is not this demo's firmware ('' = ours, or not known yet)

/** The bus buttons are locked while a capture arrives: the diagram is drawn for the capture's bus. */
function setLive(on) {
  live = on;
  for (const btn of $$('.segbtn')) btn.disabled = on;
}

// ---- bus picker -----------------------------------------------------------------------------
function setBus(b) {
  if (!(b in CHANNELS)) return;
  bus = b;
  for (const btn of $$('.segbtn')) btn.setAttribute('aria-pressed', String(btn.dataset.bus === b));
  for (const f of $$('.busform')) f.hidden = f.dataset.for !== b;
  $('#sendTitle').textContent = { uart: 'Send over UART', i2c: 'Talk to an I²C device', spi: 'Clock bytes over SPI' }[b];
  $('#wGlitchHint').textContent = GLITCH_HINT[b];
  showRate();
  explain();
  if (cap && cap.bus !== b) { cap = null; render(); }
}
for (const btn of $$('.segbtn')) btn.addEventListener('click', () => setBus(btn.dataset.bus));

// ---- speed --------------------------------------------------------------------------------
const rate = () => +$('#rate').value;
// below this a real TMP102 can time out: SCL is low for up to 3 ticks, and the chip gives up after 30 ms typical, 40 ms at most
// (no minimum is specified, so this keeps a margin of 1.5x on the typical figure); the simulator models the typical 30 ms
const I2C_SAFE_RATE = 150;
function showRate() {
  $('#rateOut').textContent = `${(rate() / TPB).toFixed(rate() < 40 ? 1 : 0)} bits/s`;
  $('#rateWarn').hidden = !(bus === 'i2c' && rate() < I2C_SAFE_RATE);
}
$('#rate').addEventListener('input', showRate);
$('#rate').addEventListener('change', () => { showRate(); command(`RATE ${rate()}`); });
showRate();

// ---- forms -----------------------------------------------------------------------------------
const uartCfg = () => ({ bits: +$('#uBits').value, parity: $('#uPar').value, stop: +$('#uStop').value });
function anatomy() {
  const c = uartCfg(), per = 1 + c.bits + (c.parity === 'N' ? 0 : 1) + c.stop;
  $('#uAnatomy').textContent = `Each byte: 1 start bit + ${c.bits} data bits (least significant first)${c.parity === 'N' ? '' : ' + 1 parity bit'} + ${c.stop} stop bit${c.stop > 1 ? 's' : ''} = ${per} bits.`;
}
for (const id of ['#uBits', '#uPar', '#uStop']) $(id).addEventListener('change', () => { anatomy(); if (board) command(`UARTCFG ${uartCfg().bits} ${uartCfg().parity} ${uartCfg().stop}`); });
anatomy();
$('#iOp').addEventListener('change', () => { $('#iReadRow').hidden = $('#iOp').value !== 'read'; $('#iWriteRow').hidden = $('#iOp').value !== 'write'; });
$('#iPull').addEventListener('change', () => command(`PULLUPS ${$('#iPull').checked ? 1 : 0}`));
for (const id of ['#uBaud', '#sDecMode']) $(id).addEventListener('input', () => { $('#uBaudOut').textContent = `${$('#uBaud').value} %`; render(); });

/** Build the command for the current form, or throw with a message for the student. */
function buildCommand() {
  const hexAddr = (el, what) => {
    const v = el.value.trim().replace(/^0x/i, '');
    if (!/^[0-9a-f]{1,2}$/i.test(v)) { el.classList.add('bad'); throw new Error(`${what} must be one hex byte, like 48`); }
    el.classList.remove('bad');
    return parseInt(v, 16);
  };
  if (bus === 'uart') {
    let data;
    try { data = $('#uKind').value === 'hex' ? parseHex($('#uMsg').value) : textBytes($('#uMsg').value); $('#uMsg').classList.remove('bad'); }
    catch (e) { $('#uMsg').classList.add('bad'); throw e; }
    if (!data.length) throw new Error('type something to send');
    const c = uartCfg();
    if (c.bits < 8 && data.some((b) => b >> c.bits)) throw new Error(`a ${c.bits}-bit frame cannot carry ${hex2(data.find((b) => b >> c.bits))}: send hex bytes below 0x${hex2(1 << c.bits)}, or use 8 data bits`);
    return [`UARTCFG ${c.bits} ${c.parity} ${c.stop}`, `UART ${data.map(hex2).join(' ')}`];
  }
  if (bus === 'i2c') {
    const addr = hexAddr($('#iAddr'), 'the address');
    if (addr > 0x7f) throw new Error('an I²C address is 7 bits: 00 to 7f');
    if ($('#iOp').value === 'write') {
      let data; try { data = parseHex($('#iData').value || ''); $('#iData').classList.remove('bad'); } catch (e) { $('#iData').classList.add('bad'); throw e; }
      return [`I2CW ${hex2(addr)} ${data.map(hex2).join(' ')}`.trim()];
    }
    const n = Math.max(1, Math.min(16, Math.round(+$('#iN').value || 1)));
    const reg = $('#iReg').value.trim() === '' ? null : hexAddr($('#iReg'), 'the register');
    return [`I2CR ${hex2(addr)} ${n}${reg == null ? '' : ' ' + hex2(reg)}`];
  }
  let data; try { data = parseHex($('#sData').value); $('#sData').classList.remove('bad'); } catch (e) { $('#sData').classList.add('bad'); throw e; }
  if (!data.length) throw new Error('give at least one byte');
  return [`SPI ${$('#sMode').value} ${data.map(hex2).join(' ')}`];
}

$('#send').addEventListener('click', async () => {
  let cmds;
  try { cmds = buildCommand(); $('#sendStatus').textContent = ''; } catch (e) { $('#sendStatus').textContent = e.message; return; }
  for (const c of cmds) await command(c);
});
$('#scan').addEventListener('click', () => command('SCAN'));

async function command(text) {
  if (!board) return;
  log(`> ${text}\n`);
  try { await board.send(text); } catch (e) { log(`[error] ${e.message}\n`); }
}

// ---- simulated wiring --------------------------------------------------------------------
function wiring() {
  if (!simulated || !board) return;
  const a = $('#wAddr').value;
  board.setWorld({ uartLoop: $('#wLoop').checked, pullups: $('#wPull').checked, i2cAddr: a === 'none' ? null : +a, spiDev: $('#wSpi').value, glitch: $('#wGlitch').checked });
}
for (const id of ['#wLoop', '#wPull', '#wAddr', '#wSpi', '#wGlitch']) $(id).addEventListener('change', wiring);

// ---- lines from the board -----------------------------------------------------------------
function onLine(o) {
  if (!validLine(o)) { log('[ignored a line the page does not understand]\n'); return; }
  if (o.t === 'hello' && typeof o.role === 'string' && o.role !== 'bus') {
    foreign = o.role;
    setStatus(`This board runs another demo's firmware (role "${o.role}"). Put this demo's firmware on it from the Firmware tab.`);
    return;
  }
  if (o.t === 'hello') foreign = '';
  if (foreign) return; // lines from another demo's firmware are not ours to draw
  if (o.t === 'hello' || o.t === 'cfg') {
    const r = Number.isInteger(o.rate) ? o.rate : null;
    if (r && r !== rate()) { $('#rate').value = r; showRate(); }
    if (typeof o.pullups === 'boolean') $('#iPull').checked = o.pullups;
    setStatus(`${o.simulated ? 'Simulator' : 'Board'} ready${r ? ` · ${r} ticks/s` : ''}`, true);
    return;
  }
  if (o.t === 'part') {
    // a part from tick 0 always starts a new capture (even if the last one's cap line was lost)
    if (!live || !cap || cap.bus !== o.bus || o.from === 0) { cap = { bus: o.bus, s: '' }; setLive(true); if (o.bus !== bus) setBus(o.bus); }
    if (o.from === cap.s.length) cap.s += o.s;
    render();
    return;
  }
  if (o.t === 'cap') {
    setLive(false); cap = o;
    if (o.bus !== bus) setBus(o.bus);
    render();
    const what = o.bus === 'i2c' ? `${o.op} 0x${hex2(o.addr)}: ${o.acks.replace(/A/g, 'ACK ').replace(/N/g, 'NACK ').trim()}${o.read ? ` · read ${o.read}` : ''}` : o.bus === 'spi' ? `mode ${o.mode}: sent ${o.sent} · got ${o.read}` : `sent ${o.sent} (${o.cfg})`;
    $('#sendStatus').textContent = what;
    return;
  }
  if (o.t === 'scan') { $('#sendStatus').textContent = o.found.length ? `found: ${o.found.map((a) => '0x' + hex2(a)).join(', ')}` : 'nothing answered'; return; }
  if (o.t === 'error') { setLive(false); $('#sendStatus').textContent = String(o.msg ?? 'error'); }
}

// ---- connect -------------------------------------------------------------------------------
function setStatus(t, ok = false) { $('#status').textContent = t; $('#status').className = ok ? 'ok' : ''; }
function setConnected(on) {
  $('#send').disabled = !on; $('#connect').disabled = on; $('#sim').disabled = on; $('#disconnect').disabled = !on;
  $('#simWiring').hidden = !(on && simulated);
}
async function start(b, sim) {
  board = b; simulated = sim; foreign = '';
  b.onLine = onLine; b.onRaw = (t) => log(t); b.onClose = (e) => { log(`[closed] ${e?.message ?? ''}\n`); stop(); };
  try { await b.connect(); } catch (e) { log(`[error] ${e.message}\n`); board = null; setStatus(e.message); return; }
  setConnected(true); wiring();
  if (!sim) { await command('HELLO?'); await command(`RATE ${rate()}`); }
  else await command(`RATE ${rate()}`);
  await command(`UARTCFG ${uartCfg().bits} ${uartCfg().parity} ${uartCfg().stop}`);
}
async function stop() {
  const b = board; board = null; simulated = false; setLive(false); foreign = '';
  try { await b?.disconnect(); } catch {}
  setConnected(false); setStatus('Not connected');
}
$('#connect').addEventListener('click', () => start(new Bridge(), false));
$('#sim').addEventListener('click', () => start(new SimBoard(), true));
$('#disconnect').addEventListener('click', stop);
setConnected(false);
if (!('serial' in navigator)) { $('#nowebserial').hidden = false; $('#connect').disabled = true; }

$('#logsend').addEventListener('click', () => { const v = $('#logcmd').value.trim(); if (v) { command(v); $('#logcmd').value = ''; } });
$('#logcmd').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#logsend').click(); });

// ---- decode ------------------------------------------------------------------------------
function decode(c) {
  const nch = CHANNELS[c.bus].length, ch = unpack(c.s, nch);
  if (c.bus === 'uart') {
    const cfg = parseCfg(c.cfg) ?? uartCfg(), tpb = TPB * 100 / +$('#uBaud').value;
    const rx = decodeUART(ch[1], { ...cfg, tpb }, 1);
    return { ch, fields: rx.fields, units: rx.bytes, cfg };
  }
  if (c.bus === 'i2c') { const d = decodeI2C(ch[0], ch[1]); return { ch, fields: d.fields, units: d.frames }; }
  const m = $('#sDecMode').value === 'same' ? (c.mode ?? +$('#sMode').value) : +$('#sDecMode').value;
  const d = decodeSPI(ch[0], ch[1], ch[2], ch[3], m);
  return { ch, fields: d.fields, units: d.pairs, mode: m };
}
function parseCfg(s) { const m = /^([5-8])([NEO])([12])$/.exec(s ?? ''); return m ? { bits: +m[1], parity: m[2], stop: +m[3] } : null; }

// ---- draw ------------------------------------------------------------------------------------
const ROW = 44, TOP = 22, LEFT = 58;
const KIND = () => ({
  start: cssVar('--yellow'), stopcond: cssVar('--yellow'), restart: cssVar('--yellow'), stop: cssVar('--yellow'),
  byte: cssVar('--accent'), addr: cssVar('--accent'), rw: cssVar('--magenta'), parity: cssVar('--muted'),
  ack: cssVar('--green'), nack: cssVar('--err'), error: cssVar('--err'), bit: cssVar('--faint'),
});
const LEGEND = {
  uart: [['start / stop', '--yellow'], ['data byte', '--accent'], ['error', '--err']],
  i2c: [['START / STOP', '--yellow'], ['address, data', '--accent'], ['R/W', '--magenta'], ['ACK', '--green'], ['NACK', '--err']],
  spi: [['CS', '--yellow'], ['byte (MSB first)', '--accent'], ['stray bits', '--err']],
};

let last = null, dots = [];
function render() {
  dots = [];
  const canvas = $('#diagram'), ctx = canvas.getContext('2d'), dpr = window.devicePixelRatio || 1;
  const legend = $('#legend'); legend.replaceChildren(...LEGEND[bus].map(([t, v]) => { const s = document.createElement('span'); s.textContent = t; s.style.color = cssVar(v); s.style.background = 'color-mix(in srgb, ' + cssVar(v) + ' 14%, transparent)'; return s; }));
  const names = CHANNELS[bus], H = TOP + names.length * ROW + 30;
  const n = cap?.s.length ?? 0, zoom = +$('#zoom').value;
  const viewW = $('#scroller').clientWidth - 2;
  const W = Math.max(viewW, LEFT + 20 + n * zoom);
  canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.font = `12px ${cssVar('--mono')}`; ctx.textBaseline = 'middle';
  const X = (t) => LEFT + t * zoom, yHi = (r) => TOP + r * ROW + 8, yLo = (r) => TOP + r * ROW + ROW - 14;
  // bit grid: one line per bit (every TPB ticks)
  ctx.strokeStyle = cssVar('--line'); ctx.lineWidth = 1;
  for (let t = 0; t <= n; t += TPB) { const x = Math.round(X(t)) + 0.5; ctx.beginPath(); ctx.moveTo(x, TOP - 4); ctx.lineTo(x, H - 26); ctx.stroke(); }
  names.forEach((name, r) => { ctx.fillStyle = cssVar('--muted'); ctx.fillText(name, 8, (yHi(r) + yLo(r)) / 2); });
  if (!cap || !n) { canvas.setAttribute('aria-label', 'Timing diagram: nothing captured yet. The decoded fields are listed in the table below.'); last = null; updateTable(null); stats(null); $('#csvTicks').disabled = $('#csvFields').disabled = true; return; }
  const d = decode(cap); last = d;
  canvas.setAttribute('aria-label', `Timing diagram of a ${bus.toUpperCase()} capture on ${names.join(', ')}: ${n} ticks, ${Math.round(n / TPB)} bit times${live ? ', still arriving' : ''}. The decoded fields are listed in the table below.`);
  // waveforms
  const col = { uart: ['--accent', '--accent'], i2c: ['--yellow', '--accent'], spi: ['--yellow', '--accent', '--green', '--magenta'] }[bus];
  d.ch.forEach((lv, r) => {
    ctx.strokeStyle = cssVar(col[r]); ctx.lineWidth = 2; ctx.beginPath();
    for (let t = 0; t < lv.length; t++) {
      const y = lv[t] ? yHi(r) : yLo(r);
      if (t === 0) ctx.moveTo(X(0), y); else ctx.lineTo(X(t), y);
      ctx.lineTo(X(t + 1), y);
    }
    ctx.stroke();
  });
  // UART: where the receiver samples each bit
  if (bus === 'uart') {
    ctx.fillStyle = cssVar('--text');
    // one dot in the middle of each tick the receiver read (decodeUART's samples), so a dot always sits on the level that was decoded
    dots = d.units.flatMap((b) => b.samples);
    for (const t of dots) { ctx.beginPath(); ctx.arc(X(t + 0.5), yLo(1) + 8, 2, 0, 7); ctx.fill(); }
  }
  // fields
  const K = KIND();
  for (const f of d.fields) {
    if (f.kind === 'bit' && zoom < 3) continue;
    // the master's NACK after the last byte it reads is how a read ends, not a fault: no error colour
    const x0 = X(f.t0), x1 = X(f.t1), y = TOP + f.row * ROW - 6, h = 13, c = f.byMaster && f.kind === 'nack' ? cssVar('--muted') : K[f.kind] ?? cssVar('--muted');
    if (f.kind === 'bit') { ctx.fillStyle = cssVar('--faint'); ctx.textAlign = 'center'; ctx.font = `10px ${cssVar('--mono')}`; ctx.fillText(f.label, (x0 + x1) / 2, TOP + f.row * ROW + ROW - 4); ctx.font = `12px ${cssVar('--mono')}`; continue; }
    ctx.globalAlpha = 0.18; ctx.fillStyle = c; ctx.fillRect(x0 + 1, y - h / 2, Math.max(2, x1 - x0 - 2), h); ctx.globalAlpha = 1;
    ctx.strokeStyle = c; ctx.lineWidth = 1; ctx.strokeRect(x0 + 1.5, y - h / 2 + 0.5, Math.max(1, x1 - x0 - 3), h - 1);
    const label = f.label;
    ctx.font = `11px ${cssVar('--mono')}`;
    if (ctx.measureText(label).width < x1 - x0 - 4) { ctx.fillStyle = c; ctx.textAlign = 'center'; ctx.fillText(label, (x0 + x1) / 2, y + 0.5); }
    ctx.font = `12px ${cssVar('--mono')}`;
  }
  ctx.textAlign = 'left';
  // time axis in bits
  ctx.fillStyle = cssVar('--faint'); ctx.font = `10px ${cssVar('--mono')}`;
  const every = Math.max(1, Math.ceil(40 / (zoom * TPB)));
  for (let b = 0; b * TPB <= n; b += every) ctx.fillText(String(b), X(b * TPB) + 2, H - 14);
  ctx.fillText('bit →', 8, H - 14);
  if (live) { ctx.fillStyle = cssVar('--magenta'); ctx.fillRect(X(n) - 1, TOP - 6, 2, H - TOP - 20); $('#scroller').scrollLeft = X(n) - viewW + 40; }
  $('#diagHint').textContent = live ? 'Arriving now: one tick at a time from the board.' : `${n} ticks, ${n / TPB} bit times. Scroll sideways; the zoom slider sets the width.`;
  updateTable(d); stats(d);
  $('#csvTicks').disabled = $('#csvFields').disabled = live;
}
$('#zoom').addEventListener('input', render);
window.addEventListener('resize', render);

// ---- decoded table and stats -------------------------------------------------------------
const NAMES = { start: 'start', stop: 'stop', stopcond: 'STOP', restart: 'repeated START', byte: 'byte', addr: 'address', rw: 'read/write', ack: 'ACK', nack: 'NACK', parity: 'parity', error: 'error' };
function rows(d) {
  if (!d) return [];
  return d.fields.filter((f) => f.kind !== 'bit').slice().sort((a, b) => a.t0 - b.t0 || a.row - b.row).map((f) => {
    let note = '';
    if (f.kind === 'start' && bus === 'i2c') note = 'SDA falls while SCL is high';
    if (f.kind === 'stopcond' && bus === 'i2c') note = 'SDA rises while SCL is high';
    if (f.kind === 'rw') note = f.label === 'R' ? 'the device will talk' : 'the master will talk';
    if (f.kind === 'ack') note = f.byMaster ? 'the master pulled SDA low: send another byte' : 'the receiver pulled SDA low';
    if (f.kind === 'nack') note = f.byMaster ? 'the master let SDA go: that was the last byte (this ends a read; not an error)' : 'nobody pulled SDA low';
    if (f.kind === 'error' && f.label === 'framing') note = 'stop bit read as 0: wrong baud rate?';
    if (f.kind === 'error' && f.label === 'P✗') note = 'parity does not match';
    if (f.kind === 'byte' && bus === 'spi') note = f.row === 1 ? 'MOSI (master → device)' : 'MISO (device → master)';
    if (f.kind === 'byte' && bus === 'i2c') note = '';
    return { bit: (f.t0 / TPB).toFixed(f.t0 % TPB ? 1 : 0), name: f.kind === 'start' && bus === 'spi' ? 'CS low' : f.kind === 'stopcond' && bus === 'spi' ? 'CS high' : NAMES[f.kind] ?? f.kind, hex: f.value != null ? `0x${hex2(f.value)}` : f.kind === 'rw' ? f.label : '', bin: f.value != null ? f.value.toString(2).padStart(f.kind === 'addr' ? 7 : 8, '0') : '', note: [f.label.includes("'") ? f.label.slice(f.label.indexOf("'")) : '', note].filter(Boolean).join(' · '), kind: f.kind };
  });
}
function updateTable(d) {
  const body = $('#fields tbody'), rs = rows(d);
  body.replaceChildren(...rs.map((r, i) => {
    const tr = document.createElement('tr'); tr.className = `k-${r.kind}`;
    for (const v of [i + 1, r.bit, r.name, r.hex, r.bin, r.note]) { const td = document.createElement('td'); td.textContent = v; tr.append(td); }
    return tr;
  }));
}
function fmtTime(s) { return s >= 1 ? `${s.toFixed(2)} s` : s >= 1e-3 ? `${(s * 1e3).toFixed(2)} ms` : `${(s * 1e6).toFixed(1)} µs`; }
function stats(d) {
  if (!d || !cap || live) { for (const id of ['#stBytes', '#stWire', '#stEff', '#stReal']) $(id).textContent = '—'; return; }
  let bytes, o;
  if (cap.bus === 'uart') { bytes = cap.sent ? cap.sent.split(' ').length : 0; o = overhead('uart', { bytes, cfg: d.cfg }); $('#stWireK').textContent = 'bits on the wire'; }
  else if (cap.bus === 'i2c') { const tally = i2cTally(cap); bytes = tally.bytes; o = overhead('i2c', { bytes, clocks: tally.clocks }); $('#stWireK').textContent = 'clocks on SCL'; }
  else { bytes = cap.sent ? cap.sent.split(' ').length : 0; o = overhead('spi', { bytes }); $('#stWireK').textContent = 'clocks on SCK (each way)'; }
  $('#stBytes').textContent = String(bytes);
  $('#stWire').textContent = String(o.wire);
  $('#stEff').textContent = o.wire ? `${Math.round(100 * o.payload / o.wire)} %` : '—';
  $('#stReal').textContent = fmtTime(o.real[1][1]);
  $('#stRealK').textContent = `at ${o.real[1][0]} (${fmtTime(o.real[0][1])} at ${o.real[0][0]})`;
}

// ---- what to look for -----------------------------------------------------------------------
const EXPLAIN = {
  uart: [
    '<b>Idle is high.</b> The line rests at 1, so a receiver knows a byte is coming when it falls: that is the start bit.',
    '<b>Least significant bit first.</b> “H” is 0x48 = 0100 1000, but it goes out as 0, 0, 0, 1, 0, 0, 1, 0. Read the bits under the trace right to left.',
    '<b>No clock wire.</b> The receiver times every bit from the start edge and samples in the middle (the dots). Set its baud rate to 80 % and the dots drift until they land in the wrong bit.',
    '<b>Parity</b> adds one bit so the number of 1s is even (or odd). It catches any single flipped bit, but not two.',
  ],
  i2c: [
    '<b>Two wires, shared.</b> Nobody ever drives a line high: devices only pull low, and resistors pull up. That is why the address picks who answers.',
    '<b>START and STOP</b> are the only times SDA changes while SCL is high. Everywhere else data changes while the clock is low.',
    '<b>The ninth clock</b> belongs to the receiver: it pulls SDA low to say “got it” (ACK). Read from 0x49 and nothing pulls it: NACK.',
    '<b>Reading a register</b> is a write (the register number), a repeated START, then a read. The master NACKs the last byte to say it has had enough.',
  ],
  spi: [
    '<b>Chip select</b> goes low for the whole transfer: one CS wire per device, no addresses.',
    '<b>Full duplex.</b> Every clock moves one bit out on MOSI and one bit in on MISO. To read three bytes you have to send three, even if they are zeros.',
    '<b>Modes</b> are two choices: which level the clock idles at (CPOL) and which edge samples (CPHA). The flash chip samples on rising edges, so it works in modes 0 and 3 only.',
    '<b>The first byte back is 0xff</b>: while the command goes out, the chip does not yet know what you asked for.',
  ],
};
function explain() {
  const box = $('#explain');
  box.replaceChildren(...EXPLAIN[bus].map((html) => {
    const p = document.createElement('p');
    const m = /^<b>(.*?)<\/b>\s*(.*)$/.exec(html);
    const b = document.createElement('b'); b.textContent = m[1]; p.append(b, document.createTextNode(' ' + m[2]));
    return p;
  }));
}

// ---- exports ----------------------------------------------------------------------------------
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('#csvTicks').addEventListener('click', () => {
  if (!last) return;
  const names = CHANNELS[cap.bus], lines = [['tick', 'bit', ...names].join(',')];
  for (let t = 0; t < cap.s.length; t++) lines.push([t, (t / TPB).toFixed(2), ...last.ch.map((c) => c[t])].join(','));
  download(`${cap.bus}-ticks.csv`, lines.join('\n') + '\n');
});
$('#csvFields').addEventListener('click', () => {
  if (!last) return;
  const lines = ['index,bit,field,hex,binary,note', ...rows(last).map((r, i) => [i + 1, r.bit, r.name, r.hex, r.bin, `"${r.note.replace(/"/g, '""')}"`].join(','))];
  download(`${cap.bus}-decoded.csv`, lines.join('\n') + '\n');
});

// ---- views, installer, presenter ------------------------------------------------------------
initViews($('#instrument'), { hardware: $('#hardware'), firmware: $('#firmware'), about: $('#about') }, $$('nav a[data-view]'), (id) => { if (!id) render(); });
initInstall({
  install: $('#fwInstall'), status: $('#fwStatus'), bar: $('#fwBar'), log: $('#fwLog'), noRepl: $('#fwNoRepl'),
  cpFile: $('#cpFile'), cpLoad: $('#cpLoad'), cpName: $('#cpName'), cpFlash: $('#cpFlash'),
}, { releaseSerial: async () => { if (board && !simulated) await stop(); } });
initPresenter($('#presenter'));
setBus('uart');
render();

// for tests and the curious: window.busDemo.state()
window.busDemo = { state: () => ({ bus, cap, live, rows: rows(last), simulated, connected: !!board, dots: [...dots] }) };

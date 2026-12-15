'use strict';

/*
 * bridge.js — Web Serial reader for the board's line-JSON format.
 *
 * The board prints one compact JSON object per line over USB serial at
 * 115200 baud. This reader opens the port, splits on newlines, parses each
 * line, and calls onLine(obj). It tolerates partial lines and junk. Payload
 * decoding happens on the page, not here.
 *
 * Line types (see PROTOCOL.md): {"t":"hello",...} {"t":"part",...} {"t":"cap",...}
 */

export class Bridge {
  constructor({ baudRate = 115200 } = {}) {
    this.baudRate = baudRate;
    this.port = null; this.reader = null; this.writer = null;
    this.keepReading = false;
    this.onLine = () => {};
    this.onRaw = () => {};      // raw text, for the serial log
    this.onClose = () => {};
  }

  get connected() { return !!this.port; }

  async connect() {
    if (!navigator.serial) throw new Error('This browser has no Web Serial. Use Chrome or Edge on a laptop or desktop.');
    if (!isSecureContext) throw new Error('Serve this page over HTTPS or localhost.');
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: this.baudRate, bufferSize: 65536 });
    this.port = port;
    this.writer = port.writable?.getWriter() ?? null;
    this.keepReading = true;
    this._loop = this._readLoop(); // runs in background; disconnect() waits for it
    return true;
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (this.keepReading && this.port?.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (!value) continue;
            const text = decoder.decode(value, { stream: true });
            this.onRaw(text);
            buf += text;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let obj;
              try { obj = JSON.parse(line); } catch { continue; } // skip junk/partials
              // a line the page cannot handle must not end the session: only port errors do that
              try { this.onLine(obj); } catch (e) { console.warn('bridge: line not handled', line, e); }
            }
            if (buf.length > 1 << 20) buf = buf.slice(-65536); // runaway guard
          }
        } finally {
          try { this.reader.releaseLock(); } catch {}
          this.reader = null;
        }
      }
    } catch (e) {
      // A read error (board unplugged, buffer overrun) ends the session. Close the
      // port here too, or the next Connect to the same board fails with "already open".
      if (this.keepReading) {
        this.keepReading = false;
        await this._closePort();
        this.onClose(e);
      }
    }
  }

  async _closePort() {
    try { this.writer?.releaseLock(); } catch {}
    this.writer = null;
    try { await this.port?.close(); } catch {}
    this.port = null;
  }

  async send(text) {
    if (!this.writer) return;
    await this.writer.write(new TextEncoder().encode(text.endsWith('\n') ? text : text + '\n'));
  }

  async disconnect() {
    this.keepReading = false;
    try { await this.reader?.cancel(); } catch {}
    // Wait for the read loop to release its lock: port.close() refuses while the
    // readable stream is still locked, which would leave the port open.
    try { await this._loop; } catch {}
    await this._closePort();
  }
}

// The bus firmware's lines (hello, part, cap, scan, cfg, error) are described in PROTOCOL.md;
// js/app.js handles them.

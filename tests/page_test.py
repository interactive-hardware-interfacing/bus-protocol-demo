#!/usr/bin/env python3
"""
page_test.py — opens index.html in headless Chrome, runs the simulator through all three
buses, and
checks the page the way a visitor would use it. Fails on any script error,
any console error, any request to another site (the page must work offline),
or a failed check below.
    pip install playwright      # uses the installed Google Chrome if there is one
    python tests/page_test.py
"""
import functools, http.server, json, os, sys, threading
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve():
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def launch(p):
    path = os.environ.get('CHROME_PATH')
    if path:
        return p.chromium.launch(executable_path=path, args=['--no-sandbox', '--no-proxy-server'])
    try:
        return p.chromium.launch(channel='chrome', args=['--no-sandbox'])
    except Exception:
        return p.chromium.launch(args=['--no-sandbox'])


# The scenario runs in the page after "Try without hardware" is clicked. It
# returns [[ok, "what was checked"], ...].
SCENARIO = r"""
(async () => {
const w = ms => new Promise(r => setTimeout(r, ms));
const $ = s => document.querySelector(s);
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (f()) return true; } catch {} await w(50); } return false; };
const out = [];
const check = (ok, what) => out.push([!!ok, what]);
const st = () => window.busDemo.state();
const setVal = (sel, v, ev = 'change') => { const el = $(sel); el.value = v; el.dispatchEvent(new Event(ev)); };
const send = async () => { $('#send').click(); await until(() => st().live, 2000); return until(() => st().cap && !st().live, 15000); };
check(await until(() => /Simulator ready/.test($('#status').textContent)), 'simulator says hello');
setVal('#rate', '1000');
await until(() => /1000 ticks/.test($('#status').textContent));
// UART
setVal('#uMsg', 'Hi', 'input');
check(await send(), 'UART capture arrives (part lines, then the cap line)');
const bytes = st().rows.filter(r => r.name === 'byte').map(r => r.hex).join(' ');
check(bytes === '0x48 0x69', 'UART decodes "Hi" as 0x48 0x69 (got ' + bytes + ')');
check($('#stEff').textContent === '80 %', 'UART 8N1 efficiency reads 80 %');
check($('#status').getAttribute('aria-live') === 'polite' && $('#sendStatus').getAttribute('aria-live') === 'polite', 'status and results are live regions (screen readers hear them)');
check(/Timing diagram of a UART capture on TX, RX: \d+ ticks/.test($('#diagram').getAttribute('aria-label')), 'the diagram has a text label that follows the capture');
setVal('#uMsg', 'Hello from the bench!', 'input'); $('#send').click(); await w(50);
check(/21 bytes: at most 16/.test($('#sendStatus').textContent) && $('#uMsg').classList.contains('bad'), 'a message over 16 bytes is refused with its length, not cut short');
setVal('#uMsg', 'Hi', 'input');
$('#wGlitch').click(); await w(50);
check(/one lands on a sampling dot/.test($('#wGlitchHint').textContent), 'the glitch option says what it does on UART');
check(await send() && st().rows.filter(r => r.name === 'byte').map(r => r.hex).join(' ') === '0x4c 0x69', 'UART glitch: the spike on a sampling dot turns H into L; the other spike is not seen');
$('#wGlitch').click(); await w(50);
// the bus buttons are locked while a capture arrives, and unlocked after
$('#send').click(); await until(() => st().live, 2000);
const locked = [...document.querySelectorAll('.segbtn')].every(b => b.disabled);
$('.segbtn[data-bus=spi]').click();
check(locked && document.querySelector('.segbtn[aria-pressed=true]').dataset.bus === 'uart', 'bus buttons are locked while a capture arrives (clicking SPI does nothing)');
await until(() => st().cap && !st().live, 15000);
check(![...document.querySelectorAll('.segbtn')].some(b => b.disabled) && st().cap.s.length > 0, 'and unlocked when it is complete, with the capture drawn');
setVal('#uBaud', '75', 'input');
check(st().rows.filter(r => r.name === 'byte').map(r => r.hex).join(' ') !== '0x48 0x69', 'a receiver at 75 % of the baud rate decodes something else');
setVal('#uBaud', '80', 'input');
{
  // the dots the page drew, against the RX levels in the capture and the first byte the table shows
  const s = st(), rx = [...s.cap.s].map(c => (parseInt(c, 16) >> 1) & 1), first = parseInt(s.rows.find(r => r.name === 'byte').hex, 16);
  const lv = s.dots.slice(0, 9).map(t => rx[t]), got = lv.slice(1).reduce((a, x, j) => a | (x << j), 0);
  check(s.dots.length >= 9 && s.dots.every(Number.isInteger) && lv[0] === 0 && got === first, `at 80 %, the drawn dots sit on the ticks the receiver read (first byte 0x${first.toString(16)} from the levels under its dots)`);
}
setVal('#uBaud', '100', 'input');
// I2C
$('.segbtn[data-bus=i2c]').click();
check(await send(), 'I2C read arrives');
check(/ACK ACK ACK · read 19 40/.test($('#sendStatus').textContent), 'I2C read of register 0 gets 19 40, all ACKed');
check(st().rows.some(r => r.name === 'repeated START') && st().rows.filter(r => r.name === 'NACK').length === 1, 'the decoder finds the repeated START and the final NACK');
check(/the master let SDA go: that was the last byte/.test(st().rows.find(r => r.name === 'NACK').note), "the read's final NACK is explained as the master's, not as a fault");
check($('#rateWarn').hidden, 'no speed warning at 1000 ticks/s');
setVal('#rate', '100', 'input');
check(!$('#rateWarn').hidden, 'on I2C below 150 ticks/s the page warns that a real TMP102 would time out');
$('.segbtn[data-bus=uart]').click(); check($('#rateWarn').hidden, 'and only on I2C'); $('.segbtn[data-bus=i2c]').click();
setVal('#rate', '50');
await until(() => /50 ticks/.test($('#status').textContent));
$('#logcmd').value = 'I2CR 48 1'; $('#logsend').click();
check(await until(() => /read 0x48: NACK/.test($('#sendStatus').textContent), 8000), 'at 50 ticks/s the simulated TMP102 times out too: NACK');
setVal('#rate', '1000'); await until(() => /1000 ticks/.test($('#status').textContent));
check($('#rateWarn').hidden, 'back at 1000 ticks/s the warning goes');
$('#wGlitch').click(); await w(50);
check(/one while SCL is high, which every device reads as a START and then a STOP/.test($('#wGlitchHint').textContent), 'the glitch option says what it does on I2C');
check(await send() && st().rows.filter(r => r.name === 'STOP').length >= 2 && !/read 19 40/.test($('#sendStatus').textContent), 'I2C glitch: a spike while SCL is high is a STOP; the sensor drops out of the read');
$('#wGlitch').click(); await w(50);
setVal('#iAddr', '49', 'input');
check(await send(), 'I2C read from an empty address arrives');
check(st().rows.some(r => r.name === 'NACK') && /NACK/.test($('#sendStatus').textContent), 'nobody at 0x49: NACK');
check(/nobody pulled SDA low/.test(st().rows.find(r => r.name === 'NACK').note), 'a NACK on the address is explained as nobody answering');
setVal('#iOp', 'write'); setVal('#iData', '01 02', 'input');
check(await send(), 'I2C write to an empty address arrives');
check($('#stBytes').textContent === '0' && $('#stWire').textContent === '9', 'NACKed write: the tiles count 0 bytes and 9 clocks, what actually ran (got ' + $('#stBytes').textContent + ', ' + $('#stWire').textContent + ')');
setVal('#iOp', 'read');
setVal('#iAddr', '48', 'input');
$('#scan').click();
check(await until(() => /found: 0x48/.test($('#sendStatus').textContent)), 'Scan finds 0x48');
$('#wPull').click(); $('#iPull').click();
await w(200);
check(await send(), 'I2C with no pull-ups still returns a capture');
check(!st().rows.some(r => r.name === 'start'), 'with no pull-ups at all the decoder finds no START');
$('#wPull').click(); $('#iPull').click(); await w(200);
// SPI
$('.segbtn[data-bus=spi]').click();
check(await send(), 'SPI capture arrives');
check(/got ff ef 40 18/.test($('#sendStatus').textContent), 'mode 0: the flash returns its JEDEC ID');
setVal('#sMode', '1');
check(await send(), 'SPI mode 1 capture arrives');
check(!/got ff ef 40 18/.test($('#sendStatus').textContent), 'mode 1: the flash does not answer sensibly');
// typed command and the CSV buttons
$('#logcmd').value = 'SPI 3 9f 00 00 00'; $('#logsend').click();
check(await until(() => /mode 3: sent 9f 00 00 00 · got ff ef 40 18/.test($('#sendStatus').textContent), 15000), 'a command typed in the serial log works (mode 3)');
$('#logcmd').value = 'I2CR 48 2 1ff'; $('#logsend').click();
check(await until(() => /reg 0x00-0xff/.test($('#sendStatus').textContent)), 'the simulator refuses a register above ff, as the board does');
check(!$('#csvTicks').disabled && !$('#csvFields').disabled, 'CSV exports enabled once a capture is complete');
$('#disconnect').click(); await w(200);
check($('#send').disabled && $('#simWiring').hidden, 'disconnect disables Send and hides the simulated wiring');
return out;
})()
"""


# A pretend serial port, so the page can be fed lines no simulator would send: a board running
# another demo's firmware, and lines with fields missing. None of it may end the session.
FAKE_SERIAL = r"""
(() => {
  let push;
  const readable = new ReadableStream({ start(c) { push = t => c.enqueue(new TextEncoder().encode(t)); } });
  window.__push = t => push(t);
  const writable = new WritableStream({ write() {} });
  const port = { open: async () => {}, close: async () => { window.__closed = true; }, readable, writable, getInfo: () => ({}) };
  Object.defineProperty(navigator, 'serial', { value: { requestPort: async () => port, getPorts: async () => [port] } });
})();
"""

ODD_LINES = r"""
(async () => {
const w = ms => new Promise(r => setTimeout(r, ms));
const $ = s => document.querySelector(s);
const out = [], check = (ok, what) => out.push([!!ok, what]);
const st = () => window.busDemo.state();
$('#connect').click(); await w(300);
window.__push('{"t":"hello","role":"bus","proto":1,"rate":200,"tpb":4,"pullups":true}\n'); await w(150);
check(/Board ready/.test($('#status').textContent), 'fake board: hello from this firmware reads as ready');
for (const bad of ['{"t":"part","bus":"cw","from":0,"s":"0101"}', '{"t":"cap","bus":"i2c"}', '{"t":"cap","bus":"spi","s":"0f","mode":7}', '{"t":"scan","found":"all"}', '[1,2]', 'null'])
  window.__push(bad + '\n');
await w(300);
check(st().connected && !window.__closed, 'malformed lines are ignored; the session stays open');
check(/ignored a line/.test($('#log').textContent), 'and the serial log says they were ignored');
window.__push('{"t":"cap","bus":"uart","ch":["TX","RX"],"tpb":4,"rate":200,"cfg":"8N1","sent":"48","s":"' + '3'.repeat(8) + '"}\n'); await w(200);
check(st().cap && st().cap.bus === 'uart' && st().cap.s.length === 8, 'a good line after them still works');
window.__push('{"t":"hello","role":"fox","proto":1}\n'); await w(150);
check(/another demo's firmware \(role "fox"\)/.test($('#status').textContent), "a board running another demo's firmware is named as such, not 'ready'");
window.__push('{"t":"cap","bus":"uart","ch":["TX","RX"],"tpb":4,"rate":200,"cfg":"8N1","sent":"69","s":"' + '0'.repeat(12) + '"}\n'); await w(200);
check(st().cap.s.length === 8, "and its lines are not drawn");
check(st().connected && !window.__closed, 'still connected throughout');
return out;
})()
"""


# The flasher, with the vendored esptool-js loaded for real and the chip simulated.
FLASHER = r"""
(async () => {
const out = [], check = (ok, what) => out.push([!!ok, what]);
const f = await import('./flasher/flasher.js');
const lib = await f.loadEsptool();
check(f.esptoolSource === 'local' && typeof lib.ESPLoader === 'function' && typeof lib.Transport === 'function', `esptool-js ${f.ESPTOOL_VERSION} loads from flasher/vendor (no other site)`);
const bytes = new Uint8Array(70000).map((_, i) => (i * 31) & 255);
f.setImage('adafruit-circuitpython-seeed_xiao_esp32c3-en_US-11.0.0.bin', bytes);
const logs = [], facts = await f.flash({ impl: f.demoEsptool({ ms: 50 }), expectChip: 'esp32c3', onLog: t => logs.push(t) });
check(facts.flash_ok === 'yes' && f.image.info.version === '11.0.0', 'the flash flow runs end to end, and a CircuitPython 11 file name is understood');
check(logs.some(l => l.includes('8105e3558947219dca1a5aa4ba32ee2b')), 'md5.js gives the right MD5 (checked against Python hashlib)');
return out;
})()
"""


def main():
    srv = serve()
    base = 'http://127.0.0.1:%d/' % srv.server_address[1]
    problems = []
    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page(viewport={'width': 1360, 'height': 1000})
        pg.on('pageerror', lambda e: problems.append('script error: %s' % e))
        pg.on('console', lambda m: m.type == 'error' and problems.append('console error: %s' % m.text))
        pg.on('dialog', lambda d: d.accept())
        csp_watch = "window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));"
        pg.add_init_script(csp_watch)

        def request(r):
            host = urlparse(r.url).hostname
            if host not in ('127.0.0.1', 'localhost', None):
                problems.append('request to another site: %s' % r.url)
        pg.on('request', request)
        pg.on('response', lambda r: r.status >= 400 and not r.url.endswith('/favicon.ico')
              and problems.append('HTTP %d: %s' % (r.status, r.url)))
        pg.goto(base, wait_until='networkidle')
        fonts = pg.evaluate("document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family + ' ' + f.weight))")
        pg.click('#sim')
        results = pg.evaluate(SCENARIO)
        pg2 = b.new_page(viewport={'width': 1360, 'height': 1000})
        pg2.add_init_script(FAKE_SERIAL)
        pg2.on('pageerror', lambda e: problems.append('script error (fake serial): %s' % e))
        pg2.on('console', lambda m: m.type == 'error' and problems.append('console error (fake serial): %s' % m.text))
        pg2.add_init_script(csp_watch)
        pg2.goto(base, wait_until='networkidle')
        results += pg2.evaluate(ODD_LINES)
        results += pg2.evaluate(FLASHER)
        for name, page in (('main page', pg), ('fake-serial page', pg2)):
            v = page.evaluate('window.__csp')
            results.append([v == [] and page.evaluate("!!document.querySelector('meta[http-equiv=Content-Security-Policy]')"),
                            'the Content-Security-Policy is in force and nothing on the %s broke it%s' % (name, (': ' + ', '.join(v)) if v else '')])
        pg3 = b.new_page(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
        pg3.on('pageerror', lambda e: problems.append('script error (phone): %s' % e))
        pg3.goto(base, wait_until='networkidle')
        pg3.click('#sim')
        pg3.wait_for_function("window.busDemo.state().connected", timeout=5000)
        widths = pg3.evaluate("[document.documentElement.scrollWidth, document.documentElement.clientWidth]")
        results.append([widths[0] <= widths[1], 'at phone width (390 px) the page does not scroll sideways (page %d px wide)' % widths[0]])
        b.close()
    srv.shutdown()
    print('  %s  fonts loaded locally: %s' % ('ok  ' if fonts else 'FAIL', ', '.join(sorted(set(fonts))) or 'none'))
    if not fonts:
        problems.append('no font loaded from fonts/')
    for ok, what in results:
        print('  %s  %s' % ('ok  ' if ok else 'FAIL', what))
        if not ok:
            problems.append(what)
    for pr in problems:
        print('  FAIL  ' + pr)
    print('\n%d problem(s)' % len(problems) if problems else '\npage checks passed')
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()

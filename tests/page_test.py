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
setVal('#uBaud', '75', 'input');
check(st().rows.filter(r => r.name === 'byte').map(r => r.hex).join(' ') !== '0x48 0x69', 'a receiver at 75 % of the baud rate decodes something else');
setVal('#uBaud', '100', 'input');
// I2C
$('.segbtn[data-bus=i2c]').click();
check(await send(), 'I2C read arrives');
check(/ACK ACK ACK · read 19 40/.test($('#sendStatus').textContent), 'I2C read of register 0 gets 19 40, all ACKed');
check(st().rows.some(r => r.name === 'repeated START') && st().rows.filter(r => r.name === 'NACK').length === 1, 'the decoder finds the repeated START and the final NACK');
setVal('#iAddr', '49', 'input');
check(await send(), 'I2C read from an empty address arrives');
check(st().rows.some(r => r.name === 'NACK') && /NACK/.test($('#sendStatus').textContent), 'nobody at 0x49: NACK');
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
check(!$('#csvTicks').disabled && !$('#csvFields').disabled, 'CSV exports enabled once a capture is complete');
$('#disconnect').click(); await w(200);
check($('#send').disabled && $('#simWiring').hidden, 'disconnect disables Send and hides the simulated wiring');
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

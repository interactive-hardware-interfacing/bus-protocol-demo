// Static checks a browser would otherwise only report at run time:
// every module parses, every relative import points at a file that exists,
// every element id the scripts look up with $('#id') is in index.html, every
// stylesheet / script / font the page loads is in the repo, and nothing is
// loaded from another site (the page has to work offline).
//   node tests/check_imports.mjs
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const walk = d => readdirSync(d).filter(f => f !== '.git' && f !== 'node_modules').flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = [...walk(join(root, 'js')), ...walk(join(root, 'flasher')).filter(f => !f.includes('/vendor/'))].filter(f => f.endsWith('.js'));
const html = readFileSync(join(root, 'index.html'), 'utf8');
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
let bad = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { console.error(`✗ ${f}: ${e.stderr}`); bad++; }
  const src = readFileSync(f, 'utf8');
  for (const m of src.matchAll(/(?:import|from)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    if (!existsSync(resolve(dirname(f), m[1]))) { console.error(`✗ ${f}: import ${m[1]} not found`); bad++; }
  }
  // no code from another site, static or dynamic: the installer and flasher get the serial port
  for (const m of src.matchAll(/(?:import\s*\(|from\s+|import\s+)[^;\n]*?['"`](https?:\/\/[^'"`]+)/g)) { console.error(`✗ ${f}: imports ${m[1]} from another site`); bad++; }
  for (const m of src.matchAll(/^\s*(?:export\s+)?const\s+\w+\s*=\s*['"`](https?:\/\/[^'"`]+\.m?js)['"`]/gm)) { console.error(`✗ ${f}: names a script on another site (${m[1]})`); bad++; }
  if (f.includes('/flasher/')) continue;
  for (const m of src.matchAll(/\$\('#([\w-]+)'\)/g)) {
    if (!ids.has(m[1])) { console.error(`✗ ${f}: #${m[1]} is not in index.html`); bad++; }
  }
}
for (const m of html.matchAll(/<script[^>]+src="([^"?]+)/g)) if (!existsSync(join(root, m[1]))) { console.error(`✗ index.html: ${m[1]} not found`); bad++; }
for (const m of html.matchAll(/<link[^>]+href="([^"?#]+)/g)) {
  if (/^https?:/.test(m[1])) { console.error(`✗ index.html loads ${m[1]} from another site`); bad++; }
  else if (!existsSync(join(root, m[1]))) { console.error(`✗ index.html: ${m[1]} not found`); bad++; }
}
// The Content-Security-Policy: present, strict, and its style hashes match the page's inline <style> blocks
{
  const { createHash } = await import('node:crypto');
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  if (!meta) { console.error('✗ index.html has no Content-Security-Policy'); bad++; }
  else {
    const csp = meta[1];
    if (/unsafe-inline|unsafe-eval|\*|https?:/.test(csp)) { console.error(`✗ the CSP allows more than this site's own files: ${csp}`); bad++; }
    if (!/script-src 'self'(;|$)/.test(csp)) { console.error("✗ the CSP's script-src is not just 'self'"); bad++; }
    const want = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
    const have = [...csp.matchAll(/'sha256-[^']+'/g)].map(m => m[0]);
    for (const h of want) if (!have.includes(h)) { console.error(`✗ an inline <style> in index.html changed: put ${h} in the CSP's style-src`); bad++; }
    for (const h of have) if (!want.includes(h)) { console.error(`✗ the CSP lists ${h}, which no inline <style> matches any more`); bad++; }
  }
}
const cssFiles = walk(root).filter(f => f.endsWith('.css') && !f.includes('/.git/') && !f.includes('/node_modules/'));
for (const f of cssFiles) {
  for (const m of readFileSync(f, 'utf8').matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
    if (/^(data:|#)/.test(m[1])) continue;
    if (/^https?:/.test(m[1])) { console.error(`✗ ${f}: loads ${m[1]} from another site`); bad++; }
    else if (!existsSync(resolve(dirname(f), m[1]))) { console.error(`✗ ${f}: ${m[1]} not found`); bad++; }
  }
}
console.log(`${files.length} modules, ${ids.size} ids checked${bad ? `, ${bad} problem(s)` : ', all good'}`);
process.exit(bad ? 1 : 0);

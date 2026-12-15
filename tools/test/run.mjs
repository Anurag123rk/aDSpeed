// Drives harness.html in headless Chrome over the DevTools protocol and prints the results.
// Usage: node tools/test/run.mjs [path-to-chrome]
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const chrome = process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 600); // fresh port: never reuse a stale instance
const profile = mkdtempSync(join(tmpdir(), 'adspeed-test-'));
const url = pathToFileURL(resolve(here, 'harness.html')).href;

// 300 s of 8 kHz 8-bit mono silence stands in for the stream. Generated, not committed.
const wav = resolve(here, 'silence.wav');
if (!existsSync(wav)) {
  const n = 8000 * 300;
  const buf = Buffer.alloc(44 + n, 128);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(8000, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34);
  buf.write('data', 36); buf.writeUInt32LE(n, 40);
  writeFileSync(wav, buf);
}

const proc = spawn(chrome, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1280,800', url
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let page;
  for (let i = 0; i < 50 && !page; i++) {
    await sleep(200);
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
    } catch {}
  }
  if (!page) throw new Error('Chrome did not expose a page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const call = (method, params) => new Promise((res) => {
    const my = ++id;
    const on = (ev) => { const m = JSON.parse(ev.data); if (m.id === my) { ws.removeEventListener('message', on); res(m.result); } };
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id: my, method, params }));
  });
  for (let i = 0; i < 90; i++) {
    await sleep(500);
    const r = await call('Runtime.evaluate', { expression: 'JSON.stringify(window.__results)', returnByValue: true });
    const out = r?.result?.value && JSON.parse(r.result.value);
    if (out?.done) { console.log(JSON.stringify(out, null, 1)); break; }
  }
  ws.close();
} finally {
  // Ask Chrome itself to quit: on Windows its child processes outlive a killed launcher.
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const b = new WebSocket(webSocketDebuggerUrl);
    await new Promise((r) => b.addEventListener('open', r));
    b.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(800);
  } catch {}
  // proc.kill() only stops the launcher on Windows; take the whole tree down.
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill();
}

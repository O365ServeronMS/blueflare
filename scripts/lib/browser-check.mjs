// The browser part of scripts/prod-check.mjs, run by node inside the Playwright container: it drives the
// image's headless Chromium over CDP, so nothing has to be installed. Only *.bluesia.net is let through: no
// player, ad or analytics of anyone else is ever loaded. Prints one JSON line.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';

const SITE = 'https://phim.bluesia.net', slug = process.env.SLUG;
const dir = '/ms-playwright/' + readdirSync('/ms-playwright').find((d) => d.startsWith('chromium_headless_shell'));
const chrome = spawn(dir + '/chrome-headless-shell-linux64/chrome-headless-shell', ['--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=/tmp/profile', '--lang=vi-VN', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const endpoint = await new Promise((resolve, reject) => {
  let text = ''; const timer = setTimeout(() => reject(new Error('Chromium did not start: ' + text.slice(-200))), 20_000);
  chrome.stderr.on('data', (d) => { text += d; const m = text.match(/listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
});
const ws = new WebSocket(endpoint); await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0; const waiting = new Map(), listeners = new Set();
ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); } else for (const l of listeners) l(m); };
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(url, { mobile = false } = {}, steps) {
  const { browserContextId } = await send('Target.createBrowserContext');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  const problems = [];
  const listener = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; problems.push('lỗi JS: ' + (d.exception?.description ?? d.text).split('\n')[0].slice(0, 160)); }
    if (m.method === 'Network.responseReceived') { const { response: r, type } = m.params; if (r.status >= 500 || (r.status >= 400 && ['Document', 'Script', 'Stylesheet', 'Font'].includes(type))) problems.push(`${r.status} ${new URL(r.url).pathname.slice(0, 80)}`); }
    if (m.method === 'Fetch.requestPaused') { const { requestId, request } = m.params; const u = new URL(request.url); const ours = /^(data|blob|about):$/.test(u.protocol) || /(^|\.)bluesia\.net$/.test(u.hostname); cdp(ours ? 'Fetch.continueRequest' : 'Fetch.failRequest', ours ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(() => {}); }
  };
  listeners.add(listener);
  const evaluate = async (expression) => { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text); return r.result.value; };
  const until = async (what, expression, ms = 15_000) => { const end = Date.now() + ms; for (;;) { try { if (await evaluate(expression)) return; } catch { /* the page is changing */ } if (Date.now() > end) throw new Error('không thấy ' + what); await sleep(150); } };
  try {
    await Promise.all(['Runtime.enable', 'Network.enable', 'Page.enable'].map((m) => cdp(m)));
    await cdp('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await cdp('Emulation.setDeviceMetricsOverride', mobile ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const { errorText } = await cdp('Page.navigate', { url: SITE + url + (url.includes('?') ? '&' : '?') + '_check=' + Date.now().toString(36) });
    if (errorText) throw new Error(errorText);
    await until('tiêu đề trang', 'document.readyState !== "loading" && !!document.querySelector("h1")');
    // React has taken over: without this a page looks right and no button works.
    await until('React chạy trên trang', '[...document.querySelectorAll("a[href^=\\"/\\"]")].some((a) => Object.keys(a).some((k) => k.startsWith("__reactFiber")))');
    await until('ảnh', '[...document.images].some((i) => i.complete && i.naturalWidth > 0)');
    await steps?.({ evaluate, until });
    await sleep(700);
    if (problems.length) throw new Error([...new Set(problems)].slice(0, 3).join('; '));
  } finally { listeners.delete(listener); await send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); }
}
const results = [];
async function check(name, label, fn) {
  const from = performance.now(); let status = 'PASS', detail = '';
  try { await fn(); } catch (error) { status = 'FAIL'; detail = String(error.message).slice(0, 300); }
  results.push({ id: 'browser-' + name, name: 'trình duyệt: ' + label, status, detail, ms: Math.round(performance.now() - from) });
}
await Promise.all([
  check('home', 'trang chủ', () => open('/', {}, ({ evaluate }) => evaluate('document.querySelectorAll("a[href^=\\"/movie/\\"]").length >= 10 || Promise.reject(new Error("thiếu phim"))'))),
  check('list', 'bấm từ danh sách sang phim', () => open('/list/phim-le', {}, async ({ evaluate, until }) => {
    await evaluate('document.querySelector("main a[href^=\\"/movie/\\"]").click()');
    await until('trang phim sau khi bấm', 'location.pathname.startsWith("/movie/") && !!document.querySelector("h1")');
  }))
]);
await Promise.all([
  check('movie', 'nút Phát', () => open('/movie/' + slug + '?play=1', {}, async ({ evaluate, until }) => {
    await until('nút Phát', '!!document.querySelector("button[aria-label^=\\"Phát \\"]") || [...document.querySelectorAll("button")].some((b) => /^Phát /.test(b.getAttribute("aria-label") || b.textContent.trim()))');
    await evaluate('([...document.querySelectorAll("button")].find((b) => /^Phát /.test(b.getAttribute("aria-label") || b.textContent.trim()))).click()');
    await until('khung phát', '!!document.querySelector("iframe, video")');
  })),
  check('mobile', 'trang chủ trên điện thoại', () => open('/', { mobile: true }, ({ evaluate }) => evaluate('document.documentElement.scrollWidth <= innerWidth + 1 || Promise.reject(new Error("trang tràn ngang"))')))
]);
console.log(JSON.stringify(results));
chrome.kill('SIGKILL'); process.exit(0);

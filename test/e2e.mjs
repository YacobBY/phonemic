// End-to-end test: a real server, and real Chrome instances playing the phone and the PC.
//
//   npm test                  everything on Chrome's fake audio devices (works anywhere)
//   npm test -- --real-output the "PC" plays into this machine's virtual audio cable and the
//                             test listens on the cable's microphone end, proving that other
//                             apps would really hear the phone
//   npm test -- --static      serve only the static files from a sub-path, the way GitHub Pages
//                             does, so devices meet through the public relays (needs internet)
//   npm test -- --url=https://you.github.io/phonemic   test a deployed copy instead
//   npm test -- --headed      watch it happen
//
// The phone's microphone is always Chrome's fake one, which beeps.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REAL_OUTPUT = process.argv.includes('--real-output');
const HEADED = process.argv.includes('--headed');
const DEPLOYED = process.argv.find((a) => a.startsWith('--url='))?.slice(6).replace(/\/$/, '');
const STATIC = process.argv.includes('--static') || Boolean(DEPLOYED);
// Meeting through public relays takes a few seconds longer than through a local server.
const TIMEOUT = STATIC ? 40_000 : 15_000;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome or Edge found. Set CHROME_PATH to a Chromium-based browser.');
  return found;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const cleanups = [];
const logs = [];
let step = '';

function log(text) {
  step = text;
  console.log(`  • ${text}`);
}

async function startServer(port) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => child.kill());
  child.stderr.on('data', (d) => logs.push(`[server] ${d}`));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => /listening/.test(String(d)) && resolve());
    child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
    setTimeout(() => reject(new Error('server did not start')), 10_000);
  });
}

/** A bare file server with the site under /phonemic/, like a GitHub Pages project site. */
async function startStatic(port) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  const pub = path.join(ROOT, 'public');
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (!pathname.startsWith('/phonemic/')) return res.writeHead(404).end();
    const file = path.normalize(path.join(pub, pathname.slice('/phonemic/'.length) || 'index.html'));
    if (!file.startsWith(pub + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
}

async function launch(name, { fakeDevices, headed = HEADED }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `phonemic-${name}-`));
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: !headed,
    userDataDir: profile,
    args: [
      '--use-fake-ui-for-media-stream', // answer permission prompts with "allow"
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      ...(fakeDevices ? ['--use-fake-device-for-media-stream'] : []),
    ],
  });
  cleanups.push(async () => {
    await browser.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  return browser;
}

async function open(browser, name, url, init) {
  const page = await browser.newPage();
  page.on('console', (m) => logs.push(`[${name}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[${name}] PAGE ERROR: ${e.message}`));
  if (init) await page.evaluateOnNewDocument(init.fn, ...init.args);
  await page.goto(url, { waitUntil: 'load' });
  return page;
}

function waitText(page, selector, pattern, timeout = TIMEOUT) {
  return page.waitForFunction(
    (sel, src, flags) => new RegExp(src, flags).test(document.querySelector(sel)?.textContent ?? ''),
    { timeout },
    selector, pattern.source, pattern.flags
  );
}

async function clickButton(page, scope, label, timeout = TIMEOUT) {
  // Found and clicked in one step inside the page, so a re-render can't slip in between.
  await page.waitForFunction(
    (sel, text) => {
      const button = [...document.querySelectorAll(`${sel} button`)].find((b) => b.textContent.trim() === text);
      button?.click();
      return Boolean(button);
    },
    { timeout },
    scope, label
  );
}

/** Waits until the PC's level meter shows sound actually arriving. */
function waitForSound(page, timeout = TIMEOUT) {
  return page.waitForFunction(
    () => Number(getComputedStyle(document.querySelector('#meterFill')).getPropertyValue('--level')) > 0.2,
    { timeout }
  );
}

async function main() {
  const port = await freePort();
  const base = DEPLOYED ?? (STATIC ? `http://localhost:${port}/phonemic` : `http://localhost:${port}`);
  if (!DEPLOYED) await (STATIC ? startStatic(port) : startServer(port));

  const phoneBrowser = await launch('phone', { fakeDevices: true });
  // Headless Chrome discards real audio output, so the real-device run needs a window.
  const pcBrowser = await launch('pc', { fakeDevices: !REAL_OUTPUT, headed: HEADED || REAL_OUTPUT });

  log('PC and phone open the page and find each other');
  const pc = await open(pcBrowser, 'pc', `${base}/`);
  const phone = await open(phoneBrowser, 'phone', `${base}/?role=mic`);
  await waitText(pc, '#phoneList', /Mic is off/);

  log('phone starts its microphone; PC offers to connect');
  await phone.click('#micBtn');
  await waitText(phone, '#micStatus', /Ready/);
  await waitText(pc, '#phoneList', /Ready to connect/);

  log('no audio flows before both sides agree');
  await new Promise((r) => setTimeout(r, 1500));
  if (await phone.$('#requests .card')) throw new Error('phone was asked before the PC user chose it');

  log('first pairing: Connect on the PC, Allow on the phone');
  await clickButton(pc, '#phoneList', 'Connect');
  await waitText(pc, '#phoneList', /Tap Allow on the phone/);
  await clickButton(phone, '#requests', 'Allow');
  await waitText(pc, '#pcStatus', /Mic is live/);
  await waitText(phone, '#micStatus', /^Live$/);
  await waitForSound(pc);
  await waitText(pc, '#stats', /Direct, on your network/);

  log('muting on the phone shows up on the PC');
  await clickButton(phone, '#micActions', 'Mute');
  await waitText(pc, '#pcStatus', /Muted on the phone/);
  await clickButton(phone, '#micActions', 'Unmute');
  await waitText(pc, '#pcStatus', /Mic is live/);

  log('reloading the PC reconnects by itself, with no prompt on the phone');
  await pc.reload({ waitUntil: 'load' });
  await waitText(pc, '#pcStatus', /Mic is live/);
  await waitForSound(pc);
  if (await phone.$('#requests .card')) throw new Error('paired PC had to be approved again');

  log('reloading the phone restarts the mic and reconnects by itself');
  await phone.reload({ waitUntil: 'load' });
  await waitText(phone, '#micStatus', /^Live$/);
  await waitText(pc, '#pcStatus', /Mic is live/);
  await waitForSound(pc);

  log('a device that copies the PC\'s identity but lacks the pairing secret gets no audio');
  const pcId = await pc.evaluate(() => localStorage.getItem('phonemic.id'));
  const impostorBrowser = await launch('impostor', { fakeDevices: true });
  const impostor = await open(impostorBrowser, 'impostor', `${base}/`, {
    fn: (id) => localStorage.setItem('phonemic.id', id),
    args: [pcId],
  });
  await clickButton(impostor, '#phoneList', 'Connect');
  await waitText(phone, '#requests', /couldn't prove it/);
  await new Promise((r) => setTimeout(r, 1500));
  const impostorStatus = await impostor.$eval('#pcStatus', (n) => n.textContent);
  if (/live/i.test(impostorStatus)) throw new Error('impostor received the microphone');
  await clickButton(phone, '#requests', 'Deny');
  await waitText(impostor, '#phoneList', /Declined on the phone/);
  await waitText(pc, '#pcStatus', /Mic is live/); // the real PC is unaffected

  log('a phone that scanned the PC\'s QR code only needs one tap');
  const code = await pc.evaluate(() => JSON.parse(localStorage.getItem('phonemic.code')));
  const phone2Browser = await launch('phone2', { fakeDevices: true });
  const phone2 = await open(phone2Browser, 'phone2', `${base}/?role=mic&r=${code}`);
  await phone2.click('#micBtn');
  await clickButton(phone2, '#requests', 'Allow');
  await waitText(phone2, '#micStatus', /^Live$/);
  await pc.waitForFunction(() => document.querySelectorAll('#phoneList li.live').length === 2, { timeout: TIMEOUT });

  log('turning a phone off ends its stream');
  await phone2.click('#micBtn');
  await pc.waitForFunction(() => document.querySelectorAll('#phoneList li.live').length === 1, { timeout: TIMEOUT });

  if (REAL_OUTPUT) {
    log('the sound comes out of the virtual cable\'s microphone end');
    const result = await pc.evaluate(async () => {
      const select = document.querySelector('#sinkSelect');
      const chosen = select.selectedOptions[0]?.textContent ?? '';
      if (!/virtual microphone/.test(chosen)) return { error: `no virtual cable selected (output is "${chosen}")` };

      const devices = await navigator.mediaDevices.enumerateDevices();
      const out = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === select.value);
      const { cableMicrophone } = await import(new URL('js/receiver.js', document.baseURI).href);
      const twin = cableMicrophone(out, devices.filter((d) => d.kind === 'audioinput'));
      if (!twin) return { error: `no recording device matches "${out.label}"` };

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: twin.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      let peak = 0;
      const until = performance.now() + 4000;
      while (performance.now() < until) {
        analyser.getFloatTimeDomainData(buf);
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        await new Promise((r) => setTimeout(r, 30));
      }
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close();
      return { output: out.label, microphone: twin.label, peak };
    });
    if (result.error) throw new Error(result.error);
    console.log(`    played into "${result.output}", heard on "${result.microphone}" at peak ${result.peak.toFixed(3)}`);
    if (!(result.peak > 0.01)) throw new Error('nothing was heard on the virtual microphone');
  }

  log('disconnecting on the PC stays disconnected');
  await clickButton(pc, '#phoneList', 'Disconnect');
  await waitText(pc, '#phoneList', /Disconnected/);
  await new Promise((r) => setTimeout(r, 3500));
  await waitText(pc, '#phoneList', /Disconnected/);
  await waitText(phone, '#micStatus', /Ready/);

  if (REAL_OUTPUT) {
    log('the page\'s own cable check agrees that the pitch comes through unchanged');
    const verdict = await pc.evaluate(async () => {
      const box = document.querySelector('#cableResult');
      box.textContent = '';
      document.querySelector('#cableTestBtn').click();
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (!box.hidden && box.textContent) return box.textContent;
      }
      return '(no result)';
    });
    console.log(`    ${verdict}`);
    if (!/passed/.test(verdict)) throw new Error('cable check did not pass');
  }
}

let failed = false;
try {
  console.log(`PhoneMic end-to-end test${DEPLOYED ? ` (${DEPLOYED})` : STATIC ? ' (static hosting, public relays)' : ''}${REAL_OUTPUT ? ' (real audio output)' : ''}`);
  await main();
  console.log('PASS');
} catch (e) {
  failed = true;
  console.error(`\nFAIL during: ${step}\n${e.stack ?? e}`);
  console.error('\n--- page and server logs ---\n' + logs.slice(-40).join('\n'));
} finally {
  for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
}
process.exit(failed ? 1 : 0);

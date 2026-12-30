#!/usr/bin/env node
// PhoneMic server: serves the web app and relays WebRTC signaling between devices.
//
// It never touches audio. Phones and PCs that open the page are put in a "room" — everyone
// behind the same public IP (i.e. on the same network) shares one, which is what makes devices
// find each other with no setup — and the server only passes small handshake messages between
// members of a room. The audio itself flows browser-to-browser.
//
//   node server.js          plain HTTP on $PORT (default 8080), for running behind an HTTPS host
//   node server.js --lan    self-signed HTTPS for phones on your own network, no hosting needed

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const LAN = process.argv.includes('--lan');
const PORT = Number(process.env.PORT) || 8080;
const LAN_HTTPS_PORT = Number(process.env.HTTPS_PORT) || 8443;

// How many reverse proxies sit in front of this server; the client IP is read that many
// entries from the right of X-Forwarded-For. CLIENT_IP_HEADER overrides it (e.g. cf-connecting-ip).
const PROXY_HOPS = Math.max(1, Number(process.env.TRUST_PROXY_HOPS) || 1);
const CLIENT_IP_HEADER = (process.env.CLIENT_IP_HEADER || '').toLowerCase();

// STUN lets two browsers connect when they are not on the same network. Not needed on a LAN.
const ICE_SERVERS = process.env.ICE_SERVERS
  ? JSON.parse(process.env.ICE_SERVERS)
  : LAN
    ? []
    : [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

const MAX_ROOM_CODES = 8;
const MAX_MESSAGES_PER_10S = 400;

// ------------------------------------------------------------------ addresses

function normalizeIp(ip) {
  if (!ip) return '';
  ip = ip.trim();
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  return zone >= 0 ? ip.slice(0, zone) : ip;
}

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return true;
}

/** First four groups of an IPv6 address: one home or office network is one /64. */
function ipv6Prefix(ip) {
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}

function clientIp(req) {
  const direct = normalizeIp(req.socket.remoteAddress);
  // Only a reverse proxy connects from a private address and adds these headers; a client that
  // reaches us directly from the internet doesn't get to pick its own address.
  if (isPrivate(direct)) {
    if (CLIENT_IP_HEADER && req.headers[CLIENT_IP_HEADER]) {
      return normalizeIp(String(req.headers[CLIENT_IP_HEADER]).split(',')[0]);
    }
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const hops = String(xff).split(',').map(normalizeIp).filter(Boolean);
      if (hops.length) return hops[Math.max(0, hops.length - PROXY_HOPS)];
    }
  }
  return direct;
}

function networkRoom(ip) {
  if (isPrivate(ip)) return 'net:lan';
  return net.isIPv6(ip) ? `net:${ipv6Prefix(ip)}` : `net:${ip}`;
}

function lanAddresses() {
  const skip = /virtual|vethernet|vmware|vbox|wsl|hyper-v|loopback|docker|bluetooth/i;
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) found.push({ ip: a.address, virtual: skip.test(name) });
    }
  }
  const rank = (a) => (a.virtual ? 10 : 0) + (a.ip.startsWith('192.168.') ? 0 : a.ip.startsWith('10.') ? 1 : 2);
  return found.sort((a, b) => rank(a) - rank(b)).map((a) => a.ip);
}

// ------------------------------------------------------------------ static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let shareUrl = null; // In LAN mode: the address phones should open.

function handleHttp(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    return;
  }
  if (pathname === '/config.json') {
    res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
    res.end(JSON.stringify({ signaling: 'server', iceServers: ICE_SERVERS, shareUrl }));
    return;
  }

  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403).end();
    return;
  }

  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(file).pipe(res);
  });
}

// ------------------------------------------------------------------ signaling

/** @type {Map<string, any>} sid -> client */
const clients = new Map();
/** @type {Map<string, Set<any>>} room -> clients */
const rooms = new Map();

function joinRoom(c, room) {
  if (c.rooms.has(room)) return;
  c.rooms.add(room);
  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(c);
}

function leaveRoom(c, room) {
  c.rooms.delete(room);
  const members = rooms.get(room);
  if (!members) return;
  members.delete(c);
  if (members.size === 0) rooms.delete(room);
}

function shareRoom(a, b) {
  for (const r of a.rooms) if (b.rooms.has(r)) return true;
  return false;
}

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}

function applyInfo(c, msg) {
  const info = c.info ?? { pid: '', name: 'Device', role: 'pc', armed: false };
  if (!c.info) info.pid = cleanText(msg.pid, 64).replace(/[^\w.-]/g, '') || c.sid;
  if (msg.name !== undefined) info.name = cleanText(msg.name, 48) || 'Device';
  if (msg.role !== undefined) info.role = msg.role === 'mic' ? 'mic' : 'pc';
  if (msg.armed !== undefined) info.armed = msg.armed === true;
  c.info = info;

  if (Array.isArray(msg.codes)) {
    const wanted = new Set(
      msg.codes
        .filter((x) => typeof x === 'string' && /^[A-Z0-9]{6,12}$/.test(x))
        .slice(0, MAX_ROOM_CODES)
        .map((x) => `code:${x}`)
    );
    for (const r of [...c.rooms]) if (r.startsWith('code:') && !wanted.has(r)) leaveRoom(c, r);
    for (const r of wanted) joinRoom(c, r);
  }
}

function peersOf(c) {
  const out = new Map();
  for (const r of c.rooms) {
    for (const o of rooms.get(r) ?? []) {
      if (o === c || !o.info) continue;
      // `codes` lists the QR room codes we have in common, so a PC can tell a phone that
      // scanned its code from one that merely happens to be on the same network.
      const peer = out.get(o.sid) ?? { sid: o.sid, ...o.info, codes: [] };
      if (r.startsWith('code:')) peer.codes.push(r.slice(5));
      out.set(o.sid, peer);
    }
  }
  return [...out.values()].sort((a, b) => a.sid.localeCompare(b.sid));
}

let broadcastQueued = false;
function broadcastPeers() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  setImmediate(() => {
    broadcastQueued = false;
    for (const c of clients.values()) {
      if (!c.info) continue;
      const payload = JSON.stringify({ type: 'peers', peers: peersOf(c) });
      if (payload !== c.lastPeers) {
        c.lastPeers = payload;
        send(c, payload);
      }
    }
  });
}

function send(c, payload) {
  if (c.ws.readyState === 1) c.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

function onConnection(ws, req) {
  const c = {
    ws,
    sid: crypto.randomBytes(8).toString('hex'),
    rooms: new Set(),
    info: null,
    lastPeers: '',
    alive: true,
    windowStart: Date.now(),
    windowCount: 0,
  };
  clients.set(c.sid, c);
  joinRoom(c, networkRoom(clientIp(req)));

  ws.on('pong', () => (c.alive = true));

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const now = Date.now();
    if (now - c.windowStart > 10_000) {
      c.windowStart = now;
      c.windowCount = 0;
    }
    if (++c.windowCount > MAX_MESSAGES_PER_10S) {
      ws.close(1008, 'rate limit');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'hello':
      case 'update':
        if (msg.type === 'update' && !c.info) return;
        applyInfo(c, msg);
        if (msg.type === 'hello') send(c, { type: 'welcome', sid: c.sid, pid: c.info.pid });
        broadcastPeers();
        break;

      case 'signal': {
        const target = clients.get(msg.to);
        if (!c.info || !target?.info || !shareRoom(c, target)) return;
        send(target, { type: 'signal', from: c.sid, data: msg.data });
        break;
      }
    }
  });

  ws.on('close', () => {
    clients.delete(c.sid);
    for (const r of [...c.rooms]) leaveRoom(c, r);
    broadcastPeers();
  });
  ws.on('error', () => {});
}

setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    c.ws.ping();
  }
}, 30_000).unref();

// ------------------------------------------------------------------ startup

async function lanCertificate(ips) {
  const dir = path.join(ROOT, '.cert');
  const files = { key: path.join(dir, 'key.pem'), cert: path.join(dir, 'cert.pem'), meta: path.join(dir, 'meta.json') };
  try {
    const meta = JSON.parse(fs.readFileSync(files.meta, 'utf8'));
    // Reuse the certificate while it still covers this machine's addresses, so the phone
    // only has to accept it once.
    if (ips.every((ip) => meta.ips.includes(ip)) && Date.parse(meta.expires) - Date.now() > 7 * 864e5) {
      return { key: fs.readFileSync(files.key), cert: fs.readFileSync(files.cert) };
    }
  } catch {}

  const { generate } = await import('selfsigned');
  const expires = new Date(Date.now() + 365 * 864e5);
  const pems = await generate([{ name: 'commonName', value: 'PhoneMic (this network)' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: expires,
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
          ...ips.map((ip) => ({ type: 7, ip })),
        ],
      },
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(files.key, pems.private, { mode: 0o600 });
  fs.writeFileSync(files.cert, pems.cert);
  fs.writeFileSync(files.meta, JSON.stringify({ ips, expires: expires.toISOString() }));
  return { key: pems.private, cert: pems.cert };
}

function attach(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });
  wss.on('connection', onConnection);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

const servers = [];

if (LAN) {
  const ips = lanAddresses();
  if (ips.length === 0) {
    console.error('No network connection found. Connect this PC to Wi-Fi or Ethernet and try again.');
    process.exit(1);
  }
  // The PC uses plain http://localhost (browsers trust it); phones need HTTPS to use the mic.
  const local = http.createServer(handleHttp);
  const secure = https.createServer(await lanCertificate(ips), handleHttp);
  attach(local);
  attach(secure);
  await listen(local, PORT, '127.0.0.1');
  await listen(secure, LAN_HTTPS_PORT);
  servers.push(local, secure);
  shareUrl = `https://${ips[0]}:${LAN_HTTPS_PORT}`;

  console.log('\n  PhoneMic is running on your network.\n');
  console.log(`  On this PC, open:   http://localhost:${PORT}`);
  console.log(`  On your phone:      scan the QR code shown on that page, or open ${shareUrl}`);
  if (ips.length > 1) {
    console.log(`                      (other addresses: ${ips.slice(1).map((ip) => `https://${ip}:${LAN_HTTPS_PORT}`).join(', ')})`);
  }
  console.log('\n  The phone will warn that the connection is "not private" the first time, because the');
  console.log('  certificate is made by this PC rather than a public authority. Choose Advanced > Proceed.\n');
} else {
  const server = http.createServer(handleHttp);
  attach(server);
  await listen(server, PORT);
  servers.push(server);
  console.log(`PhoneMic listening on http://localhost:${PORT}`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const c of clients.values()) c.ws.terminate();
    for (const s of servers) s.close();
    process.exit(0);
  });
}

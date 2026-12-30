// Small helpers shared by the phone (microphone) and PC (receiver) sides.

const PREFIX = 'phonemic.';

export const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {
      // Private browsing may refuse storage; the app still works for this visit.
    }
  },
};

export const $ = (id) => document.getElementById(id);

/** Tiny DOM builder: el('li', { class: 'live' }, el('b', {}, 'Pixel'), 'text'). */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c != null && c !== false) node.append(c);
  }
  return node;
}

/**
 * Replaces a container's children only if they would look different, so that a button doesn't
 * get swapped out from under a finger just because some unrelated state was refreshed.
 */
export function setChildren(parent, nodes) {
  const html = nodes.map((n) => n.outerHTML).join('');
  if (parent.dataset.rendered === html) return;
  parent.dataset.rendered = html;
  parent.replaceChildren(...nodes);
}

// ---------------------------------------------------------------- diagnostics

const diagLines = [];

/** Adds a line to the "Connection details" log at the bottom of the page. */
export function diag(...parts) {
  diagLines.push(`${new Date().toISOString().slice(11, 23)} ${parts.join(' ')}`);
  if (diagLines.length > 300) diagLines.shift();
  dispatchEvent(new Event('phonemic-diag'));
}

export function diagText() {
  return diagLines.join('\n');
}

/** "host udp 192.168.0.5" from an ICE candidate line. */
export function describeCandidate(candidate) {
  const m = /^(?:a=)?candidate:\S+ \d+ (\S+) \d+ (\S+) \d+ typ (\S+)/.exec(candidate?.candidate ?? '');
  return m ? `${m[3]} ${m[1].toLowerCase()} ${m[2]}` : 'end';
}

/** Logs everything a peer connection goes through while it tries to connect. */
export function watchPeer(pc, label) {
  pc.addEventListener('icegatheringstatechange', () => diag(label, 'gathering:', pc.iceGatheringState));
  pc.addEventListener('iceconnectionstatechange', () => diag(label, 'ice:', pc.iceConnectionState));
  pc.addEventListener('connectionstatechange', () => diag(label, 'connection:', pc.connectionState));
  pc.addEventListener('icecandidate', (e) => e.candidate && diag(label, 'local candidate:', describeCandidate(e.candidate)));
  pc.addEventListener('icecandidateerror', (e) => diag(label, 'candidate error:', e.errorCode, e.url ?? ''));
}

/** Logs which network routes were tried between the two devices, and how each ended. */
export async function logRoutes(pc, label) {
  try {
    const report = await pc.getStats();
    let any = false;
    report.forEach((s) => {
      if (s.type !== 'candidate-pair') return;
      any = true;
      const l = report.get(s.localCandidateId);
      const r = report.get(s.remoteCandidateId);
      diag(label, 'route', `${l?.candidateType} ${l?.protocol} ${l?.address ?? '?'}`, '->', `${r?.candidateType} ${r?.protocol ?? ''} ${r?.address ?? '?'}:${r?.port ?? '?'}`, s.state, s.nominated ? 'nominated' : '',
        `checks sent ${s.requestsSent ?? '?'} answered ${s.responsesReceived ?? '?'}, bytes out ${s.bytesSent ?? '?'} in ${s.bytesReceived ?? '?'}`);
    });
    if (!any) diag(label, 'no routes were tried');
  } catch {}
}

export function randomHex(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stable random identity of this browser on this device. */
export function deviceId() {
  let id = store.get('id');
  if (!id) {
    id = randomHex(16);
    store.set('id', id);
  }
  return id;
}

/** Code for the room a PC opens for phones that scan its QR code. */
export function newRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const a = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(a, (b) => alphabet[b % alphabet.length]).join('');
}

export function defaultName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Browser';
  const device = /Android/.test(ua) ? 'Android phone'
    : /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Windows/.test(ua) ? 'Windows PC'
    : /Mac OS X/.test(ua) ? 'Mac'
    : /Linux/.test(ua) ? 'Linux PC'
    : 'Device';
  return `${device} (${browser})`;
}

export function isMobile() {
  const ua = navigator.userAgent;
  return /Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

// ---------------------------------------------------------------- pairing

/** Paired devices: { [deviceId]: { secret, name } }. */
export function pairs() {
  return store.get('pairs', {});
}

export function savePair(pid, secret, name) {
  const all = pairs();
  all[pid] = { secret, name };
  store.set('pairs', all);
}

export function forgetPairs() {
  store.set('pairs', {});
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export async function hmacHex(secretHex, message) {
  const key = await crypto.subtle.importKey('raw', hexToBytes(secretHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The DTLS certificate fingerprint a peer commits to in its session description. */
export function fingerprint(sdp) {
  const m = /^a=fingerprint:\S+ (\S+)/im.exec(sdp ?? '');
  return m ? m[1].toUpperCase() : '';
}

/**
 * What each side signs with the pairing secret to prove who it is. Including both ends'
 * certificate fingerprints ties the proof to this exact encrypted connection, so it can't be
 * relayed by someone sitting in the middle — not even by the signaling server.
 */
export function authMessage(who, nonce, micFingerprint, pcFingerprint) {
  return `${who}|${nonce}|${micFingerprint}|${pcFingerprint}`;
}

/** Runs async handlers one at a time per key, so signaling messages are applied in order. */
export function serialQueue() {
  const tails = new Map();
  return (key, task) => {
    const next = (tails.get(key) ?? Promise.resolve()).then(task).catch((e) => console.error(e));
    tails.set(key, next);
    next.finally(() => {
      if (tails.get(key) === next) tails.delete(key);
    });
    return next;
  };
}

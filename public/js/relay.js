// Serverless signaling, for when the page is hosted somewhere that can only serve files
// (GitHub Pages and the like). It offers the same interface as signal.js, but instead of
// talking to PhoneMic's own server it passes messages through free public MQTT brokers.
//
// Devices meet in "rooms". A room is a pair of broker topics plus an encryption key, both
// derived from something the devices have in common:
//   - their public IPv4 address, so devices on the same network find each other by themselves;
//   - a PC's QR room code, for phones that scanned it.
// Everything published is AES-GCM encrypted with the room key, so the brokers (and anyone
// watching them) only see opaque blobs on random-looking topics. Note the limit of that for the
// network room: its key comes from your public IP address, which is not much of a secret. That
// is why nothing is ever streamed without the Allow / Connect confirmation, and why paired
// devices prove themselves cryptographically (see authMessage in common.js).

import { randomHex, diag } from './common.js';
import { MqttClient } from './mqtt.js';

// Publishing goes to every broker that is connected and duplicates are dropped on arrival, so
// one of them being slow or down doesn't matter.
const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://broker-cn.emqx.io:8084/mqtt'];
// IPv4-only services, so a phone and a PC behind the same router get the same answer even if
// one of them prefers IPv6.
const IP_SERVICES = ['https://api.ipify.org', 'https://ipv4.icanhazip.com'];

const TOPIC_PREFIX = 'pm1';
const BEACON_MS = 3000;
const EXPIRE_MS = 10_000;
const REORDER_WAIT_MS = 400;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function publicIp() {
  for (const url of IP_SERVICES) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5000);
    try {
      const text = (await (await fetch(url, { cache: 'no-store', signal: abort.signal })).text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return text;
    } catch {
      // Blocked or down: try the next one.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function seal(key, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + body.length);
  out.set(iv, 0);
  out.set(body, iv.length);
  return out;
}

async function unseal(key, bytes) {
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
    return JSON.parse(decoder.decode(plain));
  } catch {
    return null; // not ours, or garbage: public topics get all sorts
  }
}

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}

export class RelaySignal extends EventTarget {
  peers = [];
  open = false;
  sid = randomHex(8);
  info = {};

  #rooms = new Map();    // room id -> { id, key, code, goodbye }
  #known = new Map();    // sid -> { info, version, rooms: Set<room id>, seen }
  #clients = [];
  #version = 0;
  #lastBeacon = 0;
  #outSeq = new Map();   // target sid -> last sequence number sent
  #inbox = new Map();    // sender sid -> { next, held: Map<n, data>, timer }
  #rx = Promise.resolve();
  #tx = Promise.resolve();

  start(info) {
    this.info = { ...info };
    for (const code of info.codes ?? []) this.#addRoom(`code:${code}`, code);
    publicIp().then((ip) => {
      diag('relay: network room', ip ? 'joined' : 'unavailable (could not look up the public address)');
      if (ip) this.#addRoom(`net:${ip}`, null);
    });

    this.#clients = BROKERS.map((url) => {
      const client = new MqttClient(url, {
        onConnect: () => {
          diag('relay: connected to', new URL(url).host);
          client.subscribe([...this.#rooms.values()].flatMap((r) => this.#topics(r)));
          this.#refreshStatus();
          this.#beacon();
        },
        onClose: () => {
          diag('relay: lost', new URL(url).host);
          this.#refreshStatus();
        },
        onMessage: (topic, payload) => {
          // One at a time, so messages are handled in the order they arrived.
          this.#rx = this.#rx.then(() => this.#receive(topic, payload)).catch((e) => console.error(e));
        },
      });
      client.connect();
      return client;
    });

    setInterval(() => this.#tick(), 1000);
    // Say goodbye so others drop us at once rather than waiting for us to time out. The
    // message is prepared in advance because nothing asynchronous survives a closing page.
    addEventListener('pagehide', () => {
      for (const room of this.#rooms.values()) {
        if (room.goodbye) this.#publish(`${TOPIC_PREFIX}/${room.id}/p`, room.goodbye);
      }
    });
  }

  update(patch) {
    Object.assign(this.info, patch);
    this.#beacon();
  }

  to(sid, data) {
    const peer = this.#known.get(sid);
    const room = peer && [...peer.rooms].map((id) => this.#rooms.get(id)).find(Boolean);
    if (!room) return;
    const n = (this.#outSeq.get(sid) ?? 0) + 1;
    this.#outSeq.set(sid, n);
    this.#send(room, `t/${sid}`, { f: this.sid, n, d: data });
  }

  peer(sid) {
    return this.peers.find((p) => p.sid === sid) ?? null;
  }

  // ------------------------------------------------------------ rooms

  async #addRoom(material, code) {
    // A slow hash, so that turning a topic name back into an IP address or room code by
    // trying them all is expensive.
    const base = await crypto.subtle.importKey('raw', encoder.encode(material), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: encoder.encode('phonemic/v1'), iterations: 60_000, hash: 'SHA-256' }, base, 384)
    );
    const id = Array.from(bits.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
    if (this.#rooms.has(id)) return;
    const key = await crypto.subtle.importKey('raw', bits.slice(16, 48), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const room = { id, key, code, goodbye: null };
    room.goodbye = await seal(key, { s: this.sid, gone: true });
    this.#rooms.set(id, room);
    for (const c of this.#clients) c.subscribe(this.#topics(room));
    this.#beacon();
  }

  #topics(room) {
    return [`${TOPIC_PREFIX}/${room.id}/p`, `${TOPIC_PREFIX}/${room.id}/t/${this.sid}`];
  }

  // ------------------------------------------------------------ sending

  #publish(topic, bytes) {
    for (const c of this.#clients) c.publish(topic, bytes);
  }

  #send(room, suffix, value) {
    this.#tx = this.#tx
      .then(async () => this.#publish(`${TOPIC_PREFIX}/${room.id}/${suffix}`, await seal(room.key, value)))
      .catch((e) => console.error(e));
  }

  /** Announces us (name, role, whether the mic is on) to everyone in our rooms. */
  #beacon() {
    this.#lastBeacon = Date.now();
    const { pid, name, role, armed } = this.info;
    const message = { s: this.sid, v: ++this.#version, i: { pid, name, role, armed } };
    for (const room of this.#rooms.values()) this.#send(room, 'p', message);
  }

  #tick() {
    const now = Date.now();
    if (now - this.#lastBeacon >= BEACON_MS) this.#beacon();
    let changed = false;
    for (const [sid, peer] of this.#known) {
      if (now - peer.seen > EXPIRE_MS) {
        this.#forget(sid);
        changed = true;
      }
    }
    if (changed) this.#publishPeers();
  }

  #refreshStatus() {
    const open = this.#clients.some((c) => c.connected);
    if (open === this.open) return;
    this.open = open;
    this.dispatchEvent(new Event('status'));
  }

  // ------------------------------------------------------------ receiving

  async #receive(topic, payload) {
    const [, roomId, kind, target] = topic.split('/');
    const room = this.#rooms.get(roomId);
    if (!room) return;
    const msg = await unseal(room.key, payload);
    if (!msg || typeof msg !== 'object') return;

    if (kind === 'p') this.#onPresence(room, msg);
    else if (kind === 't' && target === this.sid && typeof msg.f === 'string' && Number.isInteger(msg.n)) {
      this.#onDirect(msg.f, msg.n, msg.d);
    }
  }

  #onPresence(room, msg) {
    const sid = cleanText(msg.s, 32);
    if (!sid || sid === this.sid) return;

    if (msg.gone) {
      if (this.#known.has(sid)) {
        this.#forget(sid);
        this.#publishPeers();
      }
      return;
    }
    if (!msg.i || !Number.isInteger(msg.v)) return;

    const info = {
      pid: cleanText(msg.i.pid, 64),
      name: cleanText(msg.i.name, 48) || 'Device',
      role: msg.i.role === 'mic' ? 'mic' : 'pc',
      armed: msg.i.armed === true,
    };
    if (!info.pid) return;

    let peer = this.#known.get(sid);
    const isNew = !peer;
    if (isNew) {
      peer = { info, version: 0, rooms: new Set(), seen: 0 };
      this.#known.set(sid, peer);
    }
    peer.seen = Date.now();
    const newRoom = !peer.rooms.has(room.id);
    peer.rooms.add(room.id);
    // The same beacon arrives once per broker and per shared room; only newer ones count.
    const newer = msg.v > peer.version;
    if (newer) {
      peer.version = msg.v;
      peer.info = info;
    }
    if (isNew) this.#beacon(); // let a newcomer see us without waiting for the next beacon
    if (isNew || newRoom || newer) this.#publishPeers();
  }

  #forget(sid) {
    // Sequence numbers are kept: a peer that drops out and returns (a phone waking up) carries
    // on counting where it left off, and so must we.
    this.#known.delete(sid);
  }

  #publishPeers() {
    const next = [...this.#known.entries()]
      .map(([sid, p]) => ({
        sid,
        ...p.info,
        codes: [...p.rooms].map((id) => this.#rooms.get(id)?.code).filter(Boolean),
      }))
      .sort((a, b) => a.sid.localeCompare(b.sid));
    if (JSON.stringify(next) === JSON.stringify(this.peers)) return;
    this.peers = next;
    this.dispatchEvent(new Event('peers'));
  }

  /**
   * Hands a direct message to the app exactly once and in the order it was sent, even though
   * each one arrives from several brokers that don't promise to keep pace with each other.
   */
  #onDirect(from, n, data) {
    let box = this.#inbox.get(from);
    if (!box) {
      box = { next: 1, held: new Map(), timer: 0 };
      this.#inbox.set(from, box);
    }
    if (n < box.next || box.held.has(n)) return; // duplicate
    box.held.set(n, data);

    const drain = (skipGap) => {
      clearTimeout(box.timer);
      box.timer = 0;
      if (skipGap && box.held.size) box.next = Math.min(...box.held.keys());
      while (box.held.has(box.next)) {
        const d = box.held.get(box.next);
        box.held.delete(box.next++);
        this.dispatchEvent(new CustomEvent('signal', { detail: { from, data: d } }));
      }
      // Something earlier is still missing: give it a moment, then carry on without it.
      if (box.held.size) box.timer = setTimeout(() => drain(true), REORDER_WAIT_MS);
    };
    if (!box.timer || n === box.next) drain(false);
  }
}

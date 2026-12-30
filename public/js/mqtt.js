// A minimal MQTT 3.1.1 client over WebSocket: connect, subscribe, publish and receive at QoS 0.
// That is all PhoneMic needs to pass small handshake messages through a public broker, and it
// saves shipping a full MQTT library.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8Field(text) {
  const bytes = encoder.encode(text);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = bytes.length >> 8;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function packet(header, ...parts) {
  let length = 0;
  for (const p of parts) length += p.length;
  const prefix = [header];
  let n = length;
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    prefix.push(digit);
  } while (n > 0);
  const out = new Uint8Array(prefix.length + length);
  out.set(prefix, 0);
  let at = prefix.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export class MqttClient {
  connected = false;
  #ws = null;
  #buffer = new Uint8Array(0);
  #ping = 0;
  #retry = 1000;
  #closed = false;
  #packetId = 1;

  /**
   * @param {string} url wss://host:port/path
   * @param {{ onConnect?: () => void, onMessage?: (topic: string, payload: Uint8Array) => void, onClose?: () => void }} handlers
   */
  constructor(url, handlers = {}) {
    this.url = url;
    this.handlers = handlers;
  }

  /** Connects, and keeps reconnecting until close() is called. */
  connect() {
    if (this.#closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url, 'mqtt');
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.binaryType = 'arraybuffer';
    this.#buffer = new Uint8Array(0);

    ws.onopen = () => {
      const id = 'pm' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
      // Protocol "MQTT", level 4, clean session, 30 s keep-alive.
      ws.send(packet(0x10, utf8Field('MQTT'), new Uint8Array([4, 0x02, 0, 30]), utf8Field(id)));
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') this.#receive(new Uint8Array(e.data));
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      clearInterval(this.#ping);
      const was = this.connected;
      this.connected = false;
      if (was) this.handlers.onClose?.();
      this.#scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  close() {
    this.#closed = true;
    clearInterval(this.#ping);
    try {
      if (this.connected) this.#ws.send(new Uint8Array([0xe0, 0]));
      this.#ws?.close();
    } catch {}
    this.connected = false;
  }

  subscribe(topics) {
    if (!this.connected || topics.length === 0) return;
    const id = this.#packetId++ & 0xffff || 1;
    const filters = topics.flatMap((t) => [utf8Field(t), new Uint8Array([0])]);
    this.#ws.send(packet(0x82, new Uint8Array([id >> 8, id & 0xff]), ...filters));
  }

  /** @param {Uint8Array} payload */
  publish(topic, payload) {
    if (!this.connected) return false;
    this.#ws.send(packet(0x30, utf8Field(topic), payload));
    return true;
  }

  #scheduleReconnect() {
    if (this.#closed) return;
    setTimeout(() => this.connect(), this.#retry);
    this.#retry = Math.min(this.#retry * 2, 15_000);
  }

  #receive(chunk) {
    // MQTT packets are not aligned to WebSocket frames, so collect bytes and cut packets out.
    const joined = new Uint8Array(this.#buffer.length + chunk.length);
    joined.set(this.#buffer, 0);
    joined.set(chunk, this.#buffer.length);
    let buf = joined;

    for (;;) {
      if (buf.length < 2) break;
      let length = 0;
      let shift = 0;
      let at = 1;
      let complete = false;
      while (at < buf.length && at <= 4) {
        const digit = buf[at++];
        length += (digit & 0x7f) << shift;
        shift += 7;
        if (!(digit & 0x80)) {
          complete = true;
          break;
        }
      }
      if (!complete || buf.length < at + length) break;
      this.#handle(buf[0], buf.subarray(at, at + length));
      buf = buf.subarray(at + length);
    }
    this.#buffer = buf.slice();
  }

  #handle(header, body) {
    switch (header >> 4) {
      case 2: // CONNACK
        if (body[1] !== 0) {
          this.#ws.close();
          return;
        }
        this.connected = true;
        this.#retry = 1000;
        clearInterval(this.#ping);
        this.#ping = setInterval(() => {
          if (this.#ws?.readyState === 1) this.#ws.send(new Uint8Array([0xc0, 0]));
        }, 20_000);
        this.handlers.onConnect?.();
        break;

      case 3: { // PUBLISH
        const topicLength = (body[0] << 8) | body[1];
        const topic = decoder.decode(body.subarray(2, 2 + topicLength));
        const qos = (header >> 1) & 3;
        const payload = body.subarray(2 + topicLength + (qos ? 2 : 0));
        this.handlers.onMessage?.(topic, payload.slice());
        break;
      }
      // SUBACK (9) and PINGRESP (13) need no action.
    }
  }
}

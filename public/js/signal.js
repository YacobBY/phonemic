// Connection to the signaling server: who else is here, and a way to pass them handshake messages.
//
// Events: 'status' (connected or not), 'peers' (the list changed), 'signal' ({ from, data }).

export class Signal extends EventTarget {
  peers = [];
  open = false;
  sid = null;
  info = {};
  #ws = null;
  #retry = 500;

  start(info) {
    this.info = { ...info };
    this.#connect();
  }

  /** Changes what other devices see about us (name, armed, ...). */
  update(patch) {
    Object.assign(this.info, patch);
    this.#send({ type: 'update', ...patch });
  }

  to(sid, data) {
    this.#send({ type: 'signal', to: sid, data });
  }

  peer(sid) {
    return this.peers.find((p) => p.sid === sid) ?? null;
  }

  #send(msg) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(msg));
  }

  #connect() {
    const url = new URL('ws', document.baseURI);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.#ws = ws;

    ws.onopen = () => {
      this.#retry = 500;
      this.open = true;
      ws.send(JSON.stringify({ type: 'hello', ...this.info }));
      this.dispatchEvent(new Event('status'));
    };

    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.sid = msg.sid;
      } else if (msg.type === 'peers') {
        this.peers = Array.isArray(msg.peers) ? msg.peers : [];
        this.dispatchEvent(new Event('peers'));
      } else if (msg.type === 'signal') {
        this.dispatchEvent(new CustomEvent('signal', { detail: { from: msg.from, data: msg.data } }));
      }
    };

    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.open = false;
      this.peers = [];
      this.dispatchEvent(new Event('status'));
      this.dispatchEvent(new Event('peers'));
      setTimeout(() => this.#connect(), this.#retry);
      this.#retry = Math.min(this.#retry * 2, 5000);
    };
  }
}

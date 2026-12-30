// Phone side: capture the microphone and send it to the computers the user has allowed.

import { $, el, setChildren, store, randomHex, hmacHex, fingerprint, authMessage, pairs, savePair, forgetPairs, serialQueue, diag, diagText, describeCandidate, watchPeer, logRoutes } from './common.js';

/** Asks Opus for voice-friendly settings: a steady 96 kbit/s, loss recovery, 10 ms packets. */
function tuneOpus(sdp) {
  const map = /a=rtpmap:(\d+) opus\/48000\/2\r?\n/i.exec(sdp);
  if (!map) return sdp;
  const pt = map[1];
  const ours = { maxaveragebitrate: '96000', useinbandfec: '1', usedtx: '0', stereo: '0' };
  const build = (existing) => {
    const kept = existing
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s && !(s.split('=')[0] in ours));
    return [...kept, ...Object.entries(ours).map(([k, v]) => `${k}=${v}`)].join(';');
  };
  const fmtp = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  sdp = sdp.replace(/a=ptime:\d+\r?\n/g, '');
  if (fmtp.test(sdp)) {
    return sdp.replace(fmtp, (_, params) => `a=fmtp:${pt} ${build(params)}\r\na=ptime:10`);
  }
  return sdp.replace(map[0], `${map[0]}a=fmtp:${pt} ${build('')}\r\na=ptime:10\r\n`);
}

function micErrorText(e) {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access is blocked. Allow the microphone for this site in your browser settings, then tap again.';
    case 'NotFoundError':
      return 'No microphone was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone is busy. Close other apps that are using it (a call, a recorder) and tap again.';
    default:
      return `Couldn't start the microphone: ${e?.message ?? e}`;
  }
}

export function startMic(signal, config) {
  const conns = new Map();    // sid -> connection to a PC
  const requests = new Map(); // sid -> { pid, name, unverified } waiting for Allow / Deny
  const denied = new Set();   // device ids declined during this visit
  const inOrder = serialQueue();

  const opts = {
    // Off by default: the raw microphone sounds most natural, and the apps people talk in
    // (Discord, Zoom, ...) do their own clean-up. Stacking both chops words and pumps the volume.
    ns: store.get('ns', false),
    agc: store.get('agc', false),
    ec: store.get('ec', false),
    auto: store.get('autoStart', true),
  };

  let stream = null;
  let track = null;
  let armed = false;
  let starting = false;
  let muted = false;
  let wake = null;

  const micBtn = $('micBtn');

  // ------------------------------------------------------------ microphone

  const constraints = () => ({
    audio: {
      echoCancellation: opts.ec,
      noiseSuppression: opts.ns,
      autoGainControl: opts.agc,
      channelCount: 1,
    },
    video: false,
  });

  function showError(text) {
    $('micError').hidden = !text;
    $('micError').textContent = text ?? '';
  }

  function adopt(newStream) {
    stream = newStream;
    track = stream.getAudioTracks()[0];
    track.enabled = !muted;
    track.onended = () => {
      if (!armed) return;
      disarm(false);
      showError('The microphone was taken over by the system or another app. Tap to start again.');
    };
  }

  function release() {
    if (track) track.onended = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    track = null;
  }

  async function arm() {
    if (armed || starting) return;
    starting = true;
    showError(null);
    render();
    let s;
    try {
      s = await navigator.mediaDevices.getUserMedia(constraints());
    } catch (e) {
      starting = false;
      showError(micErrorText(e));
      render();
      return;
    }
    starting = false;
    muted = false;
    adopt(s);
    armed = true;
    store.set('wasArmed', true);
    attachMeter();
    keepAwake();
    signal.update({ armed: true });
    render();
  }

  /** @param forget true when the user turned the mic off, so it stays off next time. */
  function disarm(forget) {
    for (const sid of [...conns.keys()]) closeConn(sid, true);
    requests.clear();
    release();
    armed = false;
    muted = false;
    if (forget) store.set('wasArmed', false);
    wake?.release().catch(() => {});
    wake = null;
    $('dimOverlay').hidden = true;
    micBtn.style.setProperty('--level', '0');
    signal.update({ armed: false });
    render();
  }

  /** Re-opens the microphone with the current sound settings without dropping connections. */
  async function recapture() {
    if (!armed) return;
    try {
      const s = await navigator.mediaDevices.getUserMedia(constraints());
      const old = stream;
      const oldTrack = track;
      adopt(s);
      for (const c of conns.values()) {
        if (c.live) await c.sender.replaceTrack(track);
      }
      if (oldTrack) oldTrack.onended = null;
      old?.getTracks().forEach((t) => t.stop());
      attachMeter();
    } catch (e) {
      showError(micErrorText(e));
    }
  }

  function setMuted(value) {
    muted = value;
    if (track) track.enabled = !muted;
    for (const c of conns.values()) sendState(c);
    render();
  }

  // ------------------------------------------------------------ level meter

  let audioCtx = null;
  let analyser = null;
  let source = null;
  let samples = null;
  let shown = 0;
  let raf = 0;

  function attachMeter() {
    try {
      audioCtx ??= new (window.AudioContext ?? window.webkitAudioContext)();
      if (!analyser) {
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        samples = new Float32Array(analyser.fftSize);
      }
      source?.disconnect();
      source = audioCtx.createMediaStreamSource(stream);
      source.connect(analyser);
      audioCtx.resume().catch(() => {});
      if (!raf) raf = requestAnimationFrame(drawMeter);
    } catch {
      // The meter is decoration; streaming works without it.
    }
  }

  function drawMeter() {
    raf = armed ? requestAnimationFrame(drawMeter) : 0;
    let peak = 0;
    if (armed && !muted && analyser) {
      analyser.getFloatTimeDomainData(samples);
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
    }
    shown = Math.max(peak, shown * 0.88);
    micBtn.style.setProperty('--level', Math.min(1, shown * 1.8).toFixed(3));
  }

  // ------------------------------------------------------------ staying awake

  async function keepAwake() {
    if (!armed || wake || !('wakeLock' in navigator)) return;
    try {
      wake = await navigator.wakeLock.request('screen');
      wake.addEventListener('release', () => (wake = null));
    } catch {
      // Denied on low battery, for example. The user can keep the screen on themselves.
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    keepAwake();
    audioCtx?.resume().catch(() => {});
  });

  // ------------------------------------------------------------ connections

  function sendCtl(conn, msg) {
    if (conn.dc?.readyState === 'open') conn.dc.send(JSON.stringify(msg));
  }

  function sendState(conn) {
    sendCtl(conn, { t: 'state', muted });
  }

  function closeConn(sid, sayBye, hold = false) {
    const conn = conns.get(sid);
    if (!conn) return;
    conns.delete(sid);
    clearTimeout(conn.timer);
    diag(`[${conn.name}]`, 'closed', sayBye ? '(by this phone)' : '(by the computer or the network)');
    if (sayBye) signal.to(sid, { t: 'bye', hold });
    if (conn.dc) conn.dc.onclose = null;
    conn.pc.onconnectionstatechange = null;
    conn.pc.close();
    render();
  }

  function addRequest(sid, peer, unverified) {
    if (!requests.has(sid)) navigator.vibrate?.(120);
    requests.set(sid, { pid: peer.pid, name: peer.name, unverified });
    signal.to(sid, { t: 'pending' });
    render();
  }

  async function goLive(conn) {
    conn.live = true;
    diag(`[${conn.name}]`, 'live: microphone attached');
    showError(null);
    await conn.sender.replaceTrack(track);
    try {
      const p = conn.sender.getParameters();
      if (p.encodings?.length) {
        p.encodings[0].maxBitrate = 96000;
        p.encodings[0].priority = 'high';
        p.encodings[0].networkPriority = 'high';
        await conn.sender.setParameters(p);
      }
    } catch {
      // Not every browser lets these be set; the SDP hints already cover the important part.
    }
    sendState(conn);
    sendCtl(conn, { t: 'live' });
    render();
  }

  /**
   * Opens a connection to a PC. The microphone track is only attached once the PC is known to
   * be one the user approved: either they just tapped Allow (`pairing`), or the PC proves it
   * holds the secret from an earlier pairing.
   */
  async function connect(sid, peer, pairing) {
    closeConn(sid, false);
    const pc = new RTCPeerConnection({ iceServers: config.iceServers ?? [] });
    const conn = { sid, pid: peer.pid, name: peer.name, pc, dc: null, sender: null, live: false, nonce: null, secret: null, timer: 0, stage: 'offer', early: [] };
    conns.set(sid, conn);
    const tag = `[${peer.name}]`;
    diag(tag, pairing ? 'connecting (new pairing)' : 'connecting (paired)');
    watchPeer(pc, tag);
    pc.addEventListener('iceconnectionstatechange', () => {
      if (['connected', 'completed'].includes(pc.iceConnectionState) && conn.stage === 'answer') conn.stage = 'network';
    });

    conn.sender = pc.addTransceiver('audio', { direction: 'sendonly' }).sender;
    const dc = (conn.dc = pc.createDataChannel('ctl'));

    dc.onopen = async () => {
      conn.stage = 'channel';
      diag(tag, 'control channel open');
      const mine = fingerprint(pc.localDescription?.sdp);
      const theirs = fingerprint(pc.remoteDescription?.sdp);
      if (pairing) {
        conn.secret = randomHex(32);
        sendCtl(conn, { t: 'pair', secret: conn.secret });
      } else {
        const secret = pairs()[conn.pid]?.secret;
        if (!secret) return closeConn(conn.sid, true);
        conn.nonce = randomHex(16);
        sendCtl(conn, {
          t: 'auth',
          nonce: conn.nonce,
          mac: await hmacHex(secret, authMessage('mic', conn.nonce, mine, theirs)),
        });
      }
    };

    dc.onmessage = async (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (conn.live || conns.get(conn.sid) !== conn) return;

      if (msg.t === 'paired' && conn.secret) {
        savePair(conn.pid, conn.secret, conn.name);
        await goLive(conn);
      } else if (msg.t === 'auth' && conn.nonce) {
        const secret = pairs()[conn.pid]?.secret;
        const mine = fingerprint(pc.localDescription?.sdp);
        const theirs = fingerprint(pc.remoteDescription?.sdp);
        const expected = secret && (await hmacHex(secret, authMessage('pc', conn.nonce, mine, theirs)));
        if (expected && msg.mac === expected) {
          await goLive(conn);
        } else {
          // Same device id as a paired computer, but it can't prove it: ask the user.
          closeConn(conn.sid, true);
          const current = signal.peer(conn.sid);
          if (current && armed) addRequest(conn.sid, current, true);
        }
      }
    };

    dc.onclose = () => {
      if (conns.get(conn.sid) === conn) closeConn(conn.sid, false);
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) signal.to(conn.sid, { t: 'ice', candidate: e.candidate.toJSON() });
    };

    pc.onconnectionstatechange = async () => {
      const state = pc.connectionState;
      if (state === 'failed' && !conn.live) await giveUp('no route worked');
      else if (state === 'failed' || state === 'closed') closeConn(conn.sid, false);
      // A PC that also left the page is gone for good; don't wait for the slow timeout.
      else if (state === 'disconnected' && signal.open && !signal.peer(conn.sid)) closeConn(conn.sid, false);
      render();
    };

    // Ends an attempt that isn't getting anywhere, and says where it got stuck: each stage
    // points at a different culprit.
    const giveUp = async (reason) => {
      if (conn.live || conn.gaveUp || conns.get(conn.sid) !== conn) return;
      conn.gaveUp = true;
      const why = {
        offer: `${conn.name} didn't answer. Check that its PhoneMic tab is still open, then try again.`,
        answer: `This phone and ${conn.name} found each other, but the network won't let them talk directly. That happens on mobile data, on guest Wi-Fi, when the router keeps Wi-Fi devices apart ("client/AP isolation"), or when the two are behind different routers.`,
        network: `Reached ${conn.name}, but the secure channel never opened. Try again.`,
        channel: `Connected to ${conn.name}, but it didn't confirm the pairing. Try again.`,
      }[conn.stage];
      diag(tag, `gave up (${reason}) at stage:`, conn.stage);
      await logRoutes(pc, tag);
      showError(why);
      // Hand our side of the story to the computer, so both halves can be read in one place.
      signal.to(conn.sid, { t: 'diag', lines: diagText().split('\n').slice(-80) });
      closeConn(conn.sid, true);
    };
    conn.timer = setTimeout(() => giveUp('20 s passed'), 20_000);

    render();
    try {
      await pc.setLocalDescription(await pc.createOffer());
      signal.to(conn.sid, { t: 'offer', sdp: pc.localDescription.sdp });
      diag(tag, 'offer sent');
    } catch (e) {
      console.error(e);
      closeConn(conn.sid, true);
    }
  }

  async function addCandidate(conn, candidate) {
    try {
      await conn.pc.addIceCandidate(candidate);
      diag(`[${conn.name}]`, 'remote candidate:', describeCandidate(candidate));
    } catch (e) {
      diag(`[${conn.name}]`, 'remote candidate rejected:', describeCandidate(candidate), e.message);
    }
  }

  async function onSignal(sid, data) {
    const peer = signal.peer(sid);
    const conn = conns.get(sid);
    switch (data?.t) {
      case 'want':
        if (!armed || !peer || peer.role !== 'pc' || conn) return;
        if (requests.has(sid)) signal.to(sid, { t: 'pending' }); // still waiting for the user
        else if (denied.has(peer.pid)) signal.to(sid, { t: 'denied' });
        else if (pairs()[peer.pid]) await connect(sid, peer, false);
        else addRequest(sid, peer, false);
        break;

      case 'answer':
        if (!conn || typeof data.sdp !== 'string') return;
        diag(`[${conn.name}]`, 'answer received');
        try {
          await conn.pc.setRemoteDescription({ type: 'answer', sdp: tuneOpus(data.sdp) });
        } catch (e) {
          // Some browser didn't like our Opus tuning: the untouched answer still works.
          diag(`[${conn.name}]`, 'tuned answer rejected:', e.message);
          await conn.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        }
        conn.stage = 'answer';
        for (const c of conn.early.splice(0)) await addCandidate(conn, c);
        break;

      case 'ice':
        if (!conn || !data.candidate) return;
        // A candidate can overtake the answer it belongs to; keep it until the answer is in.
        if (!conn.pc.remoteDescription) conn.early.push(data.candidate);
        else await addCandidate(conn, data.candidate);
        break;

      case 'bye':
        closeConn(sid, false);
        if (requests.delete(sid)) render();
        break;
    }
  }

  signal.addEventListener('signal', (e) => {
    const { from, data } = e.detail;
    inOrder(from, () => onSignal(from, data));
  });

  signal.addEventListener('peers', () => {
    if (signal.open) {
      for (const sid of [...requests.keys()]) {
        if (!signal.peer(sid)) requests.delete(sid);
      }
      for (const c of [...conns.values()]) {
        if (c.pc.connectionState === 'disconnected' && !signal.peer(c.sid)) closeConn(c.sid, false);
      }
    }
    render();
  });

  signal.addEventListener('status', () => {
    // Our details are re-sent on every reconnect; make sure they are current.
    signal.info.armed = armed;
    render();
  });

  // ------------------------------------------------------------ UI

  function render() {
    const live = [...conns.values()].filter((c) => c.live);
    const pcsHere = signal.peers.filter((p) => p.role === 'pc').length;

    micBtn.setAttribute('aria-pressed', String(armed));
    micBtn.classList.toggle('muted', armed && muted);

    let status;
    let hint = '';
    if (starting) {
      status = 'Starting…';
    } else if (!armed) {
      status = 'Tap to start';
      hint = 'Turns this phone into a microphone for your computer.';
    } else if (live.length) {
      status = muted ? 'Muted' : 'Live';
      hint = `Your computer hears this phone: ${live.map((c) => c.name).join(', ')}`;
    } else if (requests.size) {
      status = 'A computer wants to listen';
    } else if (conns.size) {
      status = 'Connecting…';
    } else if (!signal.open) {
      status = 'Reconnecting…';
      hint = 'Lost contact with the PhoneMic page. Check the internet connection.';
    } else if (pcsHere) {
      status = 'Ready';
      hint = 'Found your computer. Press Connect there to use this phone as its microphone.';
    } else {
      status = 'Looking for your computer…';
      hint = 'Open this same page on the PC. On the same Wi-Fi it finds this phone by itself, or scan the QR code shown there.';
    }
    $('micStatus').textContent = status;
    $('micHint').textContent = hint;

    setChildren($('requests'),
      [...requests.entries()].map(([sid, r]) =>
        el('div', { class: 'card' },
          el('div', { class: 'who' }, el('b', {}, r.name), el('div', { class: 'muted small' }, 'wants to use this phone as its microphone')),
          r.unverified && el('div', { class: 'warn' }, "This looks like a computer you've paired before, but it couldn't prove it. Only allow it if you just set it up again."),
          el('div', { class: 'actions' },
            el('button', {
              class: 'btn',
              onclick: () => {
                requests.delete(sid);
                denied.add(r.pid);
                signal.to(sid, { t: 'denied' });
                render();
              },
            }, 'Deny'),
            el('button', {
              class: 'btn primary',
              onclick: () => {
                const peer = signal.peer(sid);
                requests.delete(sid);
                if (peer && armed) inOrder(sid, () => connect(sid, peer, true));
                else render();
              },
            }, 'Allow')
          )
        )
      )
    );

    setChildren($('pcList'),
      [...conns.values()].map((c) =>
        el('li', { class: c.live ? 'live' : '' },
          el('div', { class: 'who' }, el('b', {}, c.name), el('span', {}, c.live ? 'Listening' : 'Connecting…')),
          el('button', { class: 'btn', onclick: () => closeConn(c.sid, true, true) }, 'Stop')
        )
      )
    );

    $('micActions').hidden = !armed;
    $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
    $('muteBtn').classList.toggle('active', muted);
  }

  micBtn.addEventListener('click', () => {
    audioCtx?.resume().catch(() => {});
    if (armed) disarm(true);
    else arm();
  });

  $('muteBtn').addEventListener('click', () => setMuted(!muted));

  // "Dim screen": the phone has to stay awake to keep the mic running, so offer a black
  // screen that saves battery and ignores stray touches. A double tap brings the page back.
  const dim = $('dimOverlay');
  let lastTap = 0;
  $('dimBtn').addEventListener('click', () => (dim.hidden = false));
  dim.addEventListener('pointerup', (e) => {
    if (e.timeStamp - lastTap < 400) dim.hidden = true;
    lastTap = e.timeStamp;
  });

  for (const [id, key, storeKey] of [['optNs', 'ns', 'ns'], ['optAgc', 'agc', 'agc'], ['optEc', 'ec', 'ec'], ['optAuto', 'auto', 'autoStart']]) {
    const box = $(id);
    box.checked = opts[key];
    box.addEventListener('change', () => {
      opts[key] = box.checked;
      store.set(storeKey, box.checked);
      if (key !== 'auto') recapture();
    });
  }

  $('forgetBtn').addEventListener('click', () => {
    forgetPairs();
    for (const sid of [...conns.keys()]) closeConn(sid, true, true);
    $('forgetBtn').textContent = 'Forgotten';
    setTimeout(() => ($('forgetBtn').textContent = 'Forget paired computers'), 1500);
  });

  // Tell the PC right away when the page is closed, instead of leaving it to time out.
  window.addEventListener('pagehide', () => {
    for (const sid of conns.keys()) signal.to(sid, { t: 'bye' });
  });

  render();

  // Pick up where the last visit left off, if the browser already trusts this site with the mic.
  (async () => {
    if (!opts.auto || !store.get('wasArmed', false)) return;
    try {
      const status = await navigator.permissions.query({ name: 'microphone' });
      if (status.state === 'granted') arm();
    } catch {
      // Browsers without the permissions API just wait for a tap.
    }
  })();

}

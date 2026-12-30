// PC side: receive a phone's microphone and play it into the chosen audio output — normally a
// virtual audio cable, whose other end every app on the PC sees as a microphone.

import { $, el, setChildren, store, hmacHex, fingerprint, authMessage, pairs, savePair, serialQueue, diag, describeCandidate, watchPeer, logRoutes } from './common.js';

const VIRTUAL_CABLE = /cable input|steam streaming microphone|voicemeeter.*input|virtual/i;
const PSEUDO_DEVICES = new Set(['default', 'communications']);
const LATENCY_MS = { low: 0, auto: null, stable: 200 };

/**
 * The recording device at the other end of a virtual cable. Both ends carry the driver's name
 * in brackets — "CABLE Input (VB-Audio Virtual Cable)" / "CABLE Output (VB-Audio Virtual
 * Cable)" — which is more dependable than the browser's device grouping.
 */
export function cableMicrophone(output, inputs) {
  const driver = /\(([^()]+)\)\s*$/.exec(output.label)?.[1];
  if (!driver) return null;
  return inputs.find((d) => !PSEUDO_DEVICES.has(d.deviceId) && d.label.endsWith(`(${driver})`)) ?? null;
}

export function startReceiver(signal, config, { myCode }) {
  const conns = new Map();   // sid -> connection to a phone
  const wanted = new Map();  // sid -> { at, approved } for phones we've asked to connect
  const notes = new Map();   // sid -> why a phone isn't connected ('pending', 'denied', ...)
  const manual = new Set();  // sids the user pressed Connect on
  const held = new Set();    // device ids not to connect to automatically
  const inOrder = serialQueue();

  let sinkId = store.get('sinkId', '');
  let volume = store.get('volume', 100);
  let latency = store.get('latency', 'low');
  let muted = false;
  let outputs = [];
  let inputs = [];
  let labelsKnown = false;

  const canRoute = 'setSinkId' in HTMLMediaElement.prototype;
  // Firefox has its own "which speakers?" picker, and only lists outputs chosen through it.
  const canPick = typeof navigator.mediaDevices.selectAudioOutput === 'function';

  // ------------------------------------------------------------ playback

  function applyLatency(conn) {
    const r = conn.receiver;
    if (!r) return;
    const ms = LATENCY_MS[latency];
    try {
      if ('jitterBufferTarget' in r) r.jitterBufferTarget = ms;
      else if ('playoutDelayHint' in r) r.playoutDelayHint = ms === null ? null : ms / 1000;
    } catch {
      // Purely a hint; ignore browsers that reject it.
    }
  }

  async function route(audio) {
    if (!canRoute || !sinkId) return;
    try {
      await audio.setSinkId(sinkId);
      showSinkError(null);
    } catch (e) {
      // The remembered device is gone (unplugged, driver removed): fall back to the default.
      showSinkError("The chosen output isn't available right now, so the sound is going to the default speakers.");
    }
  }

  async function play(audio) {
    try {
      await audio.play();
      $('soundBtn').hidden = true;
    } catch (e) {
      // Browsers won't start sound on a page nobody has clicked yet.
      if (e.name === 'NotAllowedError') $('soundBtn').hidden = false;
    }
  }

  /** Starts playing a phone once it is both trusted and actually sending a track. */
  async function maybePlay(conn) {
    if (!conn.trusted || !conn.track || conn.audio) return;
    const audio = (conn.audio = new Audio());
    audio.srcObject = new MediaStream([conn.track]);
    audio.volume = volume / 100;
    audio.muted = muted;
    await route(audio); // before play(), so nothing leaks out of the wrong device
    if (conns.get(conn.sid) === conn) await play(audio);
    render();
  }

  // ------------------------------------------------------------ connections

  function sendCtl(conn, msg) {
    if (conn.dc?.readyState === 'open') conn.dc.send(JSON.stringify(msg));
  }

  function closeConn(sid, sayBye) {
    const conn = conns.get(sid);
    if (!conn) return;
    conns.delete(sid);
    clearTimeout(conn.timer);
    diag(`[${conn.name}]`, 'closed', sayBye ? '(by this computer)' : '(by the phone or the network)');
    if (sayBye) signal.to(sid, { t: 'bye' });
    if (conn.audio) {
      conn.audio.pause();
      conn.audio.srcObject = null;
    }
    if (conn.dc) conn.dc.onclose = null;
    conn.pc.onconnectionstatechange = null;
    conn.pc.close();
    render();
  }

  function connFor(peer) {
    if (conns.has(peer.sid)) return conns.get(peer.sid);
    // The same phone after its page reloaded shows up under a new session id.
    for (const c of conns.values()) {
      if (c.pid === peer.pid && c.pc.connectionState === 'connected') return c;
    }
    return null;
  }

  /** Asks phones to connect: paired ones and ones that scanned our QR code automatically. */
  function ask() {
    const now = Date.now();
    const known = pairs();
    for (const p of signal.peers) {
      if (p.role !== 'mic' || !p.armed || connFor(p)) continue;
      const scanned = p.codes?.includes(myCode) ?? false;
      const auto = !held.has(p.pid) && (p.pid in known || scanned);
      if (!auto && !manual.has(p.sid)) continue;
      if (now - (wanted.get(p.sid)?.at ?? 0) < 2500) continue;
      // `approved`: the user chose this phone here (clicked Connect, or showed it our QR code),
      // which is what lets it start a brand-new pairing.
      wanted.set(p.sid, { at: now, approved: manual.has(p.sid) || scanned });
      signal.to(p.sid, { t: 'want' });
    }
  }

  async function onCtl(conn, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const mine = fingerprint(conn.pc.localDescription?.sdp);
    const theirs = fingerprint(conn.pc.remoteDescription?.sdp);

    switch (msg.t) {
      case 'pair':
        if (conn.trusted || typeof msg.secret !== 'string' || !/^[0-9a-f]{64}$/.test(msg.secret)) return;
        if (!conn.approved) {
          // A phone we know wants to pair from scratch. Could be a reset — or someone
          // pretending to be it — so the person at the PC has to press Connect.
          notes.set(conn.sid, 'repair');
          held.add(conn.pid);
          closeConn(conn.sid, true);
          return;
        }
        savePair(conn.pid, msg.secret, conn.name);
        conn.trusted = true;
        diag(`[${conn.name}]`, 'paired');
        sendCtl(conn, { t: 'paired' });
        await maybePlay(conn);
        break;

      case 'auth': {
        if (conn.trusted || typeof msg.nonce !== 'string') return;
        const secret = pairs()[conn.pid]?.secret;
        if (!secret) {
          sendCtl(conn, { t: 'auth', mac: null });
          return;
        }
        const expected = await hmacHex(secret, authMessage('mic', msg.nonce, theirs, mine));
        if (msg.mac !== expected) {
          notes.set(conn.sid, 'unverified');
          held.add(conn.pid);
          closeConn(conn.sid, true);
          return;
        }
        conn.trusted = true;
        diag(`[${conn.name}]`, 'verified as the paired phone');
        sendCtl(conn, { t: 'auth', mac: await hmacHex(secret, authMessage('pc', msg.nonce, theirs, mine)) });
        await maybePlay(conn);
        break;
      }

      case 'state':
        conn.remoteMuted = msg.muted === true;
        break;

      case 'live':
        conn.live = true;
        break;
    }
    render();
  }

  async function accept(sid, peer, sdp) {
    closeConn(sid, false);
    const pc = new RTCPeerConnection({ iceServers: config.iceServers ?? [] });
    const conn = {
      sid, pid: peer.pid, name: peer.name, pc,
      dc: null, track: null, receiver: null, audio: null,
      approved: wanted.get(sid)?.approved === true,
      trusted: false, live: false, remoteMuted: false,
      stats: null, timer: 0,
    };
    conns.set(sid, conn);
    notes.delete(sid);
    const tag = `[${peer.name}]`;
    diag(tag, 'offer received');
    watchPeer(pc, tag);
    // If it never gets anywhere, record which network routes were tried before the phone gives up.
    conn.timer = setTimeout(() => {
      if (!conn.trusted && conns.get(conn.sid) === conn) {
        diag(tag, 'still not connected after 15 s');
        logRoutes(pc, tag);
        giveUp();
      }
    }, 15_000);

    pc.ontrack = (e) => {
      conn.track = e.track;
      conn.receiver = e.receiver;
      applyLatency(conn);
      maybePlay(conn);
    };

    pc.ondatachannel = (e) => {
      diag(tag, 'control channel open');
      conn.dc = e.channel;
      e.channel.onmessage = (ev) => onCtl(conn, ev.data).catch((err) => console.error(err));
      e.channel.onclose = () => {
        if (conns.get(conn.sid) === conn) closeConn(conn.sid, false);
      };
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) signal.to(conn.sid, { t: 'ice', candidate: e.candidate.toJSON() });
    };

    const giveUp = () => {
      if (conn.gaveUp || conn.trusted || conns.get(conn.sid) !== conn) return;
      conn.gaveUp = true;
      notes.set(conn.sid, 'unreachable');
      // Don't keep making a new phone ask its owner again and again; wait for "Try again".
      if (!(conn.pid in pairs())) {
        manual.delete(conn.sid);
        held.add(conn.pid);
      }
    };

    pc.onconnectionstatechange = async () => {
      const state = pc.connectionState;
      if (state === 'failed') {
        // Record which routes were tried before the connection object is thrown away.
        await logRoutes(pc, tag);
        giveUp();
        closeConn(conn.sid, false);
      } else if (state === 'closed') closeConn(conn.sid, false);
      else if (state === 'disconnected' && signal.open && !signal.peer(conn.sid)) closeConn(conn.sid, false);
      render();
    };

    render();
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      signal.to(sid, { t: 'answer', sdp: pc.localDescription.sdp });
      diag(tag, 'answer sent');
    } catch (e) {
      diag(tag, 'could not answer:', e.message);
      console.error(e);
      closeConn(sid, true);
    }
  }

  async function onSignal(sid, data) {
    const peer = signal.peer(sid);
    const conn = conns.get(sid);
    switch (data?.t) {
      case 'offer':
        // Only phones we asked may connect; anything else on the network is ignored.
        if (!peer || peer.role !== 'mic' || !wanted.has(sid) || typeof data.sdp !== 'string') return;
        await accept(sid, peer, data.sdp);
        break;

      case 'ice':
        if (!conn || !data.candidate) return;
        try {
          await conn.pc.addIceCandidate(data.candidate);
          diag(`[${conn.name}]`, 'remote candidate:', describeCandidate(data.candidate));
        } catch (e) {
          diag(`[${conn.name}]`, 'remote candidate rejected:', describeCandidate(data.candidate), e.message);
        }
        break;

      case 'pending':
        if (wanted.has(sid)) notes.set(sid, 'pending');
        break;

      case 'diag':
        // The phone's log of a connection attempt that failed, for "Connection details".
        if (!wanted.has(sid) || !Array.isArray(data.lines)) return;
        for (const line of data.lines.slice(-80)) {
          if (typeof line === 'string') diag('phone>', line.slice(0, 300));
        }
        return;

      case 'denied':
        if (!wanted.has(sid)) return;
        notes.set(sid, 'denied');
        manual.delete(sid);
        if (peer) held.add(peer.pid);
        break;

      case 'bye':
        closeConn(sid, false);
        if (data.hold) {
          manual.delete(sid);
          if (peer) held.add(peer.pid);
          notes.set(sid, 'stopped');
        }
        break;
    }
    render();
  }

  signal.addEventListener('signal', (e) => {
    const { from, data } = e.detail;
    inOrder(from, () => onSignal(from, data));
  });

  signal.addEventListener('peers', () => {
    if (signal.open) {
      const here = new Set(signal.peers.map((p) => p.sid));
      for (const map of [wanted, notes]) {
        for (const sid of [...map.keys()]) if (!here.has(sid)) map.delete(sid);
      }
      for (const sid of [...manual]) if (!here.has(sid)) manual.delete(sid);
      for (const c of [...conns.values()]) {
        if (c.pc.connectionState === 'disconnected' && !here.has(c.sid)) closeConn(c.sid, false);
      }
      // A phone whose mic was switched off stops being "pending".
      for (const p of signal.peers) if (!p.armed) notes.delete(p.sid);
    }
    ask();
    render();
  });

  signal.addEventListener('status', render);
  setInterval(ask, 1000);

  // ------------------------------------------------------------ output device

  function showSinkError(text) {
    $('sinkError').hidden = !text;
    $('sinkError').textContent = text ?? '';
  }

  const realOutputs = () => outputs.filter((d) => !PSEUDO_DEVICES.has(d.deviceId));
  let triedUnlock = false;

  async function refreshDevices() {
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {}
    outputs = devices.filter((d) => d.kind === 'audiooutput');
    inputs = devices.filter((d) => d.kind === 'audioinput');
    labelsKnown = outputs.some((d) => d.label);

    // Chrome hides device names again on every page load until the page has opened a
    // microphone once, even if permission was granted earlier. When it was, do that quietly
    // instead of making the user press "Show my audio devices" each time.
    if (!labelsKnown && !canPick && !triedUnlock) {
      triedUnlock = true;
      try {
        const status = await navigator.permissions.query({ name: 'microphone' });
        if (status.state === 'granted') {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
          return refreshDevices();
        }
      } catch {
        // No permissions API, or no microphone: the button is still there.
      }
    }

    if (labelsKnown && !sinkId) {
      // First visit: go straight to the virtual cable if there is one.
      const cable = realOutputs().find((d) => /cable input/i.test(d.label)) ?? realOutputs().find((d) => VIRTUAL_CABLE.test(d.label));
      if (cable) await setSink(cable.deviceId);
    }
    renderSinks();
  }

  async function setSink(id) {
    sinkId = id;
    store.set('sinkId', id);
    showSinkError(null);
    for (const c of conns.values()) if (c.audio) await route(c.audio);
  }

  function renderSinks() {
    $('sinkSetup').hidden = labelsKnown || !canRoute;
    $('sinkChooser').hidden = !labelsKnown || !canRoute;
    $('sinkPickBtn').hidden = !canPick;
    if (canPick) {
      $('sinkSetupText').textContent = 'To act as a microphone, the sound has to be sent into a virtual audio cable. Choose it as the output device.';
      $('sinkAllowBtn').textContent = 'Choose output device';
    }
    if (!canRoute) {
      showSinkError("This browser can't send sound to a specific device, so it can only play through the speakers. Use Chrome or Edge on the PC to make the phone a real microphone.");
      return;
    }
    if (!labelsKnown) return;

    const select = $('sinkSelect');
    select.replaceChildren(
      ...outputs.map((d) =>
        el('option', { value: d.deviceId }, VIRTUAL_CABLE.test(d.label) && !PSEUDO_DEVICES.has(d.deviceId) ? `${d.label} — virtual microphone` : d.label)
      )
    );
    const current = outputs.find((d) => d.deviceId === sinkId) ?? outputs.find((d) => d.deviceId === 'default') ?? outputs[0];
    if (current) select.value = current.deviceId;

    checkCable(false);

    const hint = $('sinkHint');
    const anyCable = realOutputs().some((d) => VIRTUAL_CABLE.test(d.label));
    if (current && VIRTUAL_CABLE.test(current.label)) {
      // The cable's other end is the recording device apps should use.
      const twin = cableMicrophone(current, inputs);
      const micName = twin?.label ?? (/cable input/i.test(current.label) ? 'CABLE Output' : 'the matching virtual microphone');
      hint.replaceChildren('In Discord, Zoom, OBS or your game, choose ', el('b', {}, micName), ' as the microphone.');
    } else if (anyCable) {
      hint.textContent = 'This plays the phone through your speakers. Pick the virtual cable above to use the phone as a microphone in other apps.';
    } else {
      hint.replaceChildren(
        'No virtual audio cable was found, so the phone can only be played through speakers. Install the free ',
        el('a', { href: 'https://vb-audio.com/Cable/', target: '_blank', rel: 'noopener noreferrer' }, 'VB-CABLE'),
        ' driver once and reload this page: it gives every app a microphone called "CABLE Output" that carries the phone\'s sound.'
      );
    }
  }

  async function pickOutput() {
    try {
      const device = await navigator.mediaDevices.selectAudioOutput();
      await refreshDevices();
      await setSink(device.deviceId);
    } catch (e) {
      if (e.name !== 'NotAllowedError') showSinkError(`Couldn't choose an output device: ${e.message}`);
    }
    renderSinks();
    for (const c of conns.values()) if (c.audio) play(c.audio);
  }
  $('sinkPickBtn').addEventListener('click', pickOutput);

  // ------------------------------------------------------------ cable self-test

  // Some virtual cables are set up so that their two ends disagree about the audio format; the
  // sound then comes out at the wrong pitch and badly distorted. That can't be heard from this
  // page, so check it: play a short 1000 Hz tone into the cable and listen at its microphone end.
  let testing = false;

  async function testCable(output) {
    const twin = cableMicrophone(output, inputs);
    // (Not in Firefox: listening on the cable there would mean another permission prompt.)
    if (!twin || testing || canPick) return null;
    testing = true;
    const ctx = new AudioContext();
    let mic = null;
    const player = new Audio();
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: twin.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const osc = ctx.createOscillator();
      osc.frequency.value = 1000;
      const quiet = ctx.createGain();
      quiet.gain.value = 0.1;
      const out = ctx.createMediaStreamDestination();
      osc.connect(quiet).connect(out);
      player.srcObject = out.stream;
      await player.setSinkId(output.deviceId);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 8192;
      analyser.smoothingTimeConstant = 0;
      ctx.createMediaStreamSource(mic).connect(analyser);
      // A page nobody has clicked yet may not be allowed to make sound; don't wait forever.
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
      if (ctx.state !== 'running') return null;
      osc.start();
      await player.play();
      await new Promise((r) => setTimeout(r, 900));

      const bins = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(bins);
      const hz = ctx.sampleRate / analyser.fftSize;
      let best = Math.ceil(100 / hz);
      for (let i = best; i < Math.min(bins.length, Math.floor(10_000 / hz)); i++) if (bins[i] > bins[best]) best = i;
      return { heard: Math.round(best * hz), level: bins[best], microphone: twin.label };
    } catch (e) {
      diag('cable test failed:', e.message);
      return null;
    } finally {
      player.pause();
      player.srcObject = null;
      mic?.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
      testing = false;
    }
  }

  async function checkCable(force) {
    const current = outputs.find((d) => d.deviceId === sinkId);
    const box = $('cableResult');
    const isCable = Boolean(current && !PSEUDO_DEVICES.has(current.deviceId) && VIRTUAL_CABLE.test(current.label) && cableMicrophone(current, inputs));
    $('cableTestBtn').hidden = !isCable;
    if (!isCable) {
      box.hidden = true;
      return;
    }
    // Once per cable is enough; the tone is audible to anything listening on the virtual mic.
    const key = `cable:${current.deviceId}`;
    let result = force ? null : store.get(key);
    if (!result) {
      // Not while a phone is live: its voice would be mixed into the measurement.
      if ([...conns.values()].some((c) => c.audio)) return;
      result = await testCable(current);
      if (!result) return;
      store.set(key, result);
      diag('cable test:', `1000 Hz came back at ${result.heard} Hz (${Math.round(result.level)} dB) on ${result.microphone}`);
    }
    box.hidden = false;
    if (result.level < -80) {
      box.className = 'small bad';
      box.textContent = `Couldn't hear a test tone on "${result.microphone}". Check that the cable's volume isn't at zero or muted in Windows sound settings.`;
    } else if (Math.abs(result.heard - 1000) <= 25) {
      box.className = 'small good';
      box.textContent = 'Cable check passed: a test tone came through at the right pitch.';
    } else {
      box.className = 'small bad';
      box.replaceChildren(
        `This cable is distorting the sound: a 1000 Hz test tone came back at ${result.heard} Hz, so your voice will sound wrong in other apps. `,
        'Its two ends are set to different audio formats. In Windows Settings → System → Sound, open ',
        el('b', {}, result.microphone),
        ' and change its Format (for Steam\'s cable, "1 channel, 96000 Hz" matches its 2-channel 48000 Hz output), then press Test the cable. ',
        'Or use ', el('a', { href: 'https://vb-audio.com/Cable/', target: '_blank', rel: 'noopener noreferrer' }, 'VB-CABLE'), ' instead.'
      );
    }
  }

  $('cableTestBtn').addEventListener('click', () => checkCable(true));

  $('sinkAllowBtn').addEventListener('click', async () => {
    if (canPick) return pickOutput();
    // Browsers only reveal device names to pages that have microphone permission, so ask for
    // it once and drop the stream immediately; this page never records anything on the PC.
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    } catch (e) {
      showSinkError(
        e.name === 'NotFoundError'
          ? "The browser only lists audio devices on PCs that have some kind of microphone device. Installing a virtual cable such as VB-CABLE adds one — do that, then reload."
          : 'The browser blocked access to the device list. Allow the microphone permission for this site (it is only used to list devices) and try again.'
      );
    }
    await refreshDevices();
    for (const c of conns.values()) if (c.audio) play(c.audio);
  });

  $('sinkSelect').addEventListener('change', async () => {
    await setSink($('sinkSelect').value);
    renderSinks();
  });

  navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices);

  // ------------------------------------------------------------ controls

  $('volume').value = volume;
  $('volume').addEventListener('input', () => {
    volume = Number($('volume').value);
    store.set('volume', volume);
    for (const c of conns.values()) if (c.audio) c.audio.volume = volume / 100;
  });

  $('latency').value = latency;
  $('latency').addEventListener('change', () => {
    latency = $('latency').value;
    store.set('latency', latency);
    for (const c of conns.values()) applyLatency(c);
  });

  $('pcMuteBtn').addEventListener('click', () => {
    muted = !muted;
    for (const c of conns.values()) if (c.audio) c.audio.muted = muted;
    render();
  });

  $('soundBtn').addEventListener('click', () => {
    for (const c of conns.values()) if (c.audio) play(c.audio);
  });

  window.addEventListener('pagehide', () => {
    for (const sid of conns.keys()) signal.to(sid, { t: 'bye' });
  });

  // ------------------------------------------------------------ meter and stats

  let shown = 0;
  function drawMeter() {
    requestAnimationFrame(drawMeter);
    let level = 0;
    for (const c of conns.values()) {
      if (!c.audio || !c.receiver?.getSynchronizationSources) continue;
      for (const s of c.receiver.getSynchronizationSources()) level = Math.max(level, s.audioLevel ?? 0);
    }
    // audioLevel is linear; show it on a -54..0 dB scale like a normal level meter.
    const db = level > 0 ? 20 * Math.log10(level) : -100;
    const target = muted ? 0 : Math.min(1, Math.max(0, (db + 54) / 54));
    shown = Math.max(target, shown * 0.9);
    $('meterFill').style.setProperty('--level', shown.toFixed(3));
  }
  requestAnimationFrame(drawMeter);

  async function updateStats() {
    const conn = [...conns.values()].find((c) => c.audio && c.pc.connectionState === 'connected');
    if (!conn) {
      $('stats').textContent = '';
      return;
    }
    let inbound;
    let pair;
    const report = await conn.pc.getStats().catch(() => null);
    if (!report) return;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') inbound = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    const parts = [];
    if (pair) {
      const kind = report.get(pair.localCandidateId)?.candidateType;
      const remoteKind = report.get(pair.remoteCandidateId)?.candidateType;
      const kinds = [kind, remoteKind];
      parts.push(kinds.includes('relay') ? 'Relayed' : kinds.includes('srflx') ? 'Direct, over the internet' : 'Direct, on your network');
      if (pair.currentRoundTripTime != null) parts.push(`ping ${Math.round(pair.currentRoundTripTime * 1000)} ms`);
    }
    if (inbound) {
      const prev = conn.stats;
      conn.stats = inbound;
      if (prev) {
        const emitted = inbound.jitterBufferEmittedCount - prev.jitterBufferEmittedCount;
        if (emitted > 0) {
          parts.push(`buffer ${Math.round(((inbound.jitterBufferDelay - prev.jitterBufferDelay) / emitted) * 1000)} ms`);
        }
        const lost = inbound.packetsLost - prev.packetsLost;
        const got = inbound.packetsReceived - prev.packetsReceived;
        if (lost + got > 0) parts.push(`loss ${((Math.max(0, lost) / (lost + got)) * 100).toFixed(1)}%`);
      }
    }
    $('stats').textContent = parts.join(' · ');
  }
  setInterval(() => updateStats().catch(() => {}), 1000);

  // ------------------------------------------------------------ UI

  function rowFor(peer, conn) {
    const sid = conn?.sid ?? peer.sid;
    const name = peer?.name ?? conn.name;
    const connect = () => {
      const p = signal.peer(sid);
      if (!p) return;
      held.delete(p.pid);
      notes.delete(sid);
      manual.add(sid);
      wanted.delete(sid);
      ask();
      render();
    };
    const disconnect = () => {
      const pid = conn?.pid ?? peer?.pid;
      if (pid) held.add(pid);
      manual.delete(sid);
      wanted.delete(sid);
      notes.delete(sid);
      closeConn(sid, true);
      render();
    };

    let text;
    let button = null;
    let live = false;
    if (conn?.audio && conn.pc.connectionState === 'connected') {
      live = true;
      text = conn.remoteMuted ? 'Connected — muted on the phone' : 'Live';
      button = el('button', { class: 'btn', onclick: disconnect }, 'Disconnect');
    } else if (conn) {
      text = 'Connecting…';
      button = el('button', { class: 'btn', onclick: disconnect }, 'Cancel');
    } else if (!peer.armed) {
      text = 'Mic is off — tap the big button on the phone';
    } else {
      const note = notes.get(sid);
      const waiting = wanted.has(sid) && !held.has(peer.pid);
      if (note === 'pending') {
        text = 'Tap Allow on the phone';
        button = el('button', { class: 'btn', onclick: disconnect }, 'Cancel');
      } else if (note === 'denied') {
        text = 'Declined on the phone';
        button = el('button', { class: 'btn', onclick: connect }, 'Ask again');
      } else if (note === 'repair') {
        text = 'Pairing was reset on the phone';
        button = el('button', { class: 'btn primary', onclick: connect }, 'Pair again');
      } else if (note === 'unreachable') {
        text = "The network won't let this computer and the phone talk directly";
        button = el('button', { class: 'btn', onclick: connect }, 'Try again');
      } else if (note === 'unverified') {
        text = "Couldn't confirm this is your paired phone";
        button = el('button', { class: 'btn', onclick: connect }, 'Pair again');
      } else if (waiting) {
        text = 'Connecting…';
        button = el('button', { class: 'btn', onclick: disconnect }, 'Cancel');
      } else {
        text = note === 'stopped' ? 'Stopped on the phone' : peer.pid in pairs() ? 'Disconnected' : 'Ready to connect';
        button = el('button', { class: 'btn primary', onclick: connect }, 'Connect');
      }
    }
    return el('li', { class: live ? 'live' : '' }, el('div', { class: 'who' }, el('b', {}, name), el('span', {}, text)), button);
  }

  function render() {
    const mics = signal.peers.filter((p) => p.role === 'mic');
    const rows = mics.map((p) => rowFor(p, conns.get(p.sid) ?? null));
    // Connections that outlive their entry in the list (the server link blipped) still show.
    for (const c of conns.values()) {
      if (!mics.some((p) => p.sid === c.sid)) rows.push(rowFor(null, c));
    }
    setChildren($('phoneList'), rows);

    const live = [...conns.values()].filter((c) => c.audio && c.pc.connectionState === 'connected');
    let status;
    let hint = '';
    if (live.length) {
      status = muted ? 'Muted' : live.every((c) => c.remoteMuted) ? 'Muted on the phone' : 'Mic is live';
      hint = live.map((c) => c.name).join(', ');
    } else if (!signal.open) {
      status = 'Reconnecting…';
      hint = 'Lost contact with the PhoneMic page.';
    } else if (mics.length === 0) {
      status = 'Looking for your phone…';
      hint = 'Open this same page on your phone. On the same Wi-Fi it shows up here by itself, or scan the code below.';
    } else if (!mics.some((p) => p.armed)) {
      status = 'Phone found';
      hint = 'Tap the big microphone button on the phone.';
    } else if ([...notes.values()].includes('pending')) {
      status = 'Almost there';
      hint = 'Tap Allow on the phone to let this computer use its microphone.';
    } else if (conns.size || mics.some((p) => wanted.has(p.sid) && !held.has(p.pid))) {
      status = 'Connecting…';
    } else {
      status = 'Phone found';
      hint = 'Press Connect to use it as this computer\'s microphone.';
    }
    $('pcStatus').textContent = status;
    $('pcHint').textContent = hint;
    $('pcMuteBtn').textContent = muted ? 'Unmute' : 'Mute';
    $('pcMuteBtn').classList.toggle('active', muted);
    document.title = live.length ? (muted ? 'PhoneMic — muted' : '● PhoneMic — live') : 'PhoneMic';
  }

  render();
  refreshDevices();
}

import { $, store, deviceId, defaultName, isMobile, newRoomCode, diag, diagText } from './common.js';
import { Signal } from './signal.js';
import { RelaySignal } from './relay.js';
import { startMic } from './mic.js';
import { startReceiver } from './receiver.js';

const params = new URLSearchParams(location.search);

// Phones are microphones and computers are receivers, unless the user says otherwise.
// (?role=mic / ?role=pc forces it for one visit, which is handy for trying both on one PC.)
const forced = params.get('role');
const role = ['mic', 'pc'].includes(forced) ? forced : store.get('role') ?? (isMobile() ? 'mic' : 'pc');

// A PC owns a room code, shown as a QR code; a phone that scans it joins that room, so the two
// find each other even when they aren't behind the same public address.
let myCode = store.get('code');
if (!myCode) {
  myCode = newRoomCode();
  store.set('code', myCode);
}
let joined = store.get('joined', []);
const scanned = (params.get('r') ?? '').toUpperCase();
if (/^[A-Z0-9]{6,12}$/.test(scanned)) {
  joined = [scanned, ...joined.filter((c) => c !== scanned)].slice(0, 6);
  store.set('joined', joined);
  params.delete('r');
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : ''));
}

// "Install app": Chromium browsers offer to run the page in a window of its own, with a desktop
// and Start-menu shortcut (and a home-screen icon on Android). They tell us when that is possible.
let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('installBtn').hidden = false;
});
addEventListener('appinstalled', () => ($('installBtn').hidden = true));
$('installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null;
  $('installBtn').hidden = true;
});

function blocked(text) {
  $('blockedView').hidden = false;
  $('blockedText').textContent = text;
}

function showDiagnostics() {
  const panel = $('diagPanel');
  const paint = () => {
    if (panel.open) $('diagLog').textContent = diagText();
  };
  addEventListener('phonemic-diag', paint);
  panel.addEventListener('toggle', paint);
  $('diagCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(diagText());
      $('diagCopy').textContent = 'Copied';
    } catch {
      $('diagCopy').textContent = 'Select the text below to copy it';
    }
    setTimeout(() => ($('diagCopy').textContent = 'Copy'), 2000);
  });
}

async function boot() {
  showDiagnostics();
  diag('page', location.host + location.pathname, '| role', role, '|', navigator.userAgent);
  $('roleBtn').textContent = role === 'mic' ? 'Use this device as the receiver instead' : 'Use this device as the microphone instead';
  $('roleBtn').addEventListener('click', () => {
    store.set('role', role === 'mic' ? 'pc' : 'mic');
    params.delete('role');
    const rest = params.toString();
    location.replace(location.pathname + (rest ? `?${rest}` : ''));
  });

  if (!window.isSecureContext) {
    return blocked('Browsers only allow microphone access on secure (https://) pages. Open this page through its https:// address.');
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    return blocked('This browser is missing the audio features PhoneMic needs. Try a current version of Chrome, Edge, Safari or Firefox.');
  }

  const config = await fetch('config.json', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({}));

  let name = store.get('name') ?? defaultName();
  $('deviceName').textContent = name;

  // With PhoneMic's own server behind the page, devices are introduced by it; on a static host
  // (config.json says "relay") they meet through public message brokers instead.
  const signal = config.signaling === 'relay' ? new RelaySignal() : new Signal();
  diag('signaling:', config.signaling === 'relay' ? 'public relays' : 'own server');
  signal.addEventListener('status', () => diag('signaling', signal.open ? 'connected' : 'disconnected'));
  signal.addEventListener('peers', () => diag('devices here:', signal.peers.map((p) => `${p.name} [${p.role}${p.armed ? ', mic on' : ''}]`).join('; ') || 'none'));
  signal.addEventListener('status', () => $('linkDot').classList.toggle('on', signal.open));
  signal.start({
    pid: deviceId(),
    name,
    role,
    armed: false,
    codes: role === 'pc' ? [myCode] : joined,
  });

  const rename = (value, remember) => {
    name = value.trim().slice(0, 48);
    if (!name) return;
    if (remember) store.set('name', name);
    $('deviceName').textContent = name;
    signal.update({ name });
  };
  $('nameBtn').addEventListener('click', () => {
    const value = prompt('Name shown to your other devices:', name);
    if (value) rename(value, true);
  });
  // Chrome on Android can tell us the phone's model ("Pixel 8"), a friendlier default.
  if (!store.get('name') && navigator.userAgentData?.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['model']).then((v) => {
      if (v.model && !store.get('name')) rename(v.model, false);
    }).catch(() => {});
  }

  if (role === 'mic') {
    $('micView').hidden = false;
    startMic(signal, config);
  } else {
    $('pcView').hidden = false;
    $('browserNote').hidden = !/Firefox\//.test(navigator.userAgent);
    startReceiver(signal, config, { myCode });

    // "localhost" means nothing to a phone, so only offer a QR code for a reachable address.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const here = new URL('.', document.baseURI).href.replace(/\/$/, '');
    const base = config.shareUrl ?? (local ? null : here);
    const panel = document.querySelector('.qr-panel');
    if (base && window.qrcode) {
      const url = `${base}/?r=${myCode}`;
      const qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      $('qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      $('shareUrl').textContent = base.replace(/^https?:\/\//, '');
    } else {
      panel.hidden = true;
    }
  }
}

boot();

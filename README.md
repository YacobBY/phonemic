<img src="assets/icon.svg" width="64" height="64" alt="">

# PhoneMic

Use your phone as a microphone for your PC, with nothing to install: open the same web page on
both. On the same Wi-Fi they find each other by themselves; the phone's microphone is then
streamed straight to the PC (WebRTC, peer to peer) and played into a virtual audio cable, which
Discord, Zoom, OBS and games see as a normal microphone.

## Using it

1. **PC:** open the page in Chrome or Edge.
2. **Phone:** open the same page (or scan the QR code the PC shows) and tap the big mic button.
3. **First time only:** press **Connect** on the PC and **Allow** on the phone. A phone that
   scanned the QR code only needs **Allow**. After that the two reconnect on their own whenever
   both have the page open.
4. **PC:** under *Where the sound goes*, pick the virtual cable, then choose the cable's
   microphone in the app you want to talk in. The page tells you its exact name.

The phone's screen has to stay on while it is the microphone (browsers stop recording in the
background). **Dim screen** blacks the display to save battery.

### The virtual cable

A web page can't create a Windows microphone, so the PC needs a "virtual audio cable": an audio
output whose sound comes out of a matching microphone device. Any of these work and are picked
automatically:

- **[VB-CABLE](https://vb-audio.com/Cable/)** (free): output *CABLE Input*, microphone
  *CABLE Output*.
- **Steam** already installs one: output *Speakers (Steam Streaming Microphone)*, microphone
  *Microphone (Steam Streaming Microphone)*. Check its format, though: this driver copies audio
  from one end to the other without converting it, so if the two ends are set to different
  formats everything comes out at the wrong pitch and distorted. On the machine this was
  developed on, the output was 2 channels at 48000 Hz and the microphone 1 channel at 44100 Hz,
  and a 1000 Hz tone arrived at 459 Hz. Setting the microphone's Format to **1 channel,
  96000 Hz** (Windows Settings → System → Sound → the microphone) made it exact.

The page tests the cable for you: once a cable is selected it plays a short 1000 Hz tone into it,
listens at the microphone end, and warns if the pitch comes back wrong ("Test the cable" repeats
it).

Without a cable, the phone can still be played through the PC's speakers.

## Hosting it

Phones only allow microphone access on `https://` pages, so the page has to be served securely.

| | How devices find each other | Needs |
|---|---|---|
| **Static hosting** (GitHub Pages) | through public MQTT brokers | nothing; push and it deploys |
| **Own server** (`npm start`) | through the bundled signaling server | a host that gives you HTTPS |
| **Home network** (`npm run lan`) | same server, on your PC | accepting a certificate warning once on the phone |

**Static hosting.** `public/` is the whole site. Pushing to `main` deploys it to GitHub Pages
(`.github/workflows/pages.yml`). `public/config.json` switches the page to relay mode: devices
are introduced to each other through free public MQTT brokers (`public/js/relay.js`). Their
messages are encrypted, but the service is only as available as those brokers.

**Own server.** `npm install && npm start` serves the site and a WebSocket signaling server on
`$PORT` (default 8080); put it behind anything that terminates HTTPS. A `Dockerfile` is included.
Settings: `TRUST_PROXY_HOPS` (reverse proxies in front, default 1), `CLIENT_IP_HEADER` (e.g.
`cf-connecting-ip`), `ICE_SERVERS` (JSON, to add a TURN server).

**Home network.** `npm run lan` needs no hosting or internet: the PC opens
`http://localhost:8080`, and the phone opens the `https://192.168.x.x:8443` address it prints
(also shown as a QR code). The certificate is generated on your PC, so the phone warns once.

## How it works

- **Discovery.** Devices behind the same public IP address share a "room" and see each other,
  like LocalSend or PairDrop. A PC also has a private room code inside its QR code, for phones on
  another network (mobile data, guest Wi-Fi).
- **Audio.** Opus at 96 kbit/s in 10 ms packets, sent directly between the two browsers. Neither
  the server nor the brokers ever carry audio; they only pass the connection handshake.
- **Trust.** Being on the same network is not enough to hear a phone or to feed sound into a PC:
  each side confirms the other once. That pairing creates a shared secret, and on later
  connections both prove they hold it with an HMAC that covers the connection's DTLS
  certificate fingerprints, so the proof can't be relayed by a device (or server) in the middle.
  Until that check passes, the phone doesn't attach its microphone and the PC doesn't play.

Things to know:

- In relay mode the page asks `api.ipify.org` / `icanhazip.com` for your public IP address, and
  the network room's encryption key is derived from that address. Anyone who knows your public
  IP could therefore see your device names and send a connection request. They can't get audio
  without your confirmation.
- The very first pairing trusts the signaling path (as with any first-contact pairing).
- Use **Chrome or Edge on the PC**. Tested with a real Android phone (Chrome, Galaxy S23):
  Chrome on the PC connects and plays; Firefox on the same PC finds the phone but its audio
  connection fails (no route succeeds in either direction, cause not yet identified), so the
  page shows a notice in Firefox. Firefox does connect to a phone simulated on the same machine.
- Not yet tried on an iPhone.

## When it finds the phone but won't connect

Finding each other goes through the internet, but the audio goes directly between the two
devices, so they must be able to reach each other on the network. If the phone says the network
won't let them talk directly, the usual causes are: the phone is on mobile data or a guest Wi-Fi,
the router has "client isolation" / "AP isolation" turned on, or the PC and the phone are behind
two different routers. A quick check is `ping <phone's IP>` from the PC; the phone's IP is listed
under **Connection details** at the bottom of the page, which also records every route that was
tried.

Ways around it:

- put both on the same ordinary (non-guest) network, or turn the isolation setting off;
- give them a path of their own, for example the same Tailscale network on both;
- add a TURN relay to `iceServers` in `public/config.json` (or `ICE_SERVERS` for the server), so
  the audio is relayed over the internet when there is no direct path. It stays end-to-end
  encrypted; the page then shows "Relayed".

## Development

```
npm install
npm start                    # http://localhost:8080 — add ?role=mic in a second tab to play the phone
npm test                     # end-to-end, in real Chrome with fake audio devices
npm test -- --static         # same, but served as static files and meeting through the brokers
npm test -- --real-output    # plays into this PC's virtual cable and listens on its microphone
```

| File | What it does |
|---|---|
| `server.js` | static files + WebSocket signaling (rooms by IP and by code); `--lan` for self-signed HTTPS |
| `public/js/mic.js` | phone: capture, consent prompts, sending |
| `public/js/receiver.js` | PC: receiving, output device, level meter and stats |
| `public/js/signal.js` / `relay.js` | the two interchangeable ways devices are introduced |
| `public/js/mqtt.js` | minimal MQTT-over-WebSocket client used by `relay.js` |
| `public/vendor/qrcode.js` | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT) |

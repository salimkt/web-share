# 📡 WebShare

**Local network file sharing — no cloud, no accounts, no limits.**

Transfer files directly between devices on the same WiFi using WebRTC. Files are sent peer-to-peer in the browser; they never touch a server.

## 📲 Pair Any Two Devices — No Server, No App Install

Open **[salimkt.github.io/web-share](https://salimkt.github.io/web-share/)** on both
devices. Any device can start a share — a phone works just as well as a laptop.

**Online (fastest):**
1. On the sending device tap **Send**. It shows a room code like `K7Q-4ZP` and a QR.
2. On the other device, scan the QR with the **camera app** — or tap **Receive** and
   type the code.
3. Both devices appear in each other's list. Tap one and pick a file.

**No internet at all (offline QR):**
1. On the sending device tap **Send → No internet? Pair offline**. It shows a QR.
2. Scan it with the other device's camera app. That device shows a QR back.
3. On the sending device tap **Scan the other device's code** and point it at it.

Either way, **the file goes straight from one device to the other over your WiFi.**

### How the three old limits are worked around

| Limit | Workaround |
|---|---|
| A phone can't run a server, so it can't be the host | Nobody needs to host. Either device creates the pairing and both sides are equal. |
| A browser can't open a port | It doesn't need to. WebRTC connects the two browsers directly; only the ~1 KB handshake has to travel between them. |
| The static Pages site has no signaling server | **Online:** the handshake is relayed through free public MQTT brokers over `wss://`, **end-to-end encrypted** (AES-GCM, key derived from the room code; the topic is derived too, so the code never appears on the broker). **Offline:** the handshake is carried inside the QR codes themselves — no server of any kind. |

Pages being HTTPS is what makes this work: it allows the in-app camera scanner,
WebCrypto, and secure WebSocket connections. The service worker caches the app,
so after one visit it opens with no internet.

**Limits that remain:** offline QR pairing needs both devices on the same network,
and it relies on the WiFi allowing local multicast (mDNS) — some guest or
client-isolated networks block it; use an online code there. Online codes need
internet for the few seconds of pairing. The relay only ever sees encrypted
handshake messages, never files — but a 6-character code is short, so rooms are
meant to be used and discarded.

The self-hosted LAN mode below still works and is useful when you want one fixed
address for everyone on a network.

## How It Works

```
Device A ←──── WebRTC DataChannel (file bytes) ────→ Device B
    │                                                      │
    └────────── Signaling Server (WebSocket) ──────────────┘
                  (only handshake metadata, no files)
```

1. One device runs the server and serves the app to everyone (the **host**)
2. Every device — including the host — opens the host's address
3. Devices appear in each other's peer grid automatically
4. Click a peer → pick a file → they get an Accept/Decline prompt
5. On accept, a direct WebRTC connection is established
6. The file transfers browser-to-browser and auto-downloads on the receiver

The signaling server only relays the WebRTC handshake (a few KB of SDP/ICE metadata). Once the peers connect, ICE selects local `192.168.x.x` host candidates, so **file bytes travel directly across your WiFi** and never leave the network.

## Quick Start (development)

```bash
# Install all dependencies
npm run install:all

# Start both server and client
npm run dev
```

Then open **http://localhost:5173** in your browser.

This is for developing the UI. For actually pairing two devices, use LAN mode below.

## Self-Hosted LAN Mode

This is the mode that needs **no internet at all**. One device runs the server, which serves both the UI and the signaling channel from a single origin:

```bash
npm run install:all
npm run build --prefix client   # build the UI
npm start --prefix server       # serve UI + signaling on :3001
```

That `npm start` command *is* "starting a host". There is no button in the app
that does it — a page in a browser cannot open a listening port, so the host
always starts from a terminal.

On startup the server prints its LAN addresses and a scannable QR code for the
best guess. Open that address on every device on the same WiFi:

```
http://192.168.1.42:3001
```

Everything works with the router completely offline. The app also registers a service worker, so after the first load each device can reopen it without any connection at all.

### 👤 Who is the host?

The host is whichever device **runs the server** — it needs Node.js. That is a
**separate role** from whichever device provides the WiFi.

The common setup is a phone sharing its hotspot while a laptop hosts the app:

| Role | Device | What it does |
|------|--------|--------------|
| Hotspot | Phone | Provides the WiFi network — nothing else |
| Host | Laptop | Runs `npm start --prefix server` |
| Clients | **Both** the phone and the laptop | Open `http://<laptop-ip>:3001` |

The phone is both the hotspot *and* a client. It is never the host: a mobile
browser can't run Node, and nothing you tap in the app can change that.

Open the host's address on **every** device, including the host itself. Using
`http://localhost:3001` on the host works too; all clients of one server share a
single peer room regardless of which address they arrived on.

Find your local IP manually if needed:

```bash
# macOS / Linux
ipconfig getifaddr en0   # or ip addr

# Windows
ipconfig
```

### 📲 Connecting the other device

Once the host is running, the app itself shows a **Connect another device**
panel with the host's address and a QR code (the same pair the server printed in
the terminal). On the receiving device, join the same WiFi and do one of:

- **Scan the QR with the phone's native camera app** (iOS Camera, Android
  Camera / Google Lens), then tap the link it offers. Tapping the QR in the
  panel blows it up fullscreen, which is easier to scan from across a desk.
- **Type or paste the address into the app's "Join a host" box** and press
  "Join this host". That box accepts `192.168.1.42`, `192.168.1.42:3001` or a
  full URL, tolerates a trailing slash or wrapping quotes, and assumes port 3001
  when you leave it off; it shows the address it will actually open before you
  commit, so a typo is visible. Joining is just navigation — it sends
  the browser to the host's address, which is what puts both devices on one
  origin and one signaling server.

> **There is no QR scanner inside WebShare, and there can't be.** Camera access
> requires a secure context (HTTPS), and the host is served over plain `http://`
> on a private IP that can't hold a TLS certificate. Scanning is always the
> phone's own camera app.

If the host has several addresses (home WiFi, a hotspot, a VPN), the panel
features the most likely one — it prefers known hotspot ranges like
`172.20.10.x` (iPhone Personal Hotspot) and `192.168.43.x` (common Android
hotspot) — and lists the rest under "Other addresses". Use whichever matches the
network both devices are actually on.

### 🔄 The address follows the network

The server watches its own network interfaces and **re-prints the address and QR
whenever they change**, announcing "Network changed — the address to open has
moved". The in-app Connect panel re-fetches on the same schedule.

This matters for the hotspot flow, where the natural order is backwards: you
start the server on the laptop *first*, then turn on the phone's hotspot and
join it. The laptop's IP changes at that moment (e.g. to `172.20.10.2`), and
without the re-announce the printed address and QR would silently point at the
old network and the phone could never reach the host. Just scan the newest QR.

## 🩺 Troubleshooting: peers don't show up

The decisive test is this — on the **other** device's browser, open:

```
http://<host-ip>:3001/health
```

- **You see JSON** (`{"ok":true,"peers":N}`) → the network path is fine. The
  devices can reach each other; the problem is in the app. Reload both tabs and
  check both are on the host's address rather than one on Pages or on
  `localhost`.
- **It times out or won't load** → the device cannot reach the host at all, and
  nothing in the app can fix it. Usual causes:
  - **Wrong IP.** The host often has several interfaces (WiFi, a VPN, an
    internet-sharing bridge) and only one of them is on the shared network. Try
    the other addresses the server printed.
  - **AP / client isolation** on the router or hotspot, which blocks devices on
    the same WiFi from talking to each other. Look for "AP isolation", "client
    isolation" or "guest network" and turn it off, or use a different network.
  - **The phone is on cellular**, not the WiFi. Confirm it's actually joined to
    the hotspot/network and not quietly falling back to mobile data.
  - A firewall on the host blocking inbound connections on port 3001.

If the app shows a **Tab mode** banner, no signaling server was reachable within
3 seconds and it fell back to `BroadcastChannel` — you are not on a host's
address. Go back to the host's `http://<host-ip>:3001`.

## Transports, and which devices each one reaches

The app picks a signaling transport automatically; the banner names the active one.

| Mode | When | Reaches |
|---|---|---|
| **Room** | You tapped Send / joined a code | Any device with the code, anywhere with internet |
| **Paired offline** | You completed the offline QR exchange | The one paired device, same network, no internet |
| **Server** | The page is served by `npm start --prefix server` | Every device on that LAN |
| **Tab** | None of the above (e.g. Pages before pairing) | Other tabs of this same browser only |

Mixing origins never pairs: a tab on `http://localhost:3001` and a tab on the
Pages URL are different sites. Use Send / Receive on both instead.

To use your own relay rather than the public brokers, deploy `server/` somewhere
with HTTPS and set the repository variable `VITE_SIGNALING_URL` to its `wss://`
URL — the Pages workflow picks it up automatically.

## HTTP Endpoints

| Endpoint | Returns |
|----------|---------|
| `GET /health` | `{ "ok": true, "peers": <count> }` — the decisive reachability test from another device |
| `GET /api/host-info` | `{ primary, urls, qrSvg }` — the address to open, every LAN address, and an SVG QR. Powers the in-app Connect panel; absent on the static Pages build, which is how the client knows it isn't in LAN mode |

## Configuration

| Variable | Default | Effect |
|----------|---------|--------|
| `PORT` | `3001` | Port the server listens on |
| `GROUP_BY_SUBNET` | off | Group clients into rooms by their `/24` subnet |

By default **all clients of one server share a single room**. Any device that
can reach a private LAN address is already on that network, so there is nothing
to separate. Subnet grouping used to be the default and broke the common case:
the host opening `http://localhost:3001` landed in a "localhost" room while the
phone landed in e.g. `172.20.10`, and the two never saw each other. It also
can't describe a phone hotspot, which hands out a `/28`, not a `/24`.

Set `GROUP_BY_SUBNET=1` **only** when hosting this signaling server publicly,
where grouping clients by their public `/24` keeps unrelated WiFi networks
apart.

## Project Structure

```
web-share/
├── server/          # Signaling server (Express + Socket.io), also serves the built client
│   └── index.js
├── client/          # React frontend (Vite)
│   ├── public/
│   │   ├── sw.js                   # Service worker (offline support)
│   │   ├── icon.svg
│   │   └── manifest.webmanifest    # PWA manifest
│   ├── src/
│   │   ├── hooks/
│   │   │   ├── useSocket.js    # Signaling transport (server, else tab mode) & peer list
│   │   │   └── useWebRTC.js    # RTCPeerConnection + file chunking
│   │   ├── lib/
│   │   │   └── localSignaling.js   # BroadcastChannel fallback ("tab mode")
│   │   ├── components/
│   │   │   ├── PeerCard.jsx
│   │   │   ├── PeerGrid.jsx
│   │   │   ├── ConnectPanel.jsx    # Host address + QR for the other device
│   │   │   ├── JoinHost.jsx        # Paste a host address to join it
│   │   │   ├── TransferDrawer.jsx
│   │   │   ├── IncomingRequest.jsx
│   │   │   └── shared.jsx
│   │   ├── styles/
│   │   │   ├── index.css
│   │   │   └── join-host.css
│   │   ├── App.jsx
│   │   └── main.jsx
│   └── index.html
└── package.json     # Root with concurrently
```

## Ports

| Service | Port |
|---------|------|
| Signaling Server (+ built client) | `3001` |
| Vite Dev Server | `5173` |

Both are accessible from other devices on your LAN.

## Compatibility

Works across iOS Safari, Android Chrome, and desktop Chrome / Firefox / Safari / Edge:

- Responsive mobile-first layout with a light and dark theme
- Safe-area insets for notched iPhones, `100dvh` to avoid the iOS URL-bar jump
- 44px minimum tap targets and `:active` states for touch (no hover-only affordances)
- Installable as a PWA with offline support

## Tech Stack

- **Frontend**: React 18 + Vite
- **Signaling**: Socket.io (Express), with a `BroadcastChannel` fallback for same-browser tabs
- **File Transfer**: WebRTC `RTCDataChannel` (P2P, 64KB chunks)
- **Peer Discovery**: Socket.io rooms — one shared LAN room by default, optional `/24` subnet grouping

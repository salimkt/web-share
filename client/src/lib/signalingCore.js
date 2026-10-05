/**
 * Transport-independent peer signaling.
 *
 * Every way WebShare can pair devices — tabs of one browser (BroadcastChannel),
 * devices joined by a room code (a public relay), devices paired offline by QR
 * (an RTCDataChannel) — reduces to the same problem: pass small JSON messages
 * between peers. This class holds everything that sits above that: presence
 * (hello / welcome / heartbeat / bye with timeout pruning) and targeted
 * delivery of the WebRTC handshake.
 *
 * A transport only has to provide `send(message)` and call `receive(message)`
 * for every message that arrives. Transports may echo our own messages back
 * (a pub/sub relay does) — those are ignored here.
 *
 * It mirrors what server/index.js does with each client event, so the rest of
 * the app can't tell which transport is underneath.
 */

const HEARTBEAT_MS = 2000;
const PEER_TIMEOUT_MS = 7000;

// Kept in sync with the server so names and colors feel the same either way.
const ADJECTIVES = [
  'Swift', 'Silent', 'Cosmic', 'Neon', 'Lunar', 'Solar', 'Arctic',
  'Crystal', 'Ember', 'Frozen', 'Golden', 'Hollow', 'Ivory', 'Jade',
  'Kinetic', 'Lush', 'Misty', 'Noble', 'Ocean', 'Prism',
];

const NOUNS = [
  'Falcon', 'Phoenix', 'Comet', 'Nebula', 'Glacier', 'Spark', 'Tide',
  'Prism', 'Cipher', 'Drifter', 'Echo', 'Flare', 'Ghost', 'Hawk',
  'Iris', 'Javelin', 'Kite', 'Lance', 'Mist', 'Nova',
];

const AVATAR_COLORS = [
  '#6366f1', '#8b5cf6', '#ec4899', '#f43f5e', '#f97316',
  '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6',
];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function detectDeviceType() {
  const ua = navigator.userAgent.toLowerCase();
  // iPadOS reports a desktop UA, so fall back to touch points.
  if (/ipad/.test(ua) || (/macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  if (/tablet/.test(ua)) return 'tablet';
  if (/mobile|android|iphone|ipod|blackberry|iemobile|opera mini/.test(ua)) return 'mobile';
  return 'desktop';
}

export function makeId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `peer-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

export function makeSelf() {
  return {
    id: makeId(),
    name: `${pick(ADJECTIVES)} ${pick(NOUNS)}`,
    color: pick(AVATAR_COLORS),
    deviceType: detectDeviceType(),
  };
}

/**
 * Structured clone (BroadcastChannel) refuses platform objects such as
 * RTCIceCandidate, and JSON transports would lose their fields. toJSON() gives
 * the plain data every transport can carry.
 */
export function toPlain(value) {
  if (value && typeof value.toJSON === 'function') return value.toJSON();
  return value;
}

export class PeerSignaling {
  /**
   * @param {object} options
   * @param {(message: object) => void} [options.send] transport send; may be
   *   set later by a subclass via `this.send = ...`
   * @param {(self: object) => void} [options.onSelf]
   * @param {(peers: object[]) => void} [options.onPeers]
   * @param {(event: string, payload: object) => void} [options.onSignal]
   */
  constructor({ send, onSelf, onPeers, onSignal } = {}) {
    this.send = send || null;
    this.onSelf = onSelf;
    this.onPeers = onPeers;
    this.onSignal = onSignal;

    this.self = makeSelf();
    this.peers = new Map(); // id → { id, name, color, deviceType, lastSeen }
    this.running = false;
    this.beatTimer = null;
    this.sweepTimer = null;
    this.announceLeave = () => this.post({ t: 'bye', id: this.self.id });
  }

  /** Begin announcing ourselves. Subclasses connect their transport first. */
  start() {
    if (this.running) return true;
    this.running = true;

    this.onSelf?.({ ...this.self });
    this.post({ t: 'hello', peer: this.self });

    this.beatTimer = setInterval(() => this.post({ t: 'beat', peer: this.self }), HEARTBEAT_MS);
    this.sweepTimer = setInterval(() => this.prune(), HEARTBEAT_MS);

    // pagehide is the reliable one on iOS Safari; beforeunload covers the rest.
    window.addEventListener('pagehide', this.announceLeave);
    window.addEventListener('beforeunload', this.announceLeave);
    return true;
  }

  stop() {
    if (!this.running) return;
    this.announceLeave();
    this.running = false;
    clearInterval(this.beatTimer);
    clearInterval(this.sweepTimer);
    window.removeEventListener('pagehide', this.announceLeave);
    window.removeEventListener('beforeunload', this.announceLeave);
    this.peers.clear();
    this.publish();
  }

  post(message) {
    if (!this.send) return;
    try {
      this.send(message);
    } catch (err) {
      // Never swallow this silently: it breaks signaling in a way that looks
      // like a hang (that is exactly how ICE candidates once went missing).
      console.error('PeerSignaling: could not send', message?.t, message?.event ?? '', err);
    }
  }

  /** Record a peer we heard from; publish only when the roster actually changes. */
  touch(peer) {
    if (!peer?.id || peer.id === this.self.id) return;
    const isNew = !this.peers.has(peer.id);
    this.peers.set(peer.id, {
      id: peer.id,
      name: peer.name,
      color: peer.color,
      deviceType: peer.deviceType,
      lastSeen: Date.now(),
    });
    if (isNew) this.publish();
  }

  publish() {
    const list = [...this.peers.values()].map(({ id, name, color, deviceType }) => ({
      id,
      name,
      color,
      deviceType,
    }));
    this.onPeers?.(list);
  }

  prune() {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  /** Feed every message the transport delivers through here. */
  receive(message) {
    if (!this.running || !message || typeof message !== 'object') return;

    switch (message.t) {
      case 'hello':
        if (message.peer?.id === this.self.id) return; // our own, echoed back
        this.touch(message.peer);
        // Answer directly so the newcomer learns about us immediately.
        this.post({ t: 'welcome', peer: this.self, to: message.peer?.id });
        break;
      case 'welcome':
        if (message.to === this.self.id) this.touch(message.peer);
        break;
      case 'beat':
        this.touch(message.peer);
        break;
      case 'bye':
        if (message.id !== this.self.id && this.peers.delete(message.id)) this.publish();
        break;
      case 'sig':
        if (message.to === this.self.id) this.onSignal?.(message.event, message.payload);
        break;
      default:
        break;
    }
  }

  /**
   * Same contract as socket.emit on the server build: takes the client-side
   * event and delivers the server's corresponding event to the target peer.
   */
  emit(event, data = {}) {
    const to = data.targetId;

    switch (event) {
      case 'send-request':
        this.signal(to, 'incoming-request', {
          fromId: this.self.id,
          fromName: this.self.name,
          fromColor: this.self.color,
          filename: data.filename,
          size: data.size,
          type: data.type,
          transferId: data.transferId,
        });
        break;
      case 'request-response':
        this.signal(to, 'request-response', {
          fromId: this.self.id,
          accepted: data.accepted,
          filename: data.filename,
        });
        break;
      case 'webrtc-offer':
        this.signal(to, 'webrtc-offer', { fromId: this.self.id, offer: toPlain(data.offer) });
        break;
      case 'webrtc-answer':
        this.signal(to, 'webrtc-answer', { fromId: this.self.id, answer: toPlain(data.answer) });
        break;
      case 'webrtc-ice':
        this.signal(to, 'webrtc-ice', { fromId: this.self.id, candidate: toPlain(data.candidate) });
        break;
      default:
        break;
    }
  }

  signal(to, event, payload) {
    if (!to) return;
    this.post({ t: 'sig', to, from: this.self.id, event, payload });
  }
}

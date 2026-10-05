/**
 * Server-less signaling between tabs of one browser, over BroadcastChannel.
 *
 * The fallback when no signaling server answers — e.g. on GitHub Pages before
 * any devices have been paired. Tabs of the same browser on the same origin
 * find each other and exchange the WebRTC handshake directly.
 *
 * Scope: same browser, same origin. Pairing separate devices uses a room code
 * (relaySignaling) or an offline QR exchange (offlinePairing) instead.
 */
import { PeerSignaling } from './signalingCore';

const CHANNEL_NAME = 'webshare-signaling';

export function isLocalSignalingSupported() {
  return typeof BroadcastChannel !== 'undefined';
}

export class LocalSignaling extends PeerSignaling {
  constructor(callbacks = {}) {
    super(callbacks);
    this.channel = null;
    this.send = (message) => this.channel?.postMessage(message);
  }

  start() {
    if (!isLocalSignalingSupported() || this.channel) return false;
    this.channel = new BroadcastChannel(CHANNEL_NAME);
    this.channel.onmessage = (event) => this.receive(event.data);
    return super.start();
  }

  stop() {
    if (!this.channel) return;
    super.stop();
    this.channel.close();
    this.channel = null;
  }
}

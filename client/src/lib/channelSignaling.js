/**
 * Signaling over the control RTCDataChannel made by offline QR pairing.
 *
 * After two devices pair by QR (offlinePairing.js) they share a direct data
 * channel and nothing else — no server, maybe no internet. Every later
 * handshake (one per file transfer, each on its own RTCPeerConnection) travels
 * over this channel as JSON, through the same PeerSignaling presence and
 * routing as every other transport.
 *
 * The channel is point-to-point, so there is exactly one possible peer and no
 * echo of our own messages. The RTCPeerConnection behind it belongs to whoever
 * created the pairing; this class never closes it.
 */
import { PeerSignaling } from './signalingCore';

export class ChannelSignaling extends PeerSignaling {
  constructor({ channel, onSelf, onPeers, onSignal, onClose } = {}) {
    super({ onSelf, onPeers, onSignal });
    this.channel = channel;
    this.onClose = onClose;
    this.handleMessage = (event) => {
      if (typeof event.data !== 'string') return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return; // Not ours; ignore rather than break the session.
      }
      this.receive(message);
    };
    this.handleClose = () => {
      const wasRunning = this.running;
      this.detach();
      // super.stop() clears timers and publishes an empty roster; its 'bye'
      // is skipped by the readyState guard since the channel is gone.
      super.stop();
      if (wasRunning) this.onClose?.();
    };
  }

  start() {
    const { channel } = this;
    if (!channel || channel.readyState !== 'open') return false;
    if (this.running) return true;

    // Sending on a closing channel throws; drop instead, the session is over.
    this.send = (message) => {
      if (channel.readyState === 'open') channel.send(JSON.stringify(message));
    };
    channel.addEventListener('message', this.handleMessage);
    channel.addEventListener('close', this.handleClose);
    return super.start();
  }

  stop() {
    // Say 'bye' while the channel is still attached, so the other side drops
    // us at once instead of waiting for the heartbeat timeout.
    super.stop();
    this.detach();
  }

  detach() {
    this.channel?.removeEventListener('message', this.handleMessage);
    this.channel?.removeEventListener('close', this.handleClose);
  }
}

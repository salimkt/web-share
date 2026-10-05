/**
 * Pair devices anywhere on the internet by a shared 6-character room code.
 *
 * GitHub Pages serves only static files, so the ~1KB WebRTC handshake is
 * relayed through free public MQTT brokers (over secure WebSockets). Once the
 * handshake is done the file bytes flow directly between the devices; the
 * broker never sees them.
 *
 * Those brokers are public — anyone can subscribe to any topic, including the
 * `webshare/v1/#` wildcard — so:
 *  - the topic is derived from the code through a slow KDF, so watching the
 *    broker reveals neither the code nor which rooms belong together, and
 *  - every message is AES-GCM encrypted with a key derived from the code, so
 *    only devices that know the code can read or forge the handshake.
 *
 * Every device joins ALL brokers at once, not just the first that answers.
 * Free brokers are flaky (in testing hivemq timed out about one connect in
 * four and test.mosquitto.org was sometimes unreachable), and two devices
 * that ended up on different brokers would simply never see each other.
 * Publishing to every live broker means a shared one is enough; a message id
 * inside the ciphertext drops the duplicates.
 */
import { PeerSignaling } from './signalingCore';
import { connectMqtt } from './mqttClient';

export const RELAY_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

const CONNECT_TIMEOUT_MS = 6000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const SEEN_LIMIT = 1000;
const TOPIC_PREFIX = 'webshare/v1/';
const KDF_SALT = 'webshare-relay-v1';
const KDF_ITERATIONS = 100000;
const IV_BYTES = 12;
const BATCH_WINDOW_MS = 20;

// No 0/O, 1/I/L: codes get read aloud and typed from another screen.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function generateRoomCode() {
  // Rejection sampling: 256 is not a multiple of 31, and a plain modulo would
  // make the first few letters measurably more likely.
  const limit = 256 - (256 % ALPHABET.length);
  let code = '';
  const bytes = new Uint8Array(16);
  while (code.length < CODE_LENGTH) {
    globalThis.crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b < limit && code.length < CODE_LENGTH) code += ALPHABET[b % ALPHABET.length];
    }
  }
  return code;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== CODE_LENGTH) return null;
  for (const ch of code) if (!ALPHABET.includes(ch)) return null;
  return code;
}

export function formatRoomCode(code) {
  const normalized = normalizeRoomCode(code) ?? String(code ?? '');
  if (normalized.length !== CODE_LENGTH) return normalized;
  return `${normalized.slice(0, 3)}-${normalized.slice(3)}`;
}

const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Derive the AES key and the topic from the code in one PBKDF2 run.
 *
 * The topic deliberately comes from the slow KDF rather than a plain hash: a
 * 6-character code has only ~30 bits of entropy, so SHA-256(code) on a public
 * topic could be reversed by brute force in seconds, handing an eavesdropper
 * the code — and with it the encryption key. Splitting one PBKDF2 output
 * makes the topic exactly as costly to attack as the key.
 */
async function deriveRoomSecrets(code) {
  const { subtle } = globalThis.crypto;
  const base = await subtle.importKey('raw', encoder.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(KDF_SALT), iterations: KDF_ITERATIONS },
      base,
      384
    )
  );
  const key = await subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const topicDigest = new Uint8Array(
    await subtle.digest('SHA-256', concatBytes(encoder.encode('webshare-topic:'), bits.slice(32)))
  );
  return { key, topic: TOPIC_PREFIX + toHex(topicDigest).slice(0, 32) };
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function encrypt(key, message) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(message));
  const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  return concatBytes(iv, ciphertext);
}

/** Returns the message, or null for anything we cannot authenticate. */
async function decrypt(key, bytes) {
  if (!bytes || bytes.length <= IV_BYTES + 16) return null; // IV + GCM tag at minimum
  try {
    const plaintext = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES) },
      key,
      bytes.subarray(IV_BYTES)
    );
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    // Wrong key (another room hashing to our topic) or junk from another app
    // on a public broker — expected, not an error.
    return null;
  }
}

const randomId = () => toHex(globalThis.crypto.getRandomValues(new Uint8Array(8)));

export class RelaySignaling extends PeerSignaling {
  /**
   * @param {object} options
   * @param {string} options.room room code, in any case/format the user typed
   * @param {string[]} [options.brokers] override the broker list (tests)
   * @param {(status: 'connecting'|'connected'|'reconnecting'|'failed', detail?: string) => void} [options.onStatus]
   *   detail lists the broker(s) currently connected, or why it failed
   */
  constructor({ room, brokers = RELAY_BROKERS, onSelf, onPeers, onSignal, onStatus } = {}) {
    super({ onSelf, onPeers, onSignal });
    this.room = normalizeRoomCode(room);
    this.brokers = brokers;
    this.onStatus = onStatus;

    this.key = null;
    this.topic = null;
    this.stopped = false;
    this.retrying = false; // only once start() has succeeded
    this.links = new Map(); // url → { conn, attempt, timer }
    this.lastStatus = null;
    this.warnedOffline = false;
    this.seen = new Set(); // message ids, to drop copies arriving via other brokers

    // Encryption is async, so chain publishes: the WebRTC handshake is
    // order-sensitive (offer before its ICE candidates), and stop() must be
    // able to wait for the bye to actually leave.
    this.outbox = Promise.resolve();
    // Same for receiving, so messages are handled in the order they arrived.
    this.inbox = Promise.resolve();

    // Public brokers rate-limit each client: a burst of ~20 trickled ICE
    // candidates published one by one lost several on broker.emqx.io in
    // testing. Messages sent within a short window share one publish instead.
    this.pending = [];
    this.flushTimer = null;
    this.send = (message) => {
      this.pending.push(message);
      if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), BATCH_WINDOW_MS);
    };
  }

  liveConnections() {
    return [...this.links.values()].map((link) => link.conn).filter((conn) => conn?.connected);
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const batch = this.pending.splice(0);
    if (batch.length) this.outbox = this.outbox.then(() => this.transmit(batch));
  }

  async transmit(batch) {
    const conns = this.liveConnections();
    if (!conns.length) {
      // Heartbeats fire every 2s while reconnecting; one log per outage is
      // enough to explain the gap without flooding the console.
      if (!this.warnedOffline && !this.stopped) {
        this.warnedOffline = true;
        console.error('RelaySignaling: no relay connected, dropping messages until one reconnects');
      }
      return;
    }
    let bytes;
    try {
      // The id is inside the ciphertext, so outsiders cannot use it to
      // suppress our messages; a lone message goes unwrapped.
      bytes = await encrypt(this.key, { i: randomId(), m: batch.length === 1 ? batch[0] : batch });
    } catch (err) {
      console.error('RelaySignaling: could not encrypt', batch.map((m) => m?.event ?? m?.t).join(','), err);
      return;
    }
    for (const conn of conns) {
      try {
        conn.publish(this.topic, bytes);
      } catch (err) {
        console.error(`RelaySignaling: could not publish to ${conn.url}`, err);
      }
    }
  }

  handleMessage(bytes) {
    this.inbox = this.inbox.then(async () => {
      const envelope = await decrypt(this.key, bytes);
      if (!envelope || typeof envelope.i !== 'string' || this.seen.has(envelope.i)) return;
      this.seen.add(envelope.i);
      if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);

      for (const message of Array.isArray(envelope.m) ? envelope.m : [envelope.m]) {
        try {
          this.receive(message);
        } catch (err) {
          console.error('RelaySignaling: failed to handle message', message?.t, err);
        }
      }
    });
  }

  reportStatus() {
    if (this.stopped) return;
    const live = this.liveConnections().map((conn) => conn.url);
    const status = live.length ? 'connected' : 'reconnecting';
    const detail = live.join(', ');
    const key = `${status}|${detail}`;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    if (live.length) this.warnedOffline = false;
    this.onStatus?.(status, detail || undefined);
  }

  /** One attempt at one broker. Resolves true once subscribed. */
  async connectBroker(url) {
    const link = this.links.get(url);
    let conn = null;
    try {
      conn = await connectMqtt(url, { timeoutMs: CONNECT_TIMEOUT_MS });
      conn.onMessage((topic, payload) => {
        if (topic === this.topic) this.handleMessage(payload);
      });
      await conn.subscribe(this.topic);
    } catch (err) {
      console.error(`RelaySignaling: broker ${url} unavailable:`, err?.message || err);
      conn?.close();
      if (this.retrying) this.scheduleRetry(url);
      return false;
    }
    if (this.stopped || this.links.get(url) !== link) {
      conn.close();
      return false;
    }

    link.conn = conn;
    link.attempt = 0;
    conn.onClose((reason) => {
      if (link.conn !== conn || this.stopped) return;
      link.conn = null;
      console.error(`RelaySignaling: lost ${url} (${reason}); reconnecting`);
      this.reportStatus();
      this.scheduleRetry(url);
    });
    this.reportStatus();
    // Peers reachable only through this broker (or who pruned us during an
    // outage) learn about us right away, without resetting any state.
    if (this.running) this.post({ t: 'hello', peer: this.self });
    return true;
  }

  scheduleRetry(url) {
    const link = this.links.get(url);
    if (this.stopped || !link || link.timer || link.conn) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** link.attempt, RECONNECT_MAX_MS);
    link.attempt++;
    link.timer = setTimeout(() => {
      link.timer = null;
      this.connectBroker(url);
    }, delay);
  }

  async start() {
    if (this.running) return true;
    if (!this.room) {
      this.onStatus?.('failed', 'invalid room code');
      return false;
    }
    if (!globalThis.crypto?.subtle) {
      // crypto.subtle only exists in secure contexts (HTTPS / localhost).
      this.onStatus?.('failed', 'encryption unavailable (page must be served over HTTPS)');
      return false;
    }
    this.stopped = false;
    this.lastStatus = null;
    this.onStatus?.('connecting');

    if (!this.key) ({ key: this.key, topic: this.topic } = await deriveRoomSecrets(this.room));
    if (this.stopped) return false;

    this.links = new Map(this.brokers.map((url) => [url, { conn: null, attempt: 0, timer: null }]));
    const attempts = this.brokers.map((url) => this.connectBroker(url));

    // Go as soon as ONE broker works; slower ones join in the background.
    const ok = await new Promise((resolve) => {
      let failures = 0;
      for (const attempt of attempts) {
        attempt.then((connected) => {
          if (connected) resolve(true);
          else if (++failures === attempts.length) resolve(false);
        });
      }
    });

    if (this.stopped) return false;
    if (!ok) {
      this.onStatus?.('failed', 'no relay broker reachable');
      return false;
    }

    this.retrying = true;
    // Brokers whose first attempt already failed get retried; ones still
    // connecting retry themselves if they fail (retrying is now set).
    attempts.forEach((attempt, i) =>
      attempt.then((connected) => {
        if (!connected) this.scheduleRetry(this.brokers[i]);
      })
    );
    return super.start();
  }

  stop() {
    this.stopped = true;
    this.retrying = false;
    const links = [...this.links.values()];
    for (const link of links) clearTimeout(link.timer);
    // super.stop() queues the bye. Closing right away would kill the sockets
    // while that async encrypt is still running, so the close is queued after
    // it instead; flush() skips the batch window so the bye goes now.
    super.stop();
    this.flush();
    this.outbox = this.outbox.then(() => {
      for (const link of links) {
        link.conn?.close();
        link.conn = null;
      }
    });
  }
}

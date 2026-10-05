/**
 * Offline pairing: carry the WebRTC handshake inside QR codes.
 *
 * With no server and no internet, the only way two devices can exchange an
 * SDP offer/answer is through the people holding them. Device A shows its
 * offer as a QR, device B scans it and shows its answer as a QR, A scans that.
 * The resulting RTCDataChannel (the "control channel") then carries every
 * further signaling message (see channelSignaling.js), so file transfers keep
 * using the normal trickle-ICE handshake over it.
 *
 * Because nothing can be trickled through a QR, both sides wait for ICE
 * gathering to finish and put the complete description (candidates included)
 * into the code.
 *
 * Code format:  WS1O.<payload>  offer,  deflate-raw compressed
 *               WS1A.<payload>  answer, deflate-raw compressed
 *               WS1o.<payload>  offer,  uncompressed (no CompressionStream)
 *               WS1a.<payload>  answer, uncompressed
 * payload = base64url(bytes), no padding — URL-safe, so a code can sit in a
 * link's hash and be opened by a phone's native camera app.
 */

const PC = typeof window !== 'undefined'
  ? window.RTCPeerConnection || window.webkitRTCPeerConnection
  : undefined;

// LAN-only by design: no STUN, so gathering finishes almost instantly and
// works with zero internet. Host candidates are all we need on one WiFi.
// Browsers may expose host candidates as mDNS ".local" names instead of IPs
// (privacy); those resolve over multicast DNS on the LAN, so they still work.
const ICE_CONFIG = { iceServers: [] };

const CONTROL_CHANNEL = 'webshare-control';

// Gathering host candidates takes milliseconds; the cap only matters when a
// browser never reports 'complete' (some do so late with no extra candidates).
const GATHER_TIMEOUT_MS = 3000;

// Once both descriptions are applied, a LAN connection opens in well under a
// second. Give up after this, so the UI can report it instead of hanging.
const CONNECT_TIMEOUT_MS = 30000;

// The answerer's clock starts before A has even scanned B's QR, so it must
// also cover that human step.
const ANSWER_CONNECT_TIMEOUT_MS = 120000;

const PREFIX = {
  offer: { packed: 'WS1O.', plain: 'WS1o.' },
  answer: { packed: 'WS1A.', plain: 'WS1a.' },
};

export function isOfflinePairingSupported() {
  return typeof PC === 'function';
}

// ─── Encoding ──────────────────────────────────────────────────────────────

function canCompress() {
  try {
    // Older browsers have CompressionStream but not the 'deflate-raw' format
    // (Chrome < 103, Safari < 16.4); constructing it throws there.
    new CompressionStream('deflate-raw');
    return true;
  } catch {
    return false;
  }
}

async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function toBase64Url(bytes) {
  let binary = '';
  // Chunked so String.fromCharCode never gets too many arguments.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('Pairing code contains invalid characters.');
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Shrink an SDP without changing what it negotiates. Only candidate lines are
 * touched — they are random-looking and compress worst, and dropping or
 * trimming candidates is always valid SDP:
 *  - TCP candidates are removed. With no TURN, ICE-TCP is only a fallback for
 *    networks that block UDP between peers, which a home/office LAN does not.
 *  - Trailing extension attributes (generation, ufrag, network-id,
 *    network-cost) are dropped. They are optional per RFC 8839; the ufrag is
 *    already in the a=ice-ufrag line.
 */
export function minifySdp(sdp) {
  return sdp
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .filter((line) => !(line.startsWith('a=candidate:') && / tcp /i.test(line)))
    .map((line) => {
      if (!line.startsWith('a=candidate:')) return line;
      // foundation component transport priority address port "typ" type [raddr/rport]
      const parts = line.split(' ');
      const typ = parts.indexOf('typ');
      if (typ < 0) return line;
      let end = typ + 2;
      while (parts[end] === 'raddr' || parts[end] === 'rport') end += 2;
      return parts.slice(0, end).join(' ');
    })
    .join('\r\n') + '\r\n';
}

/** Encode an SDP as a pairing code. `type` is 'offer' or 'answer'. */
export async function encodeDescription(type, sdp, { minify = true } = {}) {
  const text = minify ? minifySdp(sdp) : sdp;
  const bytes = new TextEncoder().encode(text);
  if (canCompress()) {
    const packed = await pipeBytes(bytes, new CompressionStream('deflate-raw'));
    return PREFIX[type].packed + toBase64Url(packed);
  }
  return PREFIX[type].plain + toBase64Url(bytes);
}

/** Decode a pairing code into { type, sdp }. Throws a readable Error. */
export async function decodeDescription(code) {
  const trimmed = String(code || '').trim();
  const head = trimmed.slice(0, 5);
  const entry = Object.entries(PREFIX).find(
    ([, p]) => p.packed === head || p.plain === head
  );
  if (!entry) throw new Error('This is not a WebShare pairing code.');
  const [type, prefix] = entry;

  const bytes = fromBase64Url(trimmed.slice(5));
  let sdpBytes = bytes;
  if (head === prefix.packed) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot read compressed pairing codes. Update it and try again.');
    }
    try {
      sdpBytes = await pipeBytes(bytes, new DecompressionStream('deflate-raw'));
    } catch {
      throw new Error('This pairing code is damaged or incomplete.');
    }
  }
  const sdp = new TextDecoder().decode(sdpBytes);
  if (!sdp.startsWith('v=0')) throw new Error('This pairing code is damaged or incomplete.');
  return { type, sdp };
}

// ─── Links ─────────────────────────────────────────────────────────────────

export function buildPairUrl(code, base) {
  const root = base ?? `${window.location.origin}${window.location.pathname}`;
  return `${root}#pair=${code}`;
}

function kindOf(code) {
  const head = code.slice(0, 5);
  if (head === PREFIX.offer.packed || head === PREFIX.offer.plain) return 'offer';
  if (head === PREFIX.answer.packed || head === PREFIX.answer.plain) return 'answer';
  return null;
}

/**
 * Make sense of whatever the user scanned or pasted: a raw code, a pairing
 * link (#pair=...), or a room link (#room=...). Returns null for anything else.
 */
export function parsePairInput(text) {
  if (typeof text !== 'string') return null;
  // Scanners and chat apps like to add whitespace or wrap things in quotes.
  const input = text.trim().replace(/^["'`<]+|["'`>]+$/g, '').trim();
  if (!input) return null;

  const asCode = (value) => {
    const kind = kindOf(value);
    return kind && /^[A-Za-z0-9_-]+$/.test(value.slice(5)) ? { kind, value } : null;
  };

  const direct = asCode(input);
  if (direct) return direct;

  const hashAt = input.indexOf('#');
  if (hashAt < 0) return null;
  const params = new URLSearchParams(input.slice(hashAt + 1));

  // base64url has no '+' or '%', so URLSearchParams' decoding can't alter it.
  const pair = params.get('pair');
  if (pair) return asCode(pair.trim());

  const room = params.get('room');
  if (room) return { kind: 'room', value: room.trim() };

  return null;
}

// ─── Handshake ─────────────────────────────────────────────────────────────

function waitForIceGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    // A null candidate also marks the end of gathering (older Safari reports
    // that but not the state change).
    const onCandidate = (event) => {
      if (!event.candidate) done();
    };
    // Whatever was gathered by then is in localDescription; host candidates
    // arrive first, so the cap costs nothing on a LAN.
    const timer = setTimeout(done, GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

/**
 * The promise behind `channel`: settles once, and can be armed with a timeout
 * later (the offerer only starts the clock when the answer arrives).
 */
function deferredChannel() {
  let resolve;
  let reject;
  let settled = false;
  let timer = null;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The UI may never await `channel` (e.g. the user cancels); don't let that
  // surface as an unhandled rejection.
  promise.catch(() => {});

  return {
    promise,
    get settled() {
      return settled;
    },
    resolve(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    },
    reject(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    },
    arm(ms) {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(
        () => this.reject(new Error('Could not connect to the other device. Make sure both are on the same WiFi.')),
        ms
      );
    },
  };
}

/** Reject the pending channel when the connection itself gives up. */
function watchConnection(pc, deferred) {
  const check = () => {
    if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
      deferred.reject(new Error('The connection failed. Make sure both devices are on the same WiFi.'));
    }
  };
  pc.addEventListener('connectionstatechange', check);
  pc.addEventListener('iceconnectionstatechange', check);
}

/** Resolve when `channel` opens; reject if it closes or errors first. */
function watchChannel(channel, deferred) {
  if (channel.readyState === 'open') {
    deferred.resolve(channel);
    return;
  }
  channel.addEventListener('open', () => deferred.resolve(channel));
  channel.addEventListener('close', () =>
    deferred.reject(new Error('The connection closed before it opened.'))
  );
  channel.addEventListener('error', (event) =>
    deferred.reject(event?.error || new Error('The connection failed to open.'))
  );
}

function makeClose(pc, deferred, getChannel) {
  return () => {
    deferred.reject(new Error('Pairing was cancelled.'));
    try {
      getChannel()?.close();
    } catch {
      /* already closed */
    }
    try {
      pc.close();
    } catch {
      /* already closed */
    }
  };
}

/** Device A: create the offer to show as a QR. */
export async function createOfferSession() {
  if (!isOfflinePairingSupported()) throw new Error('This browser does not support WebRTC.');

  const pc = new PC(ICE_CONFIG);
  const deferred = deferredChannel();
  // Created before the offer so the offer contains an m=application section;
  // in-band negotiation means B receives it through ondatachannel.
  const channel = pc.createDataChannel(CONTROL_CHANNEL, { ordered: true });
  watchChannel(channel, deferred);
  watchConnection(pc, deferred);
  const close = makeClose(pc, deferred, () => channel);

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIceGathering(pc);
    const code = await encodeDescription('offer', pc.localDescription.sdp);

    let answered = false;
    const acceptAnswer = async (answerCode) => {
      const kind = kindOf(String(answerCode || '').trim());
      if (kind === 'offer') {
        throw new Error('That is an offer code. Scan the code shown on the other device after it scanned yours.');
      }
      if (kind !== 'answer') throw new Error('That is not a WebShare answer code.');
      if (answered) throw new Error('An answer was already applied to this pairing.');

      const { sdp } = await decodeDescription(answerCode);
      await pc.setRemoteDescription({ type: 'answer', sdp });
      answered = true;
      deferred.arm(CONNECT_TIMEOUT_MS);
    };

    return { code, acceptAnswer, channel: deferred.promise, close };
  } catch (err) {
    close();
    throw err;
  }
}

/** Device B: answer a scanned offer and produce the code to show back. */
export async function answerOffer(offerCode) {
  if (!isOfflinePairingSupported()) throw new Error('This browser does not support WebRTC.');

  const kind = kindOf(String(offerCode || '').trim());
  if (kind === 'answer') {
    throw new Error('That is an answer code. Scan the code on the device that started pairing.');
  }
  if (kind !== 'offer') throw new Error('That is not a WebShare pairing code.');
  const { sdp } = await decodeDescription(offerCode);

  const pc = new PC(ICE_CONFIG);
  const deferred = deferredChannel();
  let channel = null;
  pc.addEventListener('datachannel', (event) => {
    if (event.channel.label !== CONTROL_CHANNEL || channel) return;
    channel = event.channel;
    watchChannel(channel, deferred);
  });
  watchConnection(pc, deferred);
  const close = makeClose(pc, deferred, () => channel);

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await waitForIceGathering(pc);
    const code = await encodeDescription('answer', pc.localDescription.sdp);
    deferred.arm(ANSWER_CONNECT_TIMEOUT_MS);
    return { code, channel: deferred.promise, close };
  } catch (err) {
    close();
    throw err;
  }
}

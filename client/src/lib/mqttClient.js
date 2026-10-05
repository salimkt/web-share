/**
 * A minimal MQTT 3.1.1 client over WebSocket, with no dependencies.
 *
 * Room-code pairing relays its handshake through free public MQTT brokers,
 * because a static GitHub Pages build has no server of its own and those
 * brokers accept browser connections over secure WebSockets. We only need
 * QoS 0 publish/subscribe, so this implements exactly that — CONNECT,
 * SUBSCRIBE, PUBLISH, PINGREQ, DISCONNECT — instead of pulling in mqtt.js
 * (large, and Node-flavoured enough to need bundler shims).
 *
 * Works anywhere a global WebSocket exists: browsers and Node 22+.
 */

const KEEPALIVE_S = 30;

// Packet types (high nibble of the fixed header).
const CONNECT = 1;
const CONNACK = 2;
const PUBLISH = 3;
const PUBACK = 4;
const SUBSCRIBE = 8;
const SUBACK = 9;
const PINGREQ = 12;
const PINGRESP = 13;
const DISCONNECT = 14;

const CONNACK_REASONS = {
  1: 'unacceptable protocol version',
  2: 'client identifier rejected',
  3: 'server unavailable',
  4: 'bad user name or password',
  5: 'not authorized',
};

const encoder = new TextEncoder();

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** MQTT strings are a 2-byte big-endian length followed by UTF-8 bytes. */
function mqttString(str) {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = bytes.length >> 8;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

/** "Remaining length": 7 bits per byte, high bit means another byte follows. */
function encodeLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    bytes.push(byte);
  } while (length > 0);
  return Uint8Array.from(bytes);
}

function packet(firstByte, ...parts) {
  const body = concat(parts);
  return concat([Uint8Array.of(firstByte), encodeLength(body.length), body]);
}

function randomClientId() {
  // 3.1.1 brokers are only required to accept ids up to 23 characters.
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `ws-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Connect to a broker. Resolves once the broker accepts the session (CONNACK 0).
 *
 * @param {string} url e.g. wss://broker.emqx.io:8084/mqtt
 * @param {{ timeoutMs?: number }} [options]
 */
export function connectMqtt(url, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(url, 'mqtt');
    } catch (err) {
      reject(err);
      return;
    }
    ws.binaryType = 'arraybuffer';

    let settled = false;
    let closed = false;
    let buffer = new Uint8Array(0);
    let nextPacketId = 1;
    let lastHeard = Date.now();
    let pingTimer = null;
    const pendingSubs = new Map(); // packet id → { resolve, reject }
    const messageHandlers = new Set();
    const closeHandlers = new Set();

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      try {
        ws.close();
      } catch {
        // Already closing; nothing more to release.
      }
      reject(err);
    };

    const connectTimer = setTimeout(
      () => fail(new Error(`MQTT connect to ${url} timed out after ${timeoutMs}ms`)),
      timeoutMs
    );

    const write = (bytes) => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('MQTT connection is not open');
      ws.send(bytes);
    };

    const finish = (reason) => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      for (const { reject: rej } of pendingSubs.values()) rej(new Error('MQTT connection closed'));
      pendingSubs.clear();
      if (settled) for (const cb of closeHandlers) cb(reason);
    };

    const client = {
      url,

      subscribe(topic) {
        return new Promise((res, rej) => {
          const id = nextPacketId;
          nextPacketId = (nextPacketId % 0xffff) + 1;
          pendingSubs.set(id, { resolve: res, reject: rej });
          try {
            // Fixed header 0x82: SUBSCRIBE's reserved flag bits must be 0010.
            write(packet(0x82, Uint8Array.of(id >> 8, id & 0xff), mqttString(topic), Uint8Array.of(0)));
          } catch (err) {
            pendingSubs.delete(id);
            rej(err);
          }
        });
      },

      publish(topic, payload) {
        const body = typeof payload === 'string' ? encoder.encode(payload) : payload;
        // QoS 0, no retain: a stale handshake must never be replayed to late joiners.
        write(packet(PUBLISH << 4, mqttString(topic), body));
      },

      onMessage(cb) {
        messageHandlers.add(cb);
        return () => messageHandlers.delete(cb);
      },

      onClose(cb) {
        closeHandlers.add(cb);
        return () => closeHandlers.delete(cb);
      },

      get connected() {
        return !closed && ws.readyState === WebSocket.OPEN;
      },

      close() {
        if (closed) return;
        try {
          write(Uint8Array.of(DISCONNECT << 4, 0));
        } catch {
          // Socket already gone; closing it below is all that is left.
        }
        // Close frames queue behind buffered data, so DISCONNECT (and any
        // publish just before it) still goes out.
        ws.close();
        finish('closed by client');
      },
    };

    const handlePacket = (type, flags, body) => {
      switch (type) {
        case CONNACK: {
          const code = body[1];
          if (code !== 0) {
            fail(new Error(`MQTT broker ${url} refused connection: ${CONNACK_REASONS[code] || `code ${code}`}`));
            return;
          }
          if (settled) return;
          settled = true;
          clearTimeout(connectTimer);
          // Ping well inside the keepalive window, and treat prolonged silence
          // as a dead link: a half-open socket (sleeping laptop, switched
          // Wi-Fi) otherwise never fires 'close' and reconnect never starts.
          pingTimer = setInterval(() => {
            if (Date.now() - lastHeard > KEEPALIVE_S * 1500) {
              ws.close();
              finish('keepalive timeout');
              return;
            }
            try {
              write(Uint8Array.of(PINGREQ << 4, 0));
            } catch {
              // The close handler will report the drop.
            }
          }, (KEEPALIVE_S * 1000) / 2);
          resolve(client);
          break;
        }
        case SUBACK: {
          const id = (body[0] << 8) | body[1];
          const pending = pendingSubs.get(id);
          if (!pending) return;
          pendingSubs.delete(id);
          if (body[2] === 0x80) pending.reject(new Error('MQTT subscription refused'));
          else pending.resolve();
          break;
        }
        case PUBLISH: {
          const qos = (flags >> 1) & 0x03;
          const topicLength = (body[0] << 8) | body[1];
          const topic = new TextDecoder().decode(body.subarray(2, 2 + topicLength));
          let offset = 2 + topicLength;
          if (qos > 0) {
            // We only subscribe at QoS 0, but a broker may still deliver
            // higher; acknowledge QoS 1 so it does not keep redelivering.
            const id = (body[offset] << 8) | body[offset + 1];
            offset += 2;
            if (qos === 1) {
              try {
                write(Uint8Array.of(PUBACK << 4, 2, id >> 8, id & 0xff));
              } catch {
                // Connection dropping; nothing to acknowledge to.
              }
            }
          }
          const payload = body.slice(offset);
          for (const cb of messageHandlers) {
            try {
              cb(topic, payload);
            } catch (err) {
              console.error('MQTT message handler threw:', err);
            }
          }
          break;
        }
        case PINGRESP:
        default:
          break;
      }
    };

    // A WebSocket frame may hold several MQTT packets, or part of one, so
    // accumulate bytes and peel off complete packets.
    const parse = () => {
      while (buffer.length >= 2) {
        let length = 0;
        let multiplier = 1;
        let i = 1;
        let complete = false;
        while (i < buffer.length && i <= 4) {
          const byte = buffer[i++];
          length += (byte & 0x7f) * multiplier;
          multiplier *= 128;
          if ((byte & 0x80) === 0) {
            complete = true;
            break;
          }
        }
        if (!complete) {
          if (i > 4) {
            ws.close();
            finish('malformed packet');
            buffer = new Uint8Array(0);
          }
          return; // Length bytes still arriving.
        }
        if (buffer.length < i + length) return; // Body still arriving.

        const first = buffer[0];
        const body = buffer.subarray(i, i + length);
        buffer = buffer.slice(i + length);
        handlePacket(first >> 4, first & 0x0f, body);
      }
    };

    ws.onopen = () => {
      const header = concat([
        mqttString('MQTT'),
        Uint8Array.of(4, 0x02, KEEPALIVE_S >> 8, KEEPALIVE_S & 0xff), // level 4, clean session
      ]);
      try {
        write(packet(CONNECT << 4, header, mqttString(randomClientId())));
      } catch (err) {
        fail(err);
      }
    };

    ws.onmessage = (event) => {
      lastHeard = Date.now();
      if (!(event.data instanceof ArrayBuffer)) return; // MQTT is binary-only.
      const chunk = new Uint8Array(event.data);
      buffer = buffer.length ? concat([buffer, chunk]) : chunk;
      parse();
    };

    ws.onerror = () => {
      // Browsers deliberately hide error details; the URL is all we can add.
      fail(new Error(`WebSocket error connecting to ${url}`));
    };

    ws.onclose = (event) => {
      fail(new Error(`WebSocket to ${url} closed before CONNACK (code ${event.code})`));
      finish(`socket closed (code ${event.code})`);
    };
  });
}

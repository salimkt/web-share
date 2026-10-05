import { useEffect, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { LocalSignaling } from '../lib/localSignaling';

// Default to the origin the page was served from. When the Node server serves
// the built client (the self-hosted LAN mode), that origin IS the signaling
// server, so this works with no internet and no configuration.
//
// VITE_SIGNALING_URL is only needed when the UI is hosted somewhere else and a
// dedicated wss:// signaling server should be used.
const SOCKET_URL = import.meta.env.VITE_SIGNALING_URL || window.location.origin;

// How long to wait for a signaling server before falling back to pairing tabs
// within this browser. A LAN server answers in well under this.
const SERVER_TIMEOUT_MS = 3000;

const SIGNAL_EVENTS = [
  'incoming-request',
  'request-response',
  'webrtc-offer',
  'webrtc-answer',
  'webrtc-ice',
];

/**
 * Owns the signaling transport and exposes one interface over all of them.
 *
 * `mode` reports which transport is live:
 *   'connecting' — still looking for a server
 *   'server'     — the self-hosted Node server (devices on its LAN)
 *   'local'      — tabs of this browser only (BroadcastChannel)
 *   'relay'      — devices joined by a room code through a public relay
 *   'paired'     — a device paired offline by QR, over a direct data channel
 *
 * Pairing transports ('relay', 'paired') are attached explicitly with
 * attachTransport() and take precedence over everything else, because the user
 * asked for them. Otherwise a server wins over tab-only signaling, since it
 * reaches other devices.
 */
export function useSocket() {
  const socketRef = useRef(null);
  const localRef = useRef(null);
  const customRef = useRef(null);
  const listenersRef = useRef({});
  const modeRef = useRef('connecting');
  const startLocalRef = useRef(() => {});

  const [connected, setConnected] = useState(false);
  const [mode, setMode] = useState('connecting');
  const [selfInfo, setSelfInfo] = useState(null);
  const [peers, setPeers] = useState([]);

  const enterMode = useCallback((next) => {
    modeRef.current = next;
    setMode(next);
  }, []);

  const transportCallbacks = useCallback(
    () => ({
      onSelf: (info) => setSelfInfo(info),
      onPeers: (list) => setPeers(list),
      onSignal: (event, payload) => listenersRef.current[event]?.(payload),
    }),
    []
  );

  useEffect(() => {
    let fallbackTimer = null;

    const startLocal = () => {
      if (customRef.current || modeRef.current === 'server' || localRef.current) return;

      const local = new LocalSignaling(transportCallbacks());
      if (!local.start()) return; // No BroadcastChannel — stay "connecting".

      localRef.current = local;
      enterMode('local');
      setConnected(true);
    };
    startLocalRef.current = startLocal;

    const stopLocal = () => {
      localRef.current?.stop();
      localRef.current = null;
    };

    const socket = io(SOCKET_URL, {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      clearTimeout(fallbackTimer);
      if (customRef.current) return; // An explicit pairing outranks the server.
      stopLocal();
      setPeers([]);
      enterMode('server');
      setConnected(true);
    });

    socket.on('disconnect', () => {
      if (modeRef.current !== 'server') return;
      setPeers([]);
      setConnected(false);
      enterMode('connecting');
      fallbackTimer = setTimeout(startLocal, SERVER_TIMEOUT_MS);
    });

    socket.on('self-info', (info) => {
      if (modeRef.current === 'server') setSelfInfo(info);
    });

    socket.on('peers-updated', (list) => {
      if (modeRef.current !== 'server') return;
      const selfId = socketRef.current?.id;
      setPeers(list.filter((p) => p.id !== selfId));
    });

    SIGNAL_EVENTS.forEach((event) => {
      socket.on(event, (data) => {
        if (modeRef.current === 'server') listenersRef.current[event]?.(data);
      });
    });

    fallbackTimer = setTimeout(startLocal, SERVER_TIMEOUT_MS);

    return () => {
      clearTimeout(fallbackTimer);
      stopLocal();
      customRef.current?.stop();
      customRef.current = null;
      socket.disconnect();
    };
  }, [enterMode, transportCallbacks]);

  /**
   * Switch to a pairing transport.
   *
   * @param {(callbacks) => {start(): boolean|Promise<boolean>, stop(): void,
   *   emit(event, data): void}} factory builds the transport around the
   *   callbacks it is given
   * @param {'relay'|'paired'} nextMode
   * @returns {Promise<boolean>} whether the transport started
   */
  const attachTransport = useCallback(
    async (factory, nextMode) => {
      customRef.current?.stop();
      customRef.current = null;
      localRef.current?.stop();
      localRef.current = null;

      const signaling = factory(transportCallbacks());
      customRef.current = signaling;
      setPeers([]);
      setConnected(false);
      enterMode(nextMode);

      let ok = false;
      try {
        ok = await signaling.start();
      } catch (err) {
        console.error('Pairing transport failed to start:', err);
      }

      // A newer attach may have replaced us while we were connecting.
      if (customRef.current !== signaling) return ok;

      if (ok) {
        setConnected(true);
      } else {
        customRef.current = null;
        detachTransportRef.current();
      }
      return ok;
    },
    [enterMode, transportCallbacks]
  );

  /** Leave a pairing and fall back to the server or tab-only signaling. */
  const detachTransport = useCallback(() => {
    customRef.current?.stop();
    customRef.current = null;
    setPeers([]);

    if (socketRef.current?.connected) {
      enterMode('server');
      setConnected(true);
      // Ask the server for a fresh roster by reconnecting.
      socketRef.current.disconnect().connect();
    } else {
      setConnected(false);
      enterMode('connecting');
      startLocalRef.current();
    }
  }, [enterMode]);

  const detachTransportRef = useRef(detachTransport);
  detachTransportRef.current = detachTransport;

  const on = useCallback((event, handler) => {
    listenersRef.current[event] = handler;
  }, []);

  const emit = useCallback((event, data) => {
    if (customRef.current) customRef.current.emit(event, data);
    else if (modeRef.current === 'local') localRef.current?.emit(event, data);
    else socketRef.current?.emit(event, data);
  }, []);

  return {
    connected,
    selfInfo,
    peers,
    on,
    emit,
    socketRef,
    mode,
    attachTransport,
    detachTransport,
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { RelaySignaling, generateRoomCode, normalizeRoomCode } from '../lib/relaySignaling';
import { ChannelSignaling } from '../lib/channelSignaling';
import {
  answerOffer,
  buildPairUrl,
  createOfferSession,
  isOfflinePairingSupported,
  parsePairInput,
} from '../lib/offlinePairing';

/**
 * Stages of a pairing, from this device's point of view:
 *
 *   idle            nothing in progress
 *   room            in an online room (role 'send' created it, 'receive' joined it)
 *   offer-creating  building the offline offer (ICE gathering takes a moment)
 *   offer-shown     offer QR on screen, waiting for the other device's answer
 *   answering       turning a scanned offer into an answer
 *   answer-shown    answer QR on screen, waiting for the sender to scan it
 *   linking         answer applied / channel opening, attaching the transport
 *   paired          direct offline data channel is live
 */
const INITIAL = {
  stage: 'idle',
  role: null,
  roomCode: null,
  roomUrl: null,
  relayStatus: null,
  offerCode: null,
  offerUrl: null,
  answerCode: null,
  error: null,
  suggestOffline: false,
  // The room we last tried, so a failed attempt can be retried with one tap.
  lastRoomCode: null,
};

const PAIRING_MODES = ['relay', 'paired'];

const RELAY_FAILED =
  'Couldn’t reach the online relay. Check the internet connection, or pair offline instead.';

/** Where this app lives, without any hash — the base for every link we make. */
function appBase() {
  return `${window.location.origin}${window.location.pathname}`;
}

function setRoomHash(code) {
  try {
    const hash = code ? `#room=${code}` : '';
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${hash}`);
  } catch {
    // replaceState can throw in sandboxed frames; the hash is only a convenience.
  }
}

/**
 * The lib modules throw plain Errors whose messages are written for people
 * ("That is an answer code…"). Anything else — DOMExceptions, TypeErrors from
 * deep inside WebRTC — is replaced by a fallback so no jargon reaches the UI.
 */
function friendly(err, fallback) {
  if (err && err.name === 'Error' && typeof err.message === 'string' && err.message.length > 0 && err.message.length < 200) {
    return err.message;
  }
  return fallback;
}

export function usePairing({ attachTransport, detachTransport, mode }) {
  const [state, setState] = useState(INITIAL);

  // Every async step captures the current op id and drops its result if the
  // user has since left or started something else. Without this a slow
  // offer, or a relay status from a room we already left, would overwrite
  // whatever is on screen now.
  const opRef = useRef(0);
  const sessionRef = useRef(null);
  const attachedRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;

  // Keep the latest transport functions without re-creating every action.
  const attachRef = useRef(attachTransport);
  const detachRef = useRef(detachTransport);
  attachRef.current = attachTransport;
  detachRef.current = detachTransport;

  const patch = useCallback((next) => setState((prev) => ({ ...prev, ...next })), []);

  const closeSession = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    try {
      session?.close();
    } catch {
      // Already closed.
    }
  }, []);

  const releaseTransport = useCallback(() => {
    if (!attachedRef.current) return;
    attachedRef.current = false;
    detachRef.current?.();
  }, []);

  /** Tear down everything this hook owns and start a new op. */
  const teardown = useCallback(() => {
    opRef.current += 1;
    closeSession();
    releaseTransport();
    return opRef.current;
  }, [closeSession, releaseTransport]);

  // ─── Online room ─────────────────────────────────────────────────────────

  const enterRoom = useCallback(
    async (code, role) => {
      const op = teardown();
      setState({
        ...INITIAL,
        stage: 'room',
        role,
        roomCode: code,
        roomUrl: `${appBase()}#room=${code}`,
        relayStatus: 'connecting',
      });

      const onStatus = (status) => {
        if (opRef.current !== op) return;
        patch({
          relayStatus: status,
          suggestOffline: status === 'failed',
          error: status === 'failed' ? RELAY_FAILED : null,
        });
      };

      attachedRef.current = true;
      let ok = false;
      try {
        ok = await attachRef.current(
          (cb) => new RelaySignaling({ room: code, ...cb, onStatus }),
          'relay'
        );
      } catch (err) {
        console.error('Room pairing failed:', err);
      }
      if (opRef.current !== op) return;
      if (!ok) {
        // useSocket already fell back on its own when start() failed.
        attachedRef.current = false;
        setState({ ...INITIAL, role, lastRoomCode: code, suggestOffline: true, error: RELAY_FAILED });
      }
    },
    [patch, teardown]
  );

  const createRoom = useCallback(() => {
    // The creator's own URL stays clean: only the QR/link carries #room=, so
    // reloading the creator doesn't turn it into a joiner of its own room.
    setRoomHash(null);
    return enterRoom(generateRoomCode(), 'send');
  }, [enterRoom]);

  const joinRoom = useCallback(
    (raw) => {
      const code = normalizeRoomCode(String(raw ?? ''));
      if (!code) {
        patch({ error: 'That code doesn’t look right — it’s 6 letters and numbers, like K7Q-4ZP.' });
        return false;
      }
      // Kept in the URL so a reload (or a phone killing the tab) rejoins.
      setRoomHash(code);
      enterRoom(code, 'receive');
      return true;
    },
    [enterRoom, patch]
  );

  // ─── Offline QR ──────────────────────────────────────────────────────────

  /** Once the data channel opens, it becomes the signaling transport. */
  const watchChannel = useCallback(
    (session, op) => {
      Promise.resolve(session.channel)
        .then(async (channel) => {
          if (opRef.current !== op) return;
          patch({ stage: 'linking', error: null });

          const onClose = () => {
            if (opRef.current !== op) return;
            opRef.current += 1;
            closeSession();
            releaseTransport();
            setState({ ...INITIAL, error: 'The direct link to the other device closed.' });
          };

          attachedRef.current = true;
          let ok = false;
          try {
            ok = await attachRef.current(
              (cb) => new ChannelSignaling({ channel, ...cb, onClose }),
              'paired'
            );
          } catch (err) {
            console.error('Offline pairing transport failed:', err);
          }
          if (opRef.current !== op) return;
          if (ok) {
            patch({ stage: 'paired', error: null });
          } else {
            attachedRef.current = false;
            closeSession();
            setState({ ...INITIAL, error: 'Connected, but the direct link couldn’t be used. Please try pairing again.' });
          }
        })
        .catch((err) => {
          if (opRef.current !== op) return;
          console.warn('Offline pairing did not connect:', err);
          closeSession();
          setState({
            ...INITIAL,
            role: stateRef.current.role,
            error: friendly(
              err,
              'Couldn’t open a direct link. Keep both devices on the same WiFi or hotspot, then try again.'
            ),
          });
        });
    },
    [closeSession, patch, releaseTransport]
  );

  const startOffline = useCallback(async () => {
    if (!isOfflinePairingSupported()) {
      patch({ error: 'This browser can’t pair offline. Try an up-to-date Chrome, Safari or Firefox.' });
      return;
    }
    const op = teardown();
    setRoomHash(null);
    setState({ ...INITIAL, stage: 'offer-creating', role: 'send' });

    let session;
    try {
      session = await createOfferSession();
    } catch (err) {
      if (opRef.current !== op) return;
      console.error('Could not create offline offer:', err);
      setState({ ...INITIAL, role: 'send', error: friendly(err, 'Couldn’t prepare an offline code. Please try again.') });
      return;
    }
    if (opRef.current !== op) {
      session.close();
      return;
    }
    sessionRef.current = session;
    patch({
      stage: 'offer-shown',
      offerCode: session.code,
      offerUrl: buildPairUrl(session.code, appBase()),
    });
    watchChannel(session, op);
  }, [patch, teardown, watchChannel]);

  const answer = useCallback(
    async (offerCode) => {
      const op = teardown();
      setRoomHash(null);
      setState({ ...INITIAL, stage: 'answering', role: 'receive' });

      let session;
      try {
        session = await answerOffer(offerCode);
      } catch (err) {
        if (opRef.current !== op) return;
        console.error('Could not answer offline offer:', err);
        setState({
          ...INITIAL,
          role: 'receive',
          error: friendly(err, 'Couldn’t read that pairing code. Ask the sender to show a fresh one.'),
        });
        return;
      }
      if (opRef.current !== op) {
        session.close();
        return;
      }
      sessionRef.current = session;
      patch({ stage: 'answer-shown', answerCode: session.code });
      watchChannel(session, op);
    },
    [patch, teardown, watchChannel]
  );

  /** Apply the other device's answer. Accepts a raw code or anything parsePairInput understands. */
  const acceptAnswer = useCallback(
    async (text) => {
      const session = sessionRef.current;
      if (stateRef.current.stage !== 'offer-shown' || !session?.acceptAnswer) {
        patch({ error: 'There’s no offline code waiting for an answer. Tap “Pair offline” to start one.' });
        return false;
      }
      const parsed = parsePairInput(String(text ?? ''));
      if (!parsed) {
        patch({ error: 'That isn’t a WebShare answer code. Scan the code on the other device’s screen.' });
        return false;
      }
      if (parsed.kind !== 'answer') {
        patch({
          error:
            parsed.kind === 'offer'
              ? 'That’s an offer code. Scan the code the other device shows after it has scanned yours.'
              : 'That’s a room code, not an answer. Scan the code on the other device’s screen.',
        });
        return false;
      }

      const op = opRef.current;
      patch({ stage: 'linking', error: null });
      try {
        await session.acceptAnswer(parsed.value);
        return true;
      } catch (err) {
        if (opRef.current !== op) return false;
        console.error('Could not apply answer:', err);
        // The offer is still valid unless an answer was applied, so let them retry.
        patch({ stage: 'offer-shown', error: friendly(err, 'That answer code didn’t work. Try scanning it again.') });
        return false;
      }
    },
    [patch]
  );

  // ─── Anything scanned or pasted ──────────────────────────────────────────

  const handleScanned = useCallback(
    (text) => {
      const raw = String(text ?? '');
      let parsed = parsePairInput(raw);
      if (!parsed) {
        const code = normalizeRoomCode(raw);
        if (code) parsed = { kind: 'room', value: code };
      }
      if (!parsed) {
        patch({ error: 'That isn’t a WebShare code. Scan the QR on the other device, or type its 6-character code.' });
        return false;
      }
      switch (parsed.kind) {
        case 'room':
          return joinRoom(parsed.value);
        case 'offer':
          answer(parsed.value);
          return true;
        case 'answer':
          if (stateRef.current.stage !== 'offer-shown') {
            patch({
              error:
                'That’s an answer code — it goes to the device that started offline pairing. On this device, tap “Pair offline” first.',
            });
            return false;
          }
          acceptAnswer(parsed.value);
          return true;
        default:
          return false;
      }
    },
    [acceptAnswer, answer, joinRoom, patch]
  );

  /** Try the same room again after the relay failed. */
  const retryRoom = useCallback(() => {
    const { roomCode, lastRoomCode, role } = stateRef.current;
    const code = roomCode || lastRoomCode;
    if (!code) return;
    if (role === 'receive') setRoomHash(code);
    enterRoom(code, role || 'send');
  }, [enterRoom]);

  const leave = useCallback(() => {
    teardown();
    setRoomHash(null);
    setState(INITIAL);
  }, [teardown]);

  const clearError = useCallback(() => patch({ error: null, suggestOffline: false }), [patch]);

  // ─── URL hash: #room=CODE and #pair=<offer> ──────────────────────────────

  const handleScannedRef = useRef(handleScanned);
  handleScannedRef.current = handleScanned;
  const hashConsumedRef = useRef(false);

  const consumeHash = useCallback(() => {
    const hash = window.location.hash || '';
    if (!/^#(room|pair)=/.test(hash)) return;
    const parsed = parsePairInput(window.location.href);

    if (hash.startsWith('#pair=')) {
      // An offer answers exactly one device; leaving it in the URL would make
      // a reload answer it again with a fresh (useless) answer.
      setRoomHash(null);
      if (parsed?.kind === 'offer') answer(parsed.value);
      else patch({ error: 'This pairing link is damaged or incomplete. Ask the sender to show a fresh code.' });
      return;
    }

    const code = normalizeRoomCode(parsed?.kind === 'room' ? parsed.value : hash.slice('#room='.length));
    // Already in this room (e.g. our own replaceState) — nothing to do.
    if (code && stateRef.current.roomCode === code && stateRef.current.stage === 'room') return;
    if (!joinRoom(code ?? '')) setRoomHash(null);
  }, [answer, joinRoom, patch]);

  useEffect(() => {
    // Deferred a tick, and the guard set only when it actually runs. In
    // StrictMode React mounts, unmounts and remounts every effect: the first
    // timer is cleared by the simulated unmount, so the hash is consumed once.
    // Waiting also lets App's useSocket effect (a parent, so it runs after us)
    // set up first — attaching before it would get the transport torn down by
    // its own StrictMode cleanup.
    const timer = setTimeout(() => {
      if (hashConsumedRef.current) return;
      hashConsumedRef.current = true;
      consumeHash();
    }, 0);

    // A link opened in an already-open tab only changes the hash.
    const onHashChange = () => consumeHash();
    window.addEventListener('hashchange', onHashChange);

    return () => {
      clearTimeout(timer);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [consumeHash]);

  // Close the offline session on a real unmount — but not on StrictMode's
  // simulated one, which would kill an offer or answer mid-handshake. The
  // close is deferred and cancelled if the effect mounts again.
  const aliveRef = useRef(false);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      setTimeout(() => {
        if (!aliveRef.current) {
          opRef.current += 1;
          closeSession();
        }
      }, 0);
    };
  }, [closeSession]);

  // If our transport disappears underneath us (useSocket fell back on its
  // own), don't keep showing a room or link that no longer exists.
  const prevModeRef = useRef(mode);
  useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = mode;
    if (!PAIRING_MODES.includes(prev) || PAIRING_MODES.includes(mode)) return;
    if (!attachedRef.current) return;
    const { stage, role, roomCode, relayStatus } = stateRef.current;
    if (stage !== 'room' && stage !== 'paired') return;
    opRef.current += 1;
    attachedRef.current = false;
    closeSession();
    // A room that never got going is a relay problem, worth saying so.
    if (stage === 'room' && (relayStatus === 'connecting' || relayStatus === 'failed')) {
      setState({ ...INITIAL, role, lastRoomCode: roomCode, suggestOffline: true, error: RELAY_FAILED });
    } else {
      setState({ ...INITIAL, error: 'The connection to the other device ended.' });
    }
  }, [mode, closeSession]);

  return {
    ...state,
    offlineSupported: isOfflinePairingSupported(),
    createRoom,
    joinRoom,
    retryRoom,
    startOffline,
    acceptAnswer,
    handleScanned,
    leave,
    clearError,
  };
}

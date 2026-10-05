import { useEffect, useRef, useState } from 'react';
import { usePairing } from '../hooks/usePairing';
import { formatRoomCode } from '../lib/relaySignaling';
import { QrCode } from './QrCode';
import { QrScanner } from './QrScanner';
import '../styles/pair.css';

const canCopy = () => typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
const canShare = () => typeof navigator !== 'undefined' && typeof navigator.share === 'function';

/** Uppercase, drop separators, cap at 6 and add the dash as the user types. */
function formatPartialCode(raw) {
  const chars = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  return chars.length > 3 ? `${chars.slice(0, 3)}-${chars.slice(3)}` : chars;
}

/** A pasted link or pairing code is far longer than a room code. */
function looksLikeLongInput(text) {
  const t = String(text || '').trim();
  return t.length > 8 || t.includes('#') || t.includes('://');
}

function CopyButton({ text, label = 'Copy', className = '' }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!canCopy() || !text) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Refused (no user gesture / permissions) — the code is on screen anyway.
    }
  }

  return (
    <button type="button" className={`btn btn-ghost pair-copy ${className}`} onClick={copy}>
      <span aria-live="polite">{copied ? '✓ Copied' : label}</span>
    </button>
  );
}

function ShareButton({ url }) {
  if (!canShare() || !url) return null;
  return (
    <button
      type="button"
      className="btn btn-ghost"
      onClick={() =>
        navigator.share({ title: 'WebShare', text: 'Join my WebShare to receive files', url }).catch(() => {
          // Dismissed share sheet — nothing to do.
        })
      }
    >
      Share link
    </button>
  );
}

function RelayStatus({ status, peersCount }) {
  const text = {
    connecting: 'Connecting to the online relay…',
    connected:
      peersCount > 0
        ? `Connected · ${peersCount} device${peersCount === 1 ? '' : 's'}`
        : 'Online · waiting for the other device',
    reconnecting: 'Connection dropped — reconnecting…',
    failed: 'Couldn’t reach the online relay',
  }[status] || 'Getting ready…';

  return (
    <p className={`pair-status pair-status-${status || 'connecting'}`} role="status" aria-live="polite">
      <span className="pair-status-dot" aria-hidden="true" />
      {text}
    </p>
  );
}

function Spinner({ children }) {
  return (
    <p className="pair-waiting" role="status" aria-live="polite">
      <span className="pair-spinner" aria-hidden="true" />
      {children}
    </p>
  );
}

/**
 * The main way to pair two devices: an online room code (handshake relayed,
 * encrypted, through public brokers) or a fully offline QR exchange. Files
 * always flow directly between the devices either way.
 */
export function PairPanel({ mode, attachTransport, detachTransport, peersCount = 0 }) {
  const pairing = usePairing({ attachTransport, detachTransport, mode });
  const {
    stage,
    role,
    roomCode,
    roomUrl,
    relayStatus,
    offerUrl,
    offerCode,
    answerCode,
    error,
    suggestOffline,
    lastRoomCode,
    offlineSupported,
  } = pairing;

  // null = follow the default for this mode; a boolean = the user chose.
  const [userOpen, setUserOpen] = useState(null);
  const [view, setView] = useState(null); // 'receive' while the join form is up
  const [scanning, setScanning] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [showRoomCode, setShowRoomCode] = useState(false);

  // The self-hosted LAN build has its own pairing panel, so this one starts
  // tucked away there — unless a pairing is actually under way.
  const open = userOpen ?? (stage !== 'idle' || mode !== 'server');

  const roomConnected = stage === 'room' && mode === 'relay' && relayStatus === 'connected' && peersCount > 0;
  const compact = (roomConnected && !showRoomCode) || stage === 'paired';
  const showReceive = stage === 'idle' && (view === 'receive' || (role === 'receive' && !!error));

  // Back to the start screen whenever a pairing ends.
  useEffect(() => {
    if (stage === 'idle') {
      setShowRoomCode(false);
      setAnswerInput('');
    }
  }, [stage]);

  function onScanned(text) {
    setScanning(false);
    pairing.handleScanned(text);
  }

  function submitCode(e) {
    e.preventDefault();
    if (looksLikeLongInput(codeInput)) pairing.handleScanned(codeInput);
    else pairing.joinRoom(codeInput);
  }

  function onCodeChange(e) {
    const raw = e.target.value;
    // Someone pasted a whole link or offline code into the box — route it.
    if (looksLikeLongInput(raw)) {
      setCodeInput('');
      pairing.handleScanned(raw);
      return;
    }
    setCodeInput(formatPartialCode(raw));
    if (error) pairing.clearError();
  }

  function submitAnswer(e) {
    e.preventDefault();
    if (answerInput.trim()) pairing.acceptAnswer(answerInput);
  }

  function leave() {
    pairing.leave();
    setView(null);
    setCodeInput('');
  }

  function back() {
    pairing.clearError();
    setView(null);
  }

  // ─── Sections ────────────────────────────────────────────────────────────

  const errorBox = error && (
    <div className="pair-error" role="alert">
      <p>{error}</p>
      {suggestOffline && (
        <div className="pair-row">
          {lastRoomCode && stage === 'idle' && (
            <button type="button" className="btn btn-ghost" onClick={pairing.retryRoom}>
              Try again
            </button>
          )}
          {offlineSupported && role !== 'receive' && (
            <button type="button" className="btn btn-ghost" onClick={pairing.startOffline}>
              Pair offline instead
            </button>
          )}
        </div>
      )}
    </div>
  );

  function renderChoose() {
    return (
      <div className="pair-choices">
        <button type="button" className="pair-choice pair-choice-send" onClick={pairing.createRoom}>
          <span className="pair-choice-icon" aria-hidden="true">↑</span>
          <span className="pair-choice-text">
            <span className="pair-choice-title">Send</span>
            <span className="pair-choice-sub">Start a share and show a code</span>
          </span>
        </button>
        <button
          type="button"
          className="pair-choice pair-choice-receive"
          onClick={() => {
            pairing.clearError();
            setView('receive');
          }}
        >
          <span className="pair-choice-icon" aria-hidden="true">↓</span>
          <span className="pair-choice-text">
            <span className="pair-choice-title">Receive</span>
            <span className="pair-choice-sub">Join a share with its code or QR</span>
          </span>
        </button>
      </div>
    );
  }

  function renderReceive() {
    const invalid = !!error && role === 'receive';
    return (
      <form className="pair-receive" onSubmit={submitCode} noValidate>
        <label className="pair-label" htmlFor="pair-code-input">
          Enter the code shown on the sending device
        </label>
        <div className={`pair-code-field${invalid ? ' is-invalid' : ''}`}>
          <input
            id="pair-code-input"
            className="pair-code-input"
            type="text"
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck="false"
            enterKeyHint="go"
            placeholder="K7Q-4ZP"
            maxLength={64}
            value={codeInput}
            onChange={onCodeChange}
            aria-invalid={invalid}
            aria-describedby="pair-code-hint"
          />
        </div>
        <p className="pair-small" id="pair-code-hint">6 letters and numbers. Pasting a link works too.</p>
        <div className="pair-row pair-row-stretch">
          <button type="submit" className="btn btn-primary" disabled={codeInput.replace(/-/g, '').length < 6}>
            Join
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setScanning(true)}>
            <span aria-hidden="true">⌖</span> Scan QR
          </button>
        </div>
        <button type="button" className="pair-link" onClick={back}>
          ← Back
        </button>
      </form>
    );
  }

  function renderRoom() {
    const formatted = formatRoomCode(roomCode);
    if (role === 'receive') {
      return (
        <div className="pair-room">
          <p className="pair-label">Joining room</p>
          <p className="pair-room-code pair-room-code-sm" aria-label={`Room code ${formatted.split('').join(' ')}`}>
            {formatted}
          </p>
          <RelayStatus status={relayStatus} peersCount={peersCount} />
          {relayStatus === 'connected' && peersCount === 0 && (
            <p className="pair-small">Keep the sending device open on its code screen.</p>
          )}
          <div className="pair-row">
            {roomConnected && (
              <button type="button" className="btn btn-ghost" onClick={() => setShowRoomCode(false)}>
                Done
              </button>
            )}
            <button type="button" className="btn btn-ghost" onClick={leave}>
              Cancel
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="pair-room pair-room-host">
        <div className="pair-room-qr">
          <QrCode value={roomUrl} size={220} label={`Join WebShare room ${formatted}`} />
        </div>
        <div className="pair-room-info">
          <p className="pair-label">Room code</p>
          <p className="pair-room-code" aria-label={`Room code ${formatted.split('').join(' ')}`}>
            {formatted}
          </p>
          <p className="pair-hint">
            On the other device, scan this QR with the <strong>camera app</strong> or enter the code
            under <strong>Receive</strong>.
          </p>
          <RelayStatus status={relayStatus} peersCount={peersCount} />
          <div className="pair-row">
            <CopyButton text={formatted} label="Copy code" />
            <ShareButton url={roomUrl} />
          </div>
          <div className="pair-row pair-room-actions">
            {roomConnected && (
              <button type="button" className="btn btn-ghost" onClick={() => setShowRoomCode(false)}>
                Done
              </button>
            )}
            {offlineSupported && (
              <button type="button" className="pair-link" onClick={pairing.startOffline}>
                No internet? Pair offline
              </button>
            )}
            <button type="button" className="pair-link pair-link-muted" onClick={leave}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderOffer() {
    return (
      <div className="pair-offline">
        <ol className="pair-steps">
          <li className="pair-step">
            <p className="pair-step-title">
              <span className="pair-step-num" aria-hidden="true">1</span>
              On the other device, scan this with the camera app
            </p>
            <div className="pair-step-body pair-center">
              {offerUrl ? (
                <QrCode value={offerUrl} size={260} label="Offline pairing code — step 1" />
              ) : (
                <Spinner>Preparing an offline code…</Spinner>
              )}
              {offerUrl && (
                <div className="pair-row pair-center-row">
                  <CopyButton text={offerUrl} label="Copy link" />
                </div>
              )}
            </div>
          </li>
          <li className="pair-step">
            <p className="pair-step-title">
              <span className="pair-step-num" aria-hidden="true">2</span>
              It will show a code back — scan it here
            </p>
            <div className="pair-step-body">
              {stage === 'linking' ? (
                <Spinner>Connecting directly…</Spinner>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary pair-wide"
                    onClick={() => setScanning(true)}
                    disabled={stage !== 'offer-shown'}
                  >
                    <span aria-hidden="true">⌖</span> Scan the other device’s code
                  </button>
                  <details className="pair-details">
                    <summary>Paste the answer instead</summary>
                    <form onSubmit={submitAnswer} className="pair-paste-form">
                      <label htmlFor="pair-answer-input" className="pair-sr-only">
                        Answer code
                      </label>
                      <textarea
                        id="pair-answer-input"
                        className="pair-textarea"
                        rows={3}
                        value={answerInput}
                        onChange={(e) => setAnswerInput(e.target.value)}
                        placeholder="Paste the code from the other device"
                        autoComplete="off"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck="false"
                      />
                      <button type="submit" className="btn btn-ghost" disabled={!answerInput.trim() || stage !== 'offer-shown'}>
                        Connect
                      </button>
                    </form>
                  </details>
                </>
              )}
            </div>
          </li>
        </ol>
        <div className="pair-row">
          <button type="button" className="pair-link" onClick={pairing.createRoom}>
            Use an online code instead
          </button>
          <button type="button" className="pair-link pair-link-muted" onClick={leave}>
            Cancel
          </button>
        </div>
        {offerCode && (
          <p className="pair-small">Works with no internet — keep both devices on the same WiFi or hotspot.</p>
        )}
      </div>
    );
  }

  function renderAnswer() {
    return (
      <div className="pair-offline pair-answer">
        {stage === 'answering' ? (
          <Spinner>Reading the pairing code…</Spinner>
        ) : (
          <>
            <p className="pair-answer-title">Show this to the sending device</p>
            <p className="pair-hint">
              On the sending device, tap <strong>“Scan the other device’s code”</strong> and point it here.
            </p>
            <div className="pair-center">
              <QrCode value={answerCode} size={280} label="Offline pairing answer — show to the sending device" />
            </div>
            {stage === 'linking' ? (
              <Spinner>Connecting directly…</Spinner>
            ) : (
              <Spinner>Waiting for the sending device to scan…</Spinner>
            )}
            <div className="pair-row pair-center-row">
              <CopyButton text={answerCode} label="Copy code" />
              <button type="button" className="pair-link pair-link-muted" onClick={leave}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  function renderCompact() {
    const label =
      stage === 'paired'
        ? 'Paired offline · direct link'
        : `Connected to room ${formatRoomCode(roomCode)} · ${peersCount} device${peersCount === 1 ? '' : 's'}`;
    return (
      <div className="pair-compact">
        <p className="pair-compact-label" role="status" aria-live="polite">
          <span className="pair-status-dot is-live" aria-hidden="true" />
          {label}
        </p>
        <div className="pair-row">
          {stage === 'room' && (
            <button type="button" className="btn btn-ghost" onClick={() => setShowRoomCode(true)}>
              {role === 'send' ? 'Add device' : 'Show code'}
            </button>
          )}
          <button type="button" className="btn btn-ghost pair-leave" onClick={leave}>
            Leave
          </button>
        </div>
      </div>
    );
  }

  function renderBody() {
    if (compact) return renderCompact();
    switch (stage) {
      case 'room':
        return renderRoom();
      case 'offer-creating':
      case 'offer-shown':
        return renderOffer();
      case 'linking':
        // Linking happens on both sides; keep whichever screen the user was on.
        return role === 'receive' ? renderAnswer() : renderOffer();
      case 'answering':
      case 'answer-shown':
        return renderAnswer();
      default:
        return showReceive ? renderReceive() : renderChoose();
    }
  }

  return (
    <section
      className={`pair-panel${open ? ' is-open' : ''}${compact ? ' is-compact' : ''}${mode === 'local' ? ' is-hero' : ''}`}
      aria-labelledby="pair-panel-title"
    >
      <button
        type="button"
        className="pair-toggle"
        onClick={() => setUserOpen(!open)}
        aria-expanded={open}
        aria-controls="pair-panel-body"
      >
        <span className="pair-toggle-title" id="pair-panel-title">
          <span aria-hidden="true">⇄</span> Pair a device
        </span>
        <span className="pair-toggle-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="pair-body" id="pair-panel-body">
          {renderBody()}
          {errorBox}
          {!compact && (
            <p className="pair-privacy">
              Files go straight from one device to the other — never through a server. Online codes
              only relay an encrypted handshake to connect the two.
            </p>
          )}
        </div>
      )}

      {scanning && (
        <QrScanner
          title={stage === 'offer-shown' ? 'Scan the other device’s code' : 'Scan a WebShare QR code'}
          onResult={onScanned}
          onClose={() => setScanning(false)}
        />
      )}
    </section>
  );
}

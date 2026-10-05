import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// ~10 fps: plenty for a code held still in front of the camera, and gentle on
// a phone's battery and CPU (jsQR runs on the main thread).
const SCAN_INTERVAL_MS = 100;
// jsQR's cost scales with pixels; a QR filling the frame decodes fine at this.
const MAX_DECODE_WIDTH = 640;

async function createNativeDetector() {
  if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return null;
  try {
    // Some platforms expose the class but can't actually detect QR codes.
    const formats = await window.BarcodeDetector.getSupportedFormats?.();
    if (formats && !formats.includes('qr_code')) return null;
    return new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

function cameraErrorText(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return 'Camera access was blocked. Allow the camera for this site in your browser settings, or paste the code below.';
    case 'NotFoundError':
    case 'OverconstrainedError':
    case 'DevicesNotFoundError':
      return 'No camera was found on this device. Paste the code below instead.';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'The camera is busy — another app may be using it. Close it and try again, or paste the code below.';
    default:
      return 'Couldn’t start the camera. Paste the code below instead.';
  }
}

/**
 * Fullscreen camera QR scanner with a paste fallback.
 *
 * Calls onResult(text) exactly once — for the first decoded code or a
 * submitted paste — and always releases the camera, so the indicator light
 * never lingers after the scanner closes.
 */
export function QrScanner({ onResult, onClose, title = 'Scan a WebShare code' }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const doneRef = useRef(false);

  // Latest callbacks without restarting the camera when the parent re-renders.
  const onResultRef = useRef(onResult);
  const onCloseRef = useRef(onClose);
  onResultRef.current = onResult;
  onCloseRef.current = onClose;

  const cameraAvailable =
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator.mediaDevices?.getUserMedia === 'function';

  const [status, setStatus] = useState(cameraAvailable ? 'starting' : 'unavailable');
  const [cameraError, setCameraError] = useState('');
  const [pasteValue, setPasteValue] = useState('');
  const [canPaste] = useState(() => typeof navigator.clipboard?.readText === 'function');

  function stopCamera() {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }

  function finish(text) {
    if (doneRef.current) return;
    doneRef.current = true;
    stopCamera();
    onResultRef.current?.(text);
  }

  // ─── Camera + decode loop ────────────────────────────────────────────────
  useEffect(() => {
    if (!cameraAvailable) return undefined;
    let cancelled = false;
    let timer = null;

    const run = async () => {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } catch (err) {
        if (!cancelled) {
          setCameraError(cameraErrorText(err));
          setStatus('error');
        }
        return;
      }
      // Closed (or StrictMode-remounted) while the permission prompt was up.
      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        // autoPlay + muted usually covers this; the loop waits for frames anyway.
      }
      if (cancelled) return;
      setStatus('scanning');

      let detector = await createNativeDetector();
      let jsQR = null;
      const loadJsQr = async () => {
        if (!jsQR) {
          const mod = await import('jsqr');
          jsQR = mod.default ?? mod;
        }
        return jsQR;
      };
      if (!detector) {
        try {
          await loadJsQr();
        } catch (err) {
          console.error('QR decoder failed to load:', err);
          if (!cancelled) {
            setCameraError('The QR reader couldn’t load. Paste the code below instead.');
            setStatus('error');
            stopCamera();
          }
          return;
        }
      }

      const tick = async () => {
        if (cancelled || doneRef.current) return;
        const v = videoRef.current;
        if (v && v.readyState >= 2 && v.videoWidth > 0) {
          try {
            let text = null;
            if (detector) {
              const codes = await detector.detect(v);
              text = codes?.[0]?.rawValue || null;
            } else {
              const scale = Math.min(1, MAX_DECODE_WIDTH / v.videoWidth);
              const w = Math.round(v.videoWidth * scale);
              const h = Math.round(v.videoHeight * scale);
              const canvas = canvasRef.current;
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(v, 0, 0, w, h);
              const { data } = ctx.getImageData(0, 0, w, h);
              // Our codes are never inverted, so skip the costly inverted pass.
              const result = jsQR(data, w, h, { inversionAttempts: 'dontInvert' });
              text = result?.data || null;
            }
            if (text && !cancelled) {
              finish(text);
              return;
            }
          } catch (err) {
            // A native detector that throws once tends to keep throwing;
            // switch to jsQR rather than scanning nothing forever.
            if (detector) {
              console.warn('BarcodeDetector failed, falling back to jsQR:', err);
              detector = null;
              try {
                await loadJsQr();
              } catch {
                if (!cancelled) {
                  setCameraError('The QR reader couldn’t load. Paste the code below instead.');
                  setStatus('error');
                  stopCamera();
                }
                return;
              }
            }
          }
        }
        if (!cancelled) timer = setTimeout(tick, SCAN_INTERVAL_MS);
      };
      tick();
    };

    run();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      stopCamera();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraAvailable]);

  // ─── Dialog behaviour: Escape, focus trap, scroll lock, focus restore ────
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current?.();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = dialogRef.current.querySelectorAll(
        'button:not([disabled]), textarea, input, [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus();
      }
    };
  }, []);

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setPasteValue(text.trim());
    } catch {
      // Permission refused — they can still long-press and paste.
    }
  }

  function submitPaste(e) {
    e.preventDefault();
    const text = pasteValue.trim();
    if (text) finish(text);
  }

  const showVideo = status === 'starting' || status === 'scanning';

  // Portalled so no transformed/blurred ancestor can trap the fixed overlay.
  return createPortal(
    <div
      ref={dialogRef}
      className="pair-overlay pair-scanner"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-scanner-title"
    >
      <div className="pair-scanner-top">
        <h2 id="pair-scanner-title" className="pair-scanner-title">{title}</h2>
        <button
          ref={closeRef}
          type="button"
          className="btn btn-ghost pair-scanner-close"
          onClick={() => onCloseRef.current?.()}
        >
          Close
        </button>
      </div>

      <div className="pair-scanner-stage">
        {showVideo ? (
          <div className="pair-scanner-viewport">
            <video
              ref={videoRef}
              className="pair-scanner-video"
              playsInline
              muted
              autoPlay
              aria-label="Camera preview"
            />
            <div className="pair-scanner-frame" aria-hidden="true" />
            <p className="pair-scanner-status" role="status" aria-live="polite">
              {status === 'starting' ? 'Starting the camera…' : 'Point the camera at the QR code'}
            </p>
          </div>
        ) : (
          <div className="pair-scanner-message" role="alert">
            {status === 'unavailable' ? (
              <>
                <strong>The in-app scanner needs a secure (HTTPS) page.</strong>
                <span>
                  Open the phone’s own <strong>Camera</strong> app and point it at the QR code instead —
                  or paste the code below.
                </span>
              </>
            ) : (
              <span>{cameraError}</span>
            )}
          </div>
        )}
        <canvas ref={canvasRef} hidden />
      </div>

      <form className="pair-scanner-paste" onSubmit={submitPaste}>
        <label htmlFor="pair-scanner-textarea" className="pair-scanner-paste-label">
          Paste code instead
        </label>
        <textarea
          id="pair-scanner-textarea"
          className="pair-textarea"
          rows={2}
          value={pasteValue}
          onChange={(e) => setPasteValue(e.target.value)}
          placeholder="Paste a room code, link, or pairing code"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck="false"
        />
        <div className="pair-row">
          {canPaste && (
            <button type="button" className="btn btn-ghost" onClick={pasteFromClipboard}>
              Paste
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={!pasteValue.trim()}>
            Use this code
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}

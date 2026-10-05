import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Loaded on first use: the QR encoder is only needed once someone pairs, so it
// stays out of the bundle that has to load before first paint.
let qrLibPromise = null;
function loadQrLib() {
  if (!qrLibPromise) {
    qrLibPromise = import('qrcode')
      .then((mod) => mod.default ?? mod)
      .catch((err) => {
        qrLibPromise = null; // let a later render retry (e.g. after going back online)
        throw err;
      });
  }
  return qrLibPromise;
}

/**
 * A QR code rendered on this device.
 *
 * Always black modules on solid white with a quiet zone, in both themes:
 * many phone scanners can't read a colour-inverted code, so dark mode must
 * never touch it.
 *
 * Offline pairing codes are long, so they get the lowest error correction
 * (fewer, larger modules = easier to scan off a screen); short links get 'M'.
 */
export function QrCode({ value, size = 240, label, enlargeable = true }) {
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const triggerRef = useRef(null);
  const closeRef = useRef(null);

  useEffect(() => {
    if (!value) {
      setSvg('');
      return undefined;
    }
    let cancelled = false;
    setFailed(false);
    loadQrLib()
      .then((QRCode) =>
        QRCode.toString(value, {
          type: 'svg',
          errorCorrectionLevel: value.length > 150 ? 'L' : 'M',
          margin: 2, // plus the white padding around it — together a full quiet zone
          color: { dark: '#000000', light: '#ffffff' },
        })
      )
      .then((markup) => {
        if (!cancelled) setSvg(markup);
      })
      .catch((err) => {
        console.error('QR render failed:', err);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [value]);

  // While enlarged the overlay owns the keyboard and the screen.
  useEffect(() => {
    if (!enlarged) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setEnlarged(false);
      // Only one control inside — keep Tab from wandering behind the overlay.
      if (e.key === 'Tab') {
        e.preventDefault();
        closeRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      // Every way out (Escape, tap, Close) returns focus where it came from.
      triggerRef.current?.focus();
    };
  }, [enlarged]);

  const accessibleLabel = label || 'QR code';

  if (failed) {
    return (
      <div className="pair-qr pair-qr-failed" style={{ '--qr-size': `${size}px` }} role="note">
        Couldn’t draw the QR code here — use the code or link below instead.
      </div>
    );
  }

  const code = (
    <span
      className="pair-qr-svg"
      aria-hidden="true"
      // Trusted markup produced locally by the qrcode encoder.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );

  return (
    <>
      {enlargeable && svg ? (
        <button
          ref={triggerRef}
          type="button"
          className="pair-qr pair-qr-button"
          style={{ '--qr-size': `${size}px` }}
          onClick={() => setEnlarged(true)}
          aria-label={`${accessibleLabel}. Tap to enlarge.`}
        >
          {code}
        </button>
      ) : (
        <div
          className={`pair-qr${svg ? '' : ' is-loading'}`}
          style={{ '--qr-size': `${size}px` }}
          role="img"
          aria-label={svg ? accessibleLabel : 'Drawing QR code…'}
        >
          {code}
        </div>
      )}

      {/* Portalled so no transformed/blurred ancestor can trap the fixed overlay. */}
      {enlarged && createPortal(
        <div
          className="pair-overlay pair-qr-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={accessibleLabel}
          onClick={() => setEnlarged(false)}
        >
          <div className="pair-qr-overlay-code" aria-hidden="true">
            <span className="pair-qr-svg" dangerouslySetInnerHTML={{ __html: svg }} />
          </div>
          {label && <p className="pair-qr-overlay-label">{label}</p>}
          <button
            ref={closeRef}
            type="button"
            className="btn btn-ghost pair-overlay-close"
            onClick={() => setEnlarged(false)}
          >
            Close
          </button>
        </div>,
        document.body
      )}
    </>
  );
}

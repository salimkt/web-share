import { useEffect, useRef, useState } from 'react';

/**
 * Shows the address other devices should open to join this host.
 *
 * Only a real server knows its own LAN addresses, so this asks the server for
 * them. On a static host (the Pages build) the endpoint doesn't exist and the
 * panel simply stays hidden.
 */
export function ConnectPanel({ mode }) {
  const [info, setInfo] = useState(null);
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(true);
  const [enlarged, setEnlarged] = useState(false);

  const qrTriggerRef = useRef(null);
  const closeRef = useRef(null);

  useEffect(() => {
    if (mode !== 'server') {
      setInfo(null);
      return undefined;
    }

    let cancelled = false;

    const load = () =>
      fetch('/api/host-info')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!cancelled && data?.primary) setInfo(data);
        })
        .catch(() => {
          // Not served by our own server — nothing to show.
        });

    load();

    // The host's address changes if it joins another network (e.g. you start
    // the server, then connect to a phone's hotspot). Re-check so the address
    // and QR on screen are never stale.
    const timer = setInterval(load, 10000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [mode]);

  // While the overlay is up it owns the keyboard and the screen: Escape closes
  // it, and the page behind must not scroll away under the fullscreen code.
  useEffect(() => {
    if (!enlarged) return undefined;

    const onKeyDown = (e) => {
      if (e.key === 'Escape') setEnlarged(false);
    };
    document.addEventListener('keydown', onKeyDown);

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    closeRef.current?.focus();

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      // Runs on every way out — Escape, backdrop, Close — so the keyboard
      // always goes back where it came from rather than to the top of the page.
      // Doing this only in the Close handler missed Escape.
      qrTriggerRef.current?.focus();
    };
  }, [enlarged]);

  if (!info) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(info.primary);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard needs a secure context; the address is on screen anyway.
    }
  }

  function closeOverlay() {
    setEnlarged(false);
  }

  return (
    <section className={`connect-panel ${open ? 'open' : ''}`} aria-label="Connect another device">
      <button
        className="connect-panel-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="connect-panel-title">
          <span aria-hidden="true">📲</span> Connect another device
        </span>
        <span className="connect-panel-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="connect-panel-body">
          <div className="connect-panel-qr-wrap">
            <button
              ref={qrTriggerRef}
              type="button"
              className="connect-panel-qr-trigger"
              onClick={() => setEnlarged(true)}
              aria-label={`Enlarge the QR code for ${info.primary}`}
            >
              <span className="connect-panel-qr" aria-hidden="true">
                {/* Server-rendered SVG: keeps a QR library out of the bundle. */}
                <span dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
              </span>
            </button>
            <span className="connect-panel-qr-cta" aria-hidden="true">Tap to enlarge</span>
          </div>

          <div className="connect-panel-info">
            <p className="connect-panel-hint">
              Point the other device’s <strong>camera app</strong> at this code — it will
              offer to open the link. Or type the address in below manually.
            </p>
            <p className="connect-panel-hint connect-panel-req">
              Both devices have to be on the <strong>same WiFi network</strong>.
            </p>

            <button className="connect-panel-url" onClick={copy} title="Copy address">
              <code>{info.primary}</code>
              <span className="connect-panel-copy">{copied ? '✓ Copied' : 'Copy'}</span>
            </button>

            {info.urls.length > 1 && (
              <details className="connect-panel-alt">
                <summary>Other addresses ({info.urls.length - 1})</summary>
                <ul>
                  {info.urls
                    .filter((u) => u !== info.primary)
                    .map((u) => (
                      <li key={u}><code>{u}</code></li>
                    ))}
                </ul>
                <p>
                  Use whichever matches the network both devices are on.
                </p>
              </details>
            )}
          </div>
        </div>
      )}

      {enlarged && (
        <div
          className="qr-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`QR code to open ${info.primary}`}
          onClick={closeOverlay}
        >
          {/* Clicks anywhere dismiss, so the card stops its own from bubbling. */}
          <div className="qr-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-code" aria-hidden="true">
              <div dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
            </div>
            <p className="qr-modal-url">{info.primary}</p>
            <p className="qr-modal-note">
              Scan with the other device’s camera app, on the same WiFi.
            </p>
            <button
              ref={closeRef}
              type="button"
              className="qr-modal-close"
              onClick={closeOverlay}
              aria-label="Close the enlarged QR code"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

import { useMemo, useState } from 'react';
import '../styles/join-host.css';

const DEFAULT_PORT = '3001';

const EXAMPLE = '192.168.1.42:3001';

/**
 * Turn whatever the user pasted into an address we can navigate to.
 *
 * People paste from everywhere — a chat message, a QR scanner, the other
 * device's URL bar — so this accepts "192.168.1.42", "192.168.1.42:3001",
 * "http://192.168.1.42:3001/", a bare hostname, and tolerates whitespace,
 * a trailing slash and a wrapping <...> or quotes. Returns null for junk so
 * callers can refuse to navigate.
 */
export function normalizeHostAddress(raw) {
  let text = (raw || '').trim();
  // Mail clients and chat apps love wrapping links in <> or quotes.
  text = text.replace(/^[<"'(]+/, '').replace(/[>"')]+$/, '').trim();
  if (!text) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;

  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }

  // Anything else (ftp:, file:, javascript:) is not a WebShare host.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;

  // The URL parser happily accepts junk like "!!!" as a host name, so hold it
  // to what a LAN host can actually be: an IPv4/host label, or bracketed IPv6.
  const isIpv6 = url.hostname.startsWith('[') && url.hostname.endsWith(']');
  if (!isIpv6 && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(url.hostname)) {
    return null;
  }

  // The server defaults to 3001; https hosts are assumed to be on 443.
  if (!url.port && url.protocol === 'http:') url.port = DEFAULT_PORT;

  // Query and hash belong to whatever page they copied from, not to the host.
  const path = url.pathname && url.pathname !== '/' ? url.pathname : '';
  return `${url.origin}${path}`;
}

/**
 * Lets the receiving device join a host by pasting its address.
 *
 * Joining is just navigation: the host serves the whole app, so opening its
 * address is what puts both devices on one origin and one signaling server.
 */
export function JoinHost({ mode }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  // Clipboard reads need a secure context, and the host is plain http — so the
  // button only appears where the API actually exists, and a refused read is
  // swallowed rather than allowed to break the form.
  const [canPaste] = useState(
    () => typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function'
  );

  const trimmed = value.trim();
  const target = useMemo(() => normalizeHostAddress(value), [value]);
  const isSelf = !!target && target === window.location.origin;
  // Only flag typing as invalid once there's something to judge.
  const showInvalid = trimmed.length > 0 && !target;

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setValue(text.trim());
        setError('');
      }
    } catch {
      // Permission denied or insecure origin — the user can still type.
    }
  }

  function submit(event) {
    event.preventDefault();
    if (!target) {
      setError(`That doesn’t look like an address. Try ${EXAMPLE}`);
      return;
    }
    if (isSelf) {
      setError('You’re already on this host.');
      return;
    }
    window.location.href = target;
  }

  const errorText = error || (isSelf ? 'You’re already on this host.' : '');
  const invalid = showInvalid || !!errorText;

  return (
    <section className="join-host" aria-label="Join a host by address">
      <form onSubmit={submit} noValidate>
        <label className="join-host-label" htmlFor="join-host-input">
          <span aria-hidden="true">🔗</span> Join a host
        </label>
        <p className="join-host-hint" id="join-host-hint">
          {mode === 'local'
            ? 'In tab mode this browser only pairs its own tabs. Paste the address shown on the hosting device to leave tab mode and join that device instead.'
            : 'Paste another host’s address to leave this one and join that device instead.'}
        </p>

        <div className={`join-host-field${invalid ? ' is-invalid' : ''}`}>
          <input
            id="join-host-input"
            className="join-host-input"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck="false"
            placeholder={EXAMPLE}
            value={value}
            aria-invalid={invalid}
            aria-describedby={
              errorText ? 'join-host-error' : 'join-host-hint join-host-example'
            }
            onChange={(e) => {
              setValue(e.target.value);
              setError('');
            }}
          />
          {canPaste && (
            <button
              type="button"
              className="join-host-paste"
              onClick={pasteFromClipboard}
            >
              Paste
            </button>
          )}
        </div>

        <div className="join-host-row join-host-actions">
          <button className="btn btn-primary join-host-go" type="submit">
            Join this host
          </button>
        </div>

        {/* Show the real destination before navigating, so a typo is visible. */}
        {target && !errorText && (
          <p className="join-host-target">
            Opens <code>{target}</code>
          </p>
        )}

        {!target && (
          <p className="join-host-example" id="join-host-example">
            Example: <code>{EXAMPLE}</code> — shown under “Connect another device” on the host.
          </p>
        )}

        {errorText && (
          <p className="join-host-error" id="join-host-error" role="alert">
            {errorText}
          </p>
        )}
      </form>
    </section>
  );
}

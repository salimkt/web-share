import { useCallback, useRef, useState } from 'react';

const CHUNK_SIZE = 65536; // 64 KB per chunk

const ICE_SERVERS = [
  // Local STUN — works on LAN without internet
  { urls: 'stun:stun.l.google.com:19302' },
];

// Prefixed fallback for older WebKit builds (some iOS Safari versions).
// Modern browsers expose RTCPeerConnection unprefixed.
const PC = window.RTCPeerConnection || window.webkitRTCPeerConnection;

// Statuses that mean the transfer is over for good. Once a transfer reaches
// one, a later status change must not move it back out: whichever peer closes
// the data channel first fires an error on the other side, which otherwise
// clobbers an already-successful 'done' with 'failed'.
const TERMINAL_STATUSES = ['done', 'declined'];

// How long to wait for the data channel to open before calling it a failure.
// ICE on a busy network can be slow, so be patient before giving up.
const CONNECT_TIMEOUT_MS = 25000;

// How long the sender waits for the receiver to confirm it has every byte.
// Generous: a big file on slow WiFi can take a while to drain the buffer.
const ACK_TIMEOUT_MS = 60000;

// Fallback close on the receiver if the sender never closes after the ack.
const RECEIVER_CLOSE_FALLBACK_MS = 5000;

/**
 * Manages all WebRTC peer connections for file transfers.
 * One RTCPeerConnection per active transfer.
 */
export function useWebRTC({ emit, on }) {
  const [transfers, setTransfers] = useState([]);
  const pcsRef = useRef({}); // peerId → RTCPeerConnection
  const sendBufferRef = useRef({}); // transferId → { file, offset, channel }
  const receiveBufferRef = useRef({}); // transferId → { chunks, received, total, meta }
  const pendingCandidatesRef = useRef({}); // peerId → [ICE candidates buffered before remoteDescription]
  const candidateTypesRef = useRef({}); // peerId → Set of gathered candidate types
  const watchdogsRef = useRef({}); // transferId → timeout that fails a stuck connection

  // ─── Transfer State Helpers ──────────────────────────────────────────────

  const addTransfer = useCallback((transfer) => {
    setTransfers((prev) => [transfer, ...prev]);
  }, []);

  const updateTransfer = useCallback((id, updates) => {
    setTransfers((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t;
        // Ignore a status change that would undo a finished transfer.
        if (
          updates.status &&
          updates.status !== t.status &&
          TERMINAL_STATUSES.includes(t.status)
        ) {
          return t;
        }
        return { ...t, ...updates };
      })
    );
  }, []);

  // ─── WebRTC Connection Factory ───────────────────────────────────────────

  function createPeerConnection(peerId) {
    const pc = new PC({ iceServers: ICE_SERVERS });
    pcsRef.current[peerId] = pc;

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        // Send plain data, not the RTCIceCandidate object: structured clone
        // (used by the BroadcastChannel transport) rejects platform objects.
        emit('webrtc-ice', {
          targetId: peerId,
          candidate: candidate.toJSON ? candidate.toJSON() : candidate,
        });
        candidateTypesRef.current[peerId] ??= new Set();
        // "typ host" / "typ srflx" / "typ relay" — which kinds we managed to
        // gather says a lot about why a LAN connection did or didn't form.
        const kind = /typ (\w+)/.exec(candidate.candidate)?.[1];
        if (kind) candidateTypesRef.current[peerId].add(kind);
      }
    };

    // Without this a failed connection just hangs on "Connecting" forever.
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        failTransfersForPeer(
          peerId,
          'No direct route between the devices (ICE failed)'
        );
        closePeerConnection(peerId);
      }
    };

    return pc;
  }

  /** Mark every still-running transfer with this peer as failed. */
  function failTransfersForPeer(peerId, reason) {
    setTransfers((prev) =>
      prev.map((t) => {
        if (t.peerId !== peerId) return t;
        if (TERMINAL_STATUSES.includes(t.status) || t.status === 'failed') return t;
        return { ...t, status: 'failed', error: reason };
      })
    );
  }

  function closePeerConnection(peerId) {
    pcsRef.current[peerId]?.close();
    delete pcsRef.current[peerId];
    delete pendingCandidatesRef.current[peerId];
  }

  // Add any ICE candidates that arrived before setRemoteDescription, then clear
  // the buffer for that peer. Called right after a remote description is applied.
  async function flushPendingCandidates(peerId, pc) {
    const pending = pendingCandidatesRef.current[peerId];
    if (!pending || !pending.length) return;
    for (const candidate of pending) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Silently ignore — can happen on renegotiation
      }
    }
    delete pendingCandidatesRef.current[peerId];
  }

  // ─── Register Socket Listeners ───────────────────────────────────────────

  function registerListeners() {
    on('webrtc-offer', async ({ fromId, offer }) => {
      let pc = pcsRef.current[fromId];
      if (!pc) {
        pc = createPeerConnection(fromId);
        // Receiver-side: wait for data channel
        pc.ondatachannel = ({ channel }) => {
          setupReceiveChannel(channel, fromId);
        };
      }
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      // Remote description is set — apply any ICE candidates that raced ahead
      await flushPendingCandidates(fromId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      emit('webrtc-answer', { targetId: fromId, answer });
    });

    on('webrtc-answer', async ({ fromId, answer }) => {
      const pc = pcsRef.current[fromId];
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        // Remote description is set — apply any ICE candidates that raced ahead
        await flushPendingCandidates(fromId, pc);
      }
    });

    on('webrtc-ice', async ({ fromId, candidate }) => {
      if (!candidate) return;
      const pc = pcsRef.current[fromId];
      // Candidates can arrive before setRemoteDescription has run. Only add
      // immediately once the remote description exists; otherwise buffer the
      // candidate and flush it once the description is applied.
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
          // Silently ignore — can happen on renegotiation
        }
      } else {
        if (!pendingCandidatesRef.current[fromId]) {
          pendingCandidatesRef.current[fromId] = [];
        }
        pendingCandidatesRef.current[fromId].push(candidate);
      }
    });
  }

  // ─── Send Side ───────────────────────────────────────────────────────────

  async function sendFile(peerId, file) {
    const transferId = `${Date.now()}-${peerId}`;

    addTransfer({
      id: transferId,
      direction: 'send',
      filename: file.name,
      size: file.size,
      type: file.type,
      peerId,
      progress: 0,
      status: 'waiting', // waiting for accept
    });

    // Notify the receiver
    emit('send-request', {
      targetId: peerId,
      filename: file.name,
      size: file.size,
      type: file.type,
      transferId,
    });

    return transferId;
  }

  async function startSendingFile(peerId, file, transferId) {
    const pc = createPeerConnection(peerId);
    const channel = pc.createDataChannel('file-transfer', { ordered: true });

    // If the channel never opens, say why instead of sitting on "Waiting".
    // ICE can take a while on a busy network, so this is deliberately patient.
    watchdogsRef.current[transferId] = setTimeout(() => {
      const types = [...(candidateTypesRef.current[peerId] ?? [])];
      const detail = types.length
        ? `only ${types.join('/')} candidates gathered`
        : 'no ICE candidates gathered';
      failTransfersForPeer(peerId, `Connection timed out — ${detail}`);
      closePeerConnection(peerId);
    }, CONNECT_TIMEOUT_MS);

    // Send file metadata first, then chunks
    channel.onopen = () => {
      clearTimeout(watchdogsRef.current[transferId]);
      delete watchdogsRef.current[transferId];

      const meta = JSON.stringify({
        filename: file.name,
        size: file.size,
        type: file.type,
        transferId,
      });
      channel.send(meta);
      sendBufferRef.current[transferId] = { file, offset: 0, channel, peerId };
      updateTransfer(transferId, { status: 'sending', progress: 0 });
      sendNextChunk(transferId);
    };

    // The receiver acknowledges over the same channel once it has every byte.
    channel.onmessage = ({ data }) => {
      if (typeof data !== 'string') return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.t === 'ack' && message.transferId === transferId) finishSend(transferId);
    };

    channel.onerror = (e) => {
      console.error('DataChannel error (send):', e);
      updateTransfer(transferId, { status: 'failed' });
      closePeerConnection(peerId);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    emit('webrtc-offer', { targetId: peerId, offer });
  }

  /** The receiver has the whole file: report done and release the connection. */
  function finishSend(transferId) {
    const state = sendBufferRef.current[transferId];
    if (!state) return; // already finished (ack and timeout raced)
    clearTimeout(state.ackTimer);
    delete sendBufferRef.current[transferId];
    updateTransfer(transferId, { status: 'done', progress: 100 });

    // Capture the pc so a NEW transfer to the same peer started in the
    // meantime (which replaces pcsRef[peerId]) isn't torn down.
    const { peerId } = state;
    const pcToClose = pcsRef.current[peerId];
    setTimeout(() => {
      if (pcsRef.current[peerId] === pcToClose) closePeerConnection(peerId);
    }, 500);
  }

  function sendNextChunk(transferId) {
    const state = sendBufferRef.current[transferId];
    if (!state) return;
    const { file, channel, peerId } = state;

    // Respect DataChannel buffer to avoid overwhelming it
    if (channel.bufferedAmount > CHUNK_SIZE * 8) {
      channel.onbufferedamountlow = () => sendNextChunk(transferId);
      channel.bufferedAmountLowThreshold = CHUNK_SIZE * 4;
      return;
    }

    const start = state.offset;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    const slice = file.slice(start, end);

    const reader = new FileReader();
    reader.onload = (e) => {
      if (channel.readyState !== 'open') return;
      channel.send(e.target.result);
      state.offset = end;
      const progress = Math.round((end / file.size) * 100);
      updateTransfer(transferId, { progress });

      if (end < file.size) {
        sendNextChunk(transferId);
      } else {
        // Every chunk is queued — but queued is not delivered. Up to
        // ~CHUNK_SIZE * 8 can still be sitting in the send buffer, so don't
        // report done or close until the receiver confirms (finishSend).
        updateTransfer(transferId, { progress: 100 });
        state.ackTimer = setTimeout(() => {
          // No ack: a receiver running an older build never sends one. If the
          // buffer has fully drained the bytes did go out, so accept it;
          // otherwise the link died mid-transfer.
          if (channel.readyState === 'open' && channel.bufferedAmount === 0) {
            finishSend(transferId);
          } else {
            failTransfersForPeer(peerId, 'The receiver never confirmed it got the whole file');
            delete sendBufferRef.current[transferId];
            closePeerConnection(peerId);
          }
        }, ACK_TIMEOUT_MS);
      }
    };
    reader.readAsArrayBuffer(slice);
  }

  // ─── Receive Side ────────────────────────────────────────────────────────

  function setupReceiveChannel(channel, fromId) {
    let transferId = null;
    let meta = null;

    // Force binary chunks to arrive as ArrayBuffers. Some browsers
    // (Safari/Firefox) may default a data channel to 'blob', which makes
    // incoming chunks Blobs whose .byteLength is undefined → progress becomes
    // NaN and the transfer never completes. Must be set before onmessage.
    channel.binaryType = 'arraybuffer';

    channel.onmessage = ({ data }) => {
      // First message is JSON metadata
      if (typeof data === 'string') {
        try {
          meta = JSON.parse(data);
          transferId = meta.transferId;
          receiveBufferRef.current[transferId] = {
            chunks: [],
            received: 0,
            total: meta.size,
            channel,
          };
          updateTransfer(transferId, { status: 'receiving', progress: 0 });
        } catch {
          // Not JSON — shouldn't happen
        }
        return;
      }

      // Subsequent messages are binary chunks
      if (!transferId) return;
      const state = receiveBufferRef.current[transferId];
      if (!state) return;

      if (data instanceof ArrayBuffer) {
        appendChunk(transferId, fromId, meta, data);
      } else {
        // Defensive fallback: a chunk arrived as a Blob (or typed-array view)
        // despite requesting 'arraybuffer'. Convert to an ArrayBuffer so its
        // bytes are still counted. Chained on state.queue to preserve the
        // arrival order of chunks across the async conversion.
        state.queue = (state.queue || Promise.resolve()).then(async () => {
          let buffer = null;
          if (data && typeof data.arrayBuffer === 'function') {
            try {
              buffer = await data.arrayBuffer(); // Blob / File (modern)
            } catch {
              buffer = null;
            }
          } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
            // Older Safari lacking Blob.arrayBuffer(): fall back to FileReader.
            buffer = await new Promise((resolve) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => resolve(null);
              reader.readAsArrayBuffer(data);
            });
          } else if (ArrayBuffer.isView(data)) {
            buffer = data.buffer.slice(
              data.byteOffset,
              data.byteOffset + data.byteLength
            ); // typed-array view
          }
          if (buffer) appendChunk(transferId, fromId, meta, buffer);
        });
      }
    };

    channel.onerror = (e) => {
      console.error('DataChannel error (recv):', e);
      if (transferId) updateTransfer(transferId, { status: 'failed' });
    };
  }

  // Append one received binary chunk: count its bytes, update progress, and
  // finalize the download once the whole file has arrived.
  function appendChunk(transferId, fromId, meta, buffer) {
    const state = receiveBufferRef.current[transferId];
    if (!state) return;

    state.chunks.push(buffer);
    state.received += buffer.byteLength;
    const progress = Math.round((state.received / state.total) * 100);
    updateTransfer(transferId, { progress });

    if (state.received >= state.total) {
      // Reassemble and trigger download
      const blob = new Blob(state.chunks, { type: meta.type });
      triggerDownload(blob, meta.filename);
      updateTransfer(transferId, { status: 'done', progress: 100 });
      delete receiveBufferRef.current[transferId];

      // Tell the sender every byte arrived. It waits for this before calling
      // the transfer done or closing: on its side "last chunk handed to
      // send()" only means buffered, and closing then throws away whatever
      // hadn't been transmitted yet.
      try {
        if (state.channel?.readyState === 'open') {
          state.channel.send(JSON.stringify({ t: 'ack', transferId }));
        }
      } catch {
        // The sender falls back to its own timeout.
      }

      // The sender closes as soon as it sees the ack; this is only a fallback,
      // kept long enough that it can never cut the ack off in flight.
      // Guarded so a newer transfer to the same peer isn't closed.
      const pcToClose = pcsRef.current[fromId];
      setTimeout(() => {
        if (pcsRef.current[fromId] === pcToClose) closePeerConnection(fromId);
      }, RECEIVER_CLOSE_FALLBACK_MS);
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ─── Incoming Request Handler ────────────────────────────────────────────

  function handleIncomingAccepted(fromId, transferId, filename, size, type) {
    // Add to our transfer list as receiver before the WebRTC offer arrives
    addTransfer({
      id: transferId,
      direction: 'receive',
      filename,
      size,
      type,
      peerId: fromId,
      progress: 0,
      status: 'connecting',
    });
  }

  return {
    transfers,
    sendFile,
    startSendingFile,
    handleIncomingAccepted,
    registerListeners,
    updateTransfer,
  };
}

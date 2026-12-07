// Real-time client: opens an SSE stream to the backend and dispatches a global
// "moai:live-change" event whenever a v2 collection changes, so components can
// re-fetch and render live without polling or manual refresh.
//
// The server sends one `{"collection":"*"}` frame as a connect handshake. It is
// NOT a data change: treating it as one made the dashboard claim "SSE live" while
// zero real events ever arrived (QA KPI K-04). Handshake now only flips the
// connection status, and every real event carries a timestamp the UI can age.
let es = null;
let connected = false;
let lastEventAt = null;

export function initLiveStream() {
  if (typeof window === 'undefined') return;
  if (es) return;
  try {
    es = new EventSource('/api/stream');
    es.onmessage = (msg) => {
      connected = true;
      let payload = {};
      try { payload = JSON.parse(msg.data || '{}'); } catch { payload = {}; }

      if (!payload.collection || payload.collection === '*') {
        window.dispatchEvent(new CustomEvent('moai:live-status', { detail: { connected: true, handshake: true } }));
        return;
      }

      lastEventAt = payload.at || Date.now();
      window.dispatchEvent(new CustomEvent('moai:live-change', {
        detail: { collection: payload.collection, at: lastEventAt }
      }));
    };
    es.onopen = () => {
      connected = true;
      window.dispatchEvent(new CustomEvent('moai:live-status', { detail: { connected: true } }));
    };
    es.onerror = () => {
      // EventSource reconnects automatically; expose the drop so the UI can
      // fall back to its polling indicator instead of claiming "live".
      connected = false;
      window.dispatchEvent(new CustomEvent('moai:live-status', { detail: { connected: false } }));
    };
  } catch (err) {
    console.debug('[live] unable to open stream', err);
  }
}

export function isLiveConnected() {
  return connected;
}

/** Timestamp of the last *real* collection change received over SSE, or null. */
export function lastLiveEventAt() {
  return lastEventAt;
}

export function closeLiveStream() {
  if (es) { es.close(); es = null; }
  connected = false;
  lastEventAt = null;
}

// Fetch API client + real-time Server-Sent Events (/api/events) manager

export async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...opts });
  if (r.status === 401) {
    window.location.replace('/login');
    throw new Error('unauthorized');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(data.error || `Request failed (${r.status})`);
  }
  return data;
}

export function postJson(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function createEventStream(handlers = {}) {
  let es = null;
  let retryMs = 1000;
  let retryTimer = null;
  let watchdogTimer = null;
  let lastEventAt = 0;
  let stopped = false;

  function setStatus(open) {
    if (typeof handlers.onConnection === 'function') handlers.onConnection(open);
  }

  function startWatchdog() {
    clearInterval(watchdogTimer);
    watchdogTimer = setInterval(() => {
      if (stopped || document.hidden) return;
      if (!es || es.readyState === EventSource.CLOSED) {
        reconnect();
        return;
      }
      if (lastEventAt && Date.now() - lastEventAt > 32000) {
        reconnect();
      }
    }, 12000);
  }

  function connect() {
    if (stopped || typeof window.EventSource !== 'function') return;
    if (es) { try { es.close(); } catch (_) {} }
    clearTimeout(retryTimer);
    lastEventAt = Date.now();

    const vis = typeof document !== 'undefined' && document.hidden ? '0' : '1';
    es = new EventSource(`/api/events?visible=${vis}`);
    es.onopen = () => {
      retryMs = 1000;
      lastEventAt = Date.now();
      setStatus(true);
    };
    es.onerror = () => {
      setStatus(false);
      if (es) { try { es.close(); } catch (_) {} es = null; }
      if (!stopped) {
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 15000);
      }
    };

    es.addEventListener('ping', () => {
      lastEventAt = Date.now();
    });

    for (const type of ['message', 'chats', 'avatar', 'presence', 'calls', 'voip', 'updates', 'status', 'meta_ai_progress', 'meta_ai_done', 'meta_ai_error', 'meta_ai_sync']) {
      es.addEventListener(type, (ev) => {
        lastEventAt = Date.now();
        let payload = {};
        try { payload = JSON.parse(ev.data || '{}'); } catch (_) {}
        if (typeof handlers[type] === 'function') handlers[type](payload);
      });
    }
    startWatchdog();
  }

  function reconnect() {
    if (stopped) return;
    retryMs = 1000;
    connect();
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    clearInterval(watchdogTimer);
    if (es) { try { es.close(); } catch (_) {} es = null; }
    setStatus(false);
  }

  return { connect, reconnect, stop };
}

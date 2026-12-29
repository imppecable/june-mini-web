// June Chat Service Worker — True Background Web Push (works even when browser is closed),
// native Android & Desktop notifications with sound, vibration, monochrome /badge-96.png,
// click-to-open-chat navigation, and 0 ms Stale-While-Revalidate avatar CacheStorage.

const AVATAR_CACHE = 'june-avatars-v1';
const AVATAR_CACHE_MAX = 450;
const AVATAR_REVALIDATE_MIN_MS = 30 * 60 * 1000;
const lastAvatarRevalidated = new Map();

function canonicalAvatarKey(url) {
  const jid = url.searchParams.get('jid') || '';
  if (!jid) return null;
  const size = url.searchParams.get('size');
  const qs = size ? `?jid=${encodeURIComponent(jid)}&size=${encodeURIComponent(size)}` : `?jid=${encodeURIComponent(jid)}`;
  return new Request(`${url.origin}/api/avatar${qs}`, { method: 'GET' });
}

async function trimAvatarCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= AVATAR_CACHE_MAX) return;
    const drop = keys.length - AVATAR_CACHE_MAX;
    for (let i = 0; i < drop; i++) {
      await cache.delete(keys[i]);
    }
  } catch (_) {}
}

async function revalidateAvatar(cache, cacheKey, cachedResp) {
  const urlKey = cacheKey.url;
  const now = Date.now();
  const prev = lastAvatarRevalidated.get(urlKey) || 0;
  if (now - prev < AVATAR_REVALIDATE_MIN_MS) return;
  lastAvatarRevalidated.set(urlKey, now);
  try {
    const headers = new Headers();
    const etag = cachedResp?.headers?.get('etag');
    if (etag) headers.set('If-None-Match', etag);
    const net = await fetch(new Request(urlKey, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-cache',
      headers,
    }));
    if (net.status === 200) {
      await cache.put(cacheKey, net.clone());
      await trimAvatarCache(cache);
    } else if (net.status === 404) {
      await cache.delete(cacheKey);
    }
  } catch (_) {}
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((n) => n.startsWith('june-avatars-') && n !== AVATAR_CACHE)
          .map((n) => caches.delete(n))
      );
    } catch (_) {}
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'CLEAR_AVATAR_CACHE') {
    lastAvatarRevalidated.clear();
    event.waitUntil(caches.delete(AVATAR_CACHE).catch(() => {}));
  } else if (data.type === 'INVALIDATE_AVATAR' && data.jid) {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(AVATAR_CACHE);
        const keyUrl = `${self.location.origin}/api/avatar?jid=${encodeURIComponent(data.jid)}`;
        lastAvatarRevalidated.delete(keyUrl);
        await cache.delete(new Request(keyUrl, { method: 'GET' }));
      } catch (_) {}
    })());
  } else if (data.type === 'DISMISS_NOTIFICATIONS') {
    event.waitUntil(dismissMatchingNotifications({ jid: data.jid, tag: data.tag, jids: data.jids }));
  }
});

async function dismissMatchingNotifications({ jid = '', tag = '', jids = null } = {}) {
  try {
    const all = await self.registration.getNotifications();
    const jidSet = Array.isArray(jids) && jids.length ? new Set(jids.map(String)) : null;
    for (const n of all) {
      const nTag = String(n.tag || '');
      const nJid = String(n.data?.jid || '');
      if (tag && nTag === tag) {
        n.close();
        continue;
      }
      if (jid && (nJid === jid || nTag === `june-msg-${jid}` || nTag === `june-status-${jid}`)) {
        n.close();
        continue;
      }
      if (jidSet && (jidSet.has(nJid) || (nTag.startsWith('june-msg-') && jidSet.has(nTag.slice(9))))) {
        n.close();
      }
    }
  } catch (_) {}
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin || url.pathname !== '/api/avatar') return;

  const cacheKey = canonicalAvatarKey(url);
  if (!cacheKey) return;
  const forceFresh = url.searchParams.has('v') || url.searchParams.has('refresh');

  event.respondWith((async () => {
    let cache;
    try {
      cache = await caches.open(AVATAR_CACHE);
    } catch (_) {
      return fetch(req);
    }

    if (forceFresh) {
      try {
        const net = await fetch(req);
        if (net.status === 200) {
          lastAvatarRevalidated.set(cacheKey.url, Date.now());
          event.waitUntil(cache.put(cacheKey, net.clone()).then(() => trimAvatarCache(cache)).catch(() => {}));
        } else if (net.status === 404) {
          event.waitUntil(cache.delete(cacheKey).catch(() => {}));
        }
        return net;
      } catch (_) {
        const fallback = await cache.match(cacheKey);
        if (fallback) return fallback;
        return new Response('no avatar', { status: 404 });
      }
    }

    const cached = await cache.match(cacheKey);
    if (cached) {
      event.waitUntil(revalidateAvatar(cache, cacheKey, cached));
      return cached;
    }

    try {
      const net = await fetch(req);
      if (net.status === 200) {
        lastAvatarRevalidated.set(cacheKey.url, Date.now());
        event.waitUntil(cache.put(cacheKey, net.clone()).then(() => trimAvatarCache(cache)).catch(() => {}));
      }
      return net;
    } catch (_) {
      return new Response('no avatar', { status: 404 });
    }
  })());
});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload = {};
    try {
      payload = event.data ? event.data.json() : {};
    } catch (_) {
      try {
        payload = { title: 'June Chat', body: event.data?.text?.() || 'New notification' };
      } catch (_) {
        payload = { title: 'June Chat', body: 'New notification' };
      }
    }

    const tag = payload.tag ? String(payload.tag) : undefined;
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};

    // Auto-dismiss read/viewed notifications from the OS tray (e.g. read on primary phone)
    if (payload.action === 'dismiss') {
      await dismissMatchingNotifications({ jid: data.jid || '', tag: tag || '' });
      return;
    }

    const title = String(payload.title || 'June Chat');
    const body = String(payload.body || 'New message');
    const isTest = Boolean(tag && tag.startsWith('june-push-test'));
    const isCall = Boolean(payload.isCall);
    const isEdit = Boolean(payload.isEdit);
    const isSilent = Boolean(payload.silent || isEdit);

    // Skip duplicate OS push if user already has a focused visible June Chat tab open (except test pushes)
    if (!isTest) {
      try {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const hasFocusedChat = clients.some((c) => c.url && c.url.includes('/chat') && c.visibilityState === 'visible' && c.focused);
        if (hasFocusedChat) return;
      } catch (_) {}
    }

    const opts = {
      body,
      icon: payload.icon || '/icon-192.png',
      badge: payload.badge || '/badge-96.png',
      timestamp: Date.now(),
      silent: isSilent,
      data,
    };
    if (!isSilent) {
      opts.vibrate = isCall ? [300, 120, 300, 120, 300] : [200, 80, 200];
    }
    if (tag) {
      opts.tag = tag;
      opts.renotify = !isSilent;
    }
    if (isCall) {
      opts.requireInteraction = true;
      opts.actions = [{ action: 'open', title: 'Open call' }];
    }

    try {
      await self.registration.showNotification(title, opts);
    } catch (_) {
      await self.registration.showNotification(title, {
        body,
        icon: '/icon-192.png',
        badge: '/badge-96.png',
        silent: isSilent,
        ...(tag ? { tag } : {}),
        data,
      });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification?.data || {};
  event.notification.close();
  event.waitUntil((async () => {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const chatClient = allClients.find((c) => c.url && c.url.includes('/chat')) || allClients[0];
    if (chatClient) {
      try { await chatClient.focus(); } catch (_) {}
      try {
        chatClient.postMessage({
          type: 'june-open-chat',
          jid: data.jid || '',
          name: data.name || '',
          isGroup: !!data.isGroup,
          tab: data.tab || '',
        });
      } catch (_) {}
      return;
    }
    if (self.clients.openWindow) {
      const qs = new URLSearchParams();
      if (data.jid) qs.set('openJid', data.jid);
      if (data.name) qs.set('openName', data.name);
      if (data.isGroup) qs.set('openGroup', '1');
      if (data.tab) qs.set('openTab', data.tab);
      const q = qs.toString();
      await self.clients.openWindow(q ? `/chat?${q}` : '/chat');
    }
  })());
});

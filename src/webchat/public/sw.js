// June Chat Service Worker — True Background Web Push (works even when browser is closed),
// native Android & Desktop notifications with sound, vibration, monochrome /badge-96.png,
// and click-to-open-chat navigation without caching stale assets.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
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

    const title = String(payload.title || 'June Chat');
    const body = String(payload.body || 'New message');
    const tag = payload.tag ? String(payload.tag) : undefined;
    const isTest = Boolean(tag && tag.startsWith('june-push-test'));
    const isCall = Boolean(payload.isCall);
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};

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
      silent: false,
      vibrate: isCall ? [300, 120, 300, 120, 300] : [200, 80, 200],
      data,
    };
    if (tag) {
      opts.tag = tag;
      opts.renotify = true;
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

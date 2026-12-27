// June Chat Service Worker — enables native Android & Desktop notifications with sound,
// vibration, and click-to-open-chat navigation without caching stale assets.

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
      await self.clients.openWindow('/chat');
    }
  })());
});

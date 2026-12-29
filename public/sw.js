// Shows calls while the app is closed. Nothing is stored here: the app always loads fresh from the server.
addEventListener('install', () => skipWaiting());
addEventListener('activate', (e) => e.waitUntil(clients.claim()));
const isApple = /iPhone|iPad|Macintosh.*Safari/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent);

addEventListener('push', (e) => e.waitUntil((async () => {
  const { kind, callId, title, body, answer, decline } = e.data.json();
  if (kind === 'call' && !isApple) { // the app is open in front and rings by itself. Apple wants every message shown.
    const open = await clients.matchAll({ type: 'window' });
    if (open.some((c) => c.visibilityState === 'visible')) return;
  }
  const ringing = kind === 'call';
  await registration.showNotification(title, {
    body, icon: '/icon-192.png', tag: callId ?? kind, renotify: true, data: { kind, callId }, requireInteraction: ringing,
    ...(ringing && { vibrate: [600, 300, 600, 300, 600, 300, 600], actions: [{ action: 'answer', title: answer }, { action: 'decline', title: decline }] }),
  });
})()));

addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { callId } = e.notification.data ?? {};
  if (e.action === 'decline') return e.waitUntil(fetch(`/api/calls/${callId}/end`, { method: 'POST' }));
  e.waitUntil((async () => {
    const [open] = await clients.matchAll({ type: 'window' });
    if (open) return open.focus();
    return clients.openWindow('/');
  })());
});

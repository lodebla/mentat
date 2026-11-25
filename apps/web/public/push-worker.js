// V08: the service worker that shows a review reminder pushed by the instance and opens Mentat when it is clicked. Receiving or opening
// the notification is never study: it only opens the app.
self.addEventListener('push', (event) => {
  let reminder = { title: 'Mentat', body: '', url: null };
  try {
    reminder = { ...reminder, ...event.data.json() };
  } catch {
    // A payload that is not the instance's JSON still shows the generic notification.
  }
  event.waitUntil(self.registration.showNotification(reminder.title, { body: reminder.body, data: { url: reminder.url } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin);
  // Only an address of this instance is opened.
  event.waitUntil(self.clients.openWindow(target.origin === self.location.origin ? target.href : '/'));
});

'use strict';

self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('办公消息', {
    body: '有新的协作消息，请登录查看。',
    tag: 'office-writing',
    data: '/#/writing',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/#/writing'));
});

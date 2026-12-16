'use strict';

self.addEventListener('push', event => {
  const review = event.data?.text() === 'review';
  event.waitUntil(self.registration.showNotification('办公消息', {
    body: review ? '有到期或逾期的整改任务，请登录审查工作台查看。' : '有新的协作消息，请登录查看。',
    tag: review ? 'office-review' : 'office-writing',
    data: review ? '/#/reviewdesk' : '/#/writing',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data === '/#/reviewdesk' ? '/#/reviewdesk' : '/#/writing'));
});

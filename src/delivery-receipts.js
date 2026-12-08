import { WAMessageStatus } from '@whiskeysockets/baileys';

const receiptStatuses = new Map([
  [WAMessageStatus.DELIVERY_ACK, 'delivered'],
  [WAMessageStatus.READ, 'read'],
  [WAMessageStatus.PLAYED, 'read'],
  [WAMessageStatus.ERROR, 'failed'],
]);

export function watchDeliveryReceipts(events, onStatus) {
  function report(key, status) {
    if (!key?.fromMe || !key.id) return;
    const deliveryStatus = receiptStatuses.get(status);
    if (deliveryStatus) onStatus(key.id, deliveryStatus);
  }

  events.on('messages.update', (updates) => {
    for (const { key, update } of updates) report(key, update.status);
  });
  // Baileys can merge a buffered receipt into the corresponding message upsert.
  events.on('messages.upsert', ({ messages }) => {
    for (const { key, status } of messages) report(key, status);
  });
}

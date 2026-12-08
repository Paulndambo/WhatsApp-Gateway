import { join } from 'node:path';
import { ApiError } from './errors.js';
import { createWhatsApp } from './whatsapp.js';

export function createInstances({ store, dataDir, logger, connectWhatsApp = createWhatsApp }) {
  const connections = new Map();
  const starting = new Map();
  const failed = new Set();
  let closing = false;

  function connect(instance) {
    if (closing) {
      throw new ApiError(503, 'whatsapp_unavailable', 'The gateway is shutting down.');
    }
    const pending = starting.get(instance.id);
    if (pending) return pending;

    const previous = connections.get(instance.id);
    if (previous?.active) return;

    const start = open(instance, previous).finally(() => starting.delete(instance.id));
    starting.set(instance.id, start);
    return start;
  }

  async function open(instance, previous) {
    const instanceLogger = logger.child({ instanceId: instance.id });
    try {
      let authId = instance.authId;
      if (previous) {
        const relink = previous.status === 'relink_required';
        connections.delete(instance.id);
        await previous.close();
        if (relink) authId = store.replaceAuth(instance.id);
      }

      const connection = await connectWhatsApp({
        sessionDb: join(dataDir, 'whatsapp-instances', `${authId}.sqlite`),
        logger: instanceLogger,
        onConnected: () => {
          try {
            store.markPaired(instance.id, authId);
          } catch (error) {
            instanceLogger.error({ errorName: error.name }, 'Could not record the linked WhatsApp instance');
          }
        },
        onMessageStatus: (messageId, status) => {
          try {
            store.updateDelivery(instance.id, authId, messageId, status);
          } catch (error) {
            instanceLogger.error({ errorName: error.name, messageId }, 'Could not record the WhatsApp message status');
          }
        },
      });
      failed.delete(instance.id);
      connections.set(instance.id, connection);
      if (!closing) connection.start();
    } catch (error) {
      failed.add(instance.id);
      instanceLogger.error({ errorName: error.name, code: error.code }, 'Could not open the WhatsApp instance');
      throw new ApiError(503, 'whatsapp_unavailable', 'The WhatsApp session could not be opened.', { cause: error });
    }
  }

  return {
    connect,
    restore() {
      void Promise.allSettled(store.pairedInstances().map(connect));
    },
    describe(instance) {
      const { id, name, paired } = instance;
      const connection = connections.get(id);
      let status = paired ? 'disconnected' : 'unpaired';
      if (starting.has(id)) status = 'connecting';
      else if (connection) status = connection.status;
      else if (failed.has(id)) status = 'session_error';
      return { id, name, status };
    },
    pairingCode: (id) => connections.get(id)?.pairingCode,
    async sendMessage(id, number, content, fileName) {
      const connection = connections.get(id);
      if (!connection || closing) {
        throw new ApiError(503, 'whatsapp_unavailable', 'Connect this instance in the dashboard before sending.');
      }
      let messageId;
      try {
        messageId = await connection.sendMessage(number, content, (preparedId) => {
          store.trackMessage(id, preparedId, {
            recipient: `+${number}`,
            kind: content.image ? 'image' : content.document ? 'document' : 'text',
            text: content.text ?? content.caption ?? null,
            fileName: fileName ?? null,
          });
          messageId = preparedId;
        });
      } catch (error) {
        if (messageId && error.code === 'send_outcome_unknown') {
          store.finishMessage(id, messageId, 'unknown');
          error.messageId = messageId;
        }
        throw error;
      }
      store.finishMessage(id, messageId, 'submitted');
      return messageId;
    },
    async close() {
      closing = true;
      await Promise.allSettled(starting.values());
      const results = await Promise.allSettled(Array.from(connections.values(), (connection) => connection.close()));
      connections.clear();
      if (results.some(({ status }) => status === 'rejected')) throw new Error('Could not close all WhatsApp sessions');
    },
  };
}

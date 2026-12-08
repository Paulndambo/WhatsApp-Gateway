import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import makeWASocket, { DisconnectReason, defaultReconnectPolicy, generateMessageIDV2, useSqliteAuthState } from '@whiskeysockets/baileys';
import { watchDeliveryReceipts } from './delivery-receipts.js';
import { ApiError } from './errors.js';

export async function createWhatsApp({ sessionDb, logger, onConnected, onMessageStatus }) {
  await mkdir(dirname(sessionDb), { recursive: true, mode: 0o700 });
  const auth = await useSqliteAuthState({ dbPath: sessionDb });
  let reconnecting = true;
  let socket;
  try {
    socket = makeWASocket({
      auth: auth.state,
      autoConnect: false,
      reconnect: (context) => {
        const delay = context.statusCode === DisconnectReason.badSession ? false : defaultReconnectPolicy(context);
        reconnecting = delay !== false;
        return delay;
      },
      logger: logger.child({}, { level: 'silent' }),
      markOnlineOnConnect: false,
      defaultQueryTimeoutMs: 15000,
    });
  } catch (error) {
    auth.close();
    throw error;
  }

  let status = 'connecting';
  let pairingCode;
  let lastSave = Promise.resolve();
  let destroyPromise;
  function destroySocket() {
    destroyPromise ??= socket.destroy();
    return destroyPromise;
  }

  socket.ev.on('creds.update', () => {
    lastSave = auth.saveCreds().catch((error) => {
      logger.error({ errorName: error.name, code: error.code }, 'Could not save the WhatsApp session. Check the session database and restart.');
      status = 'session_error';
      pairingCode = undefined;
      reconnecting = false;
      void destroySocket().catch(() => logger.error('Could not close the WhatsApp connection'));
    });
  });

  socket.ev.on('connection.update', ({ connection, lastDisconnect, qr, isNewLogin }) => {
    if (status === 'stopping' || status === 'session_error') return;

    if (qr) {
      status = 'awaiting_pairing';
      pairingCode = qr;
    } else if (connection === 'connecting' || isNewLogin) {
      status = 'connecting';
      pairingCode = undefined;
    } else if (connection === 'open') {
      status = 'connected';
      reconnecting = false;
      pairingCode = undefined;
      onConnected();
      logger.info('WhatsApp is connected');
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      pairingCode = undefined;
      const relink = code === DisconnectReason.loggedOut || code === DisconnectReason.badSession;
      status = relink ? 'relink_required' : 'disconnected';
      logger.info({ status, code }, 'WhatsApp connection closed');
    }
  });
  watchDeliveryReceipts(socket.ev, onMessageStatus);

  return {
    get status() {
      if (status === 'disconnected' && reconnecting) return 'connecting';
      return status;
    },
    get pairingCode() {
      return pairingCode;
    },
    get active() {
      return reconnecting || status === 'connected' || status === 'awaiting_pairing' || status === 'connecting';
    },
    start() {
      void socket.connect().catch(() => {
        reconnecting = false;
      });
    },
    async sendMessage(number, content, beforeSend) {
      requireConnection();
      let recipients;
      try {
        recipients = await socket.onWhatsApp(number);
      } catch (error) {
        requireConnection();
        throw new ApiError(502, 'lookup_failed', 'WhatsApp could not verify the recipient.', { cause: error });
      }
      requireConnection();
      if (!recipients) {
        throw new ApiError(502, 'lookup_failed', 'WhatsApp could not verify the recipient.');
      }
      const recipient = recipients.find(({ exists, jid }) => exists && jid);
      if (!recipient) {
        throw new ApiError(422, 'recipient_unavailable', 'This phone number is not registered on WhatsApp.');
      }

      const messageId = generateMessageIDV2(socket.user?.id);
      beforeSend(messageId);
      try {
        const message = await socket.sendMessage(recipient.jid, content, {
          messageId,
          getUrlInfo: undefined,
          mediaUploadTimeoutMs: 30000,
        });
        if (message?.key.id === messageId) return messageId;
      } catch (error) {
        throw new ApiError(502, 'send_outcome_unknown', 'WhatsApp did not confirm submission.', { cause: error });
      }
      throw new ApiError(502, 'send_outcome_unknown', 'WhatsApp did not confirm submission.');
    },
    async close() {
      status = 'stopping';
      try {
        await destroySocket();
        await lastSave;
      } finally {
        auth.close();
      }
    },
  };

  function requireConnection() {
    if (status !== 'connected') {
      throw new ApiError(503, 'whatsapp_unavailable', 'The WhatsApp sender is currently unavailable.');
    }
  }
}

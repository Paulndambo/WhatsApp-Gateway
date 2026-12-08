import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

function digest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function newToken() {
  return randomBytes(32).toString('hex');
}

export function openStore(path) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS instances (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
      api_key_hash TEXT NOT NULL UNIQUE, auth_id TEXT NOT NULL UNIQUE, paired INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS message_delivery (
      instance_id TEXT NOT NULL REFERENCES instances(id), message_id TEXT NOT NULL,
      auth_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, delivery_confirmed_at TEXT, details TEXT,
      PRIMARY KEY (instance_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS instance_webhooks (
      instance_id TEXT PRIMARY KEY REFERENCES instances(id), url TEXT NOT NULL, secret TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_outbox (
      id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instance_webhooks(instance_id) ON DELETE CASCADE,
      payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS instances_owner ON instances(owner_id);
    CREATE INDEX IF NOT EXISTS sessions_expiration ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS message_delivery_instance ON message_delivery(instance_id);
    CREATE INDEX IF NOT EXISTS webhook_outbox_due ON webhook_outbox(next_attempt_at);
    CREATE INDEX IF NOT EXISTS webhook_outbox_instance ON webhook_outbox(instance_id);
  `);
  if (!db.pragma('table_info(message_delivery)').some(({ name }) => name === 'details')) {
    db.exec('ALTER TABLE message_delivery ADD COLUMN details TEXT');
  }

  const userByEmail = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?');
  const userBySession = db.prepare(`
    SELECT users.id, users.email FROM users JOIN sessions ON sessions.user_id = users.id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `);
  const instanceFields = 'id, name, auth_id AS authId, paired';
  const ownedInstance = db.prepare(`SELECT ${instanceFields} FROM instances WHERE id = ? AND owner_id = ?`);
  const trackMessage = db.prepare(`
    INSERT INTO message_delivery (instance_id, auth_id, message_id, status, updated_at, details)
    SELECT id, auth_id, ?, 'pending', ?, ? FROM instances WHERE id = ?
  `);
  const finishMessage = db.prepare(`
    UPDATE message_delivery SET status = ?, updated_at = ?
    WHERE instance_id = ? AND message_id = ? AND status = 'pending'
  `);
  const updateDelivery = db.prepare(`
    UPDATE message_delivery
    SET status = @status, updated_at = @time,
      delivery_confirmed_at = CASE WHEN @status IN ('delivered', 'read')
        THEN COALESCE(delivery_confirmed_at, @time) ELSE delivery_confirmed_at END
    WHERE instance_id = @instanceId AND auth_id = @authId AND message_id = @messageId
      AND status <> @status AND status <> 'read'
      AND (status <> 'delivered' OR @status = 'read')
  `);
  const messageDelivery = db.prepare(`
    SELECT instance_id AS instanceId, message_id AS messageId, status,
      updated_at AS updatedAt, delivery_confirmed_at AS deliveryConfirmedAt
    FROM message_delivery WHERE instance_id = ? AND message_id = ?
  `);
  const messageHistory = db.prepare(`
    SELECT rowid AS cursor, message_id AS messageId, status, updated_at AS updatedAt,
      delivery_confirmed_at AS deliveryConfirmedAt, details
    FROM message_delivery WHERE instance_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?
  `);
  const queueWebhook = db.prepare(`
    INSERT INTO webhook_outbox (id, instance_id, payload, next_attempt_at)
    SELECT ?, instance_id, ?, ? FROM instance_webhooks WHERE instance_id = ?
  `);
  const applyDelivery = db.transaction((instanceId, authId, messageId, status) => {
    const time = new Date();
    const timestamp = time.toISOString();
    const confirmsDelivery = status === 'delivered' || status === 'read';
    const previous = confirmsDelivery && messageDelivery.get(instanceId, messageId);
    const { changes } = updateDelivery.run({ instanceId, authId, messageId, status, time: timestamp });
    if (!changes || !confirmsDelivery || previous?.deliveryConfirmedAt) return;

    const id = randomUUID();
    const payload = JSON.stringify({
      id,
      type: 'message.delivered',
      createdAt: timestamp,
      data: { instanceId, messageId, deliveryConfirmedAt: timestamp },
    });
    queueWebhook.run(id, payload, time.getTime(), instanceId);
  });
  const readWebhook = db.prepare('SELECT url FROM instance_webhooks WHERE instance_id = ?');
  const readWebhookSecret = db.prepare('SELECT secret FROM instance_webhooks WHERE instance_id = ?');
  const ownedInstances = db.prepare(`
    SELECT ${instanceFields}, instance_webhooks.url AS webhookUrl
    FROM instances LEFT JOIN instance_webhooks ON instances.id = instance_webhooks.instance_id
    WHERE owner_id = ? ORDER BY instances.rowid DESC
  `);
  const replaceWebhook = db.transaction((instanceId, url, secret) => {
    db.prepare('DELETE FROM webhook_outbox WHERE instance_id = ?').run(instanceId);
    db.prepare(`
      INSERT INTO instance_webhooks (instance_id, url, secret) VALUES (?, ?, ?)
      ON CONFLICT(instance_id) DO UPDATE SET url = excluded.url, secret = excluded.secret
    `).run(instanceId, url, secret);
  });
  const pendingWebhooks = db.prepare(`
    SELECT webhook_outbox.id, webhook_outbox.instance_id AS instanceId, attempts, payload, url, secret
    FROM webhook_outbox JOIN instance_webhooks ON webhook_outbox.instance_id = instance_webhooks.instance_id
    WHERE next_attempt_at <= ? ORDER BY next_attempt_at, webhook_outbox.rowid LIMIT ?
  `);
  const retryWebhook = db.prepare('UPDATE webhook_outbox SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?');
  const completeWebhook = db.prepare('DELETE FROM webhook_outbox WHERE id = ?');
  const storeSession = db.transaction((tokenHash, userId, expiresAt, oldTokenHash) => {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR token_hash = ?').run(Date.now(), oldTokenHash);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(tokenHash, userId, expiresAt);
  });

  return {
    createUser(email, passwordHash) {
      const id = randomUUID();
      const result = db.prepare(`
        INSERT INTO users VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING
      `).run(id, email, passwordHash);
      return result.changes ? { id, email } : null;
    },
    userByEmail: (email) => userByEmail.get(email),
    createSession(userId, maxAge, oldToken) {
      const token = newToken();
      storeSession(digest(token), userId, Date.now() + maxAge, oldToken ? digest(oldToken) : null);
      return token;
    },
    userBySession: (token) => token && userBySession.get(digest(token), Date.now()),
    deleteSession(token) {
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(digest(token));
    },
    createInstance(ownerId, name) {
      const id = randomUUID();
      const apiKey = newToken();
      db.prepare('INSERT INTO instances (id, owner_id, name, api_key_hash, auth_id) VALUES (?, ?, ?, ?, ?)')
        .run(id, ownerId, name, digest(apiKey), randomUUID());
      return { id, name, apiKey };
    },
    ownedInstance: (id, ownerId) => ownedInstance.get(id, ownerId),
    ownedInstances: (ownerId) => ownedInstances.all(ownerId),
    pairedInstances: () => db.prepare(`SELECT ${instanceFields} FROM instances WHERE paired = 1`).all(),
    instanceByKey: (token) => db.prepare(`SELECT ${instanceFields} FROM instances WHERE api_key_hash = ?`).get(digest(token)),
    trackMessage(instanceId, messageId, details) {
      const createdAt = new Date().toISOString();
      const metadata = details ? JSON.stringify({ ...details, createdAt }) : null;
      const result = trackMessage.run(messageId, createdAt, metadata, instanceId);
      if (!result.changes) throw new Error('Cannot track a message for a missing instance');
    },
    finishMessage(instanceId, messageId, status) {
      finishMessage.run(status, new Date().toISOString(), instanceId, messageId);
    },
    updateDelivery: applyDelivery,
    messageDelivery: (instanceId, messageId) => messageDelivery.get(instanceId, messageId),
    messageHistory(instanceId, before) {
      const pageSize = 25;
      const rows = messageHistory.all(instanceId, before, pageSize + 1);
      const nextCursor = rows.length > pageSize ? rows[pageSize - 1].cursor : null;
      const messages = rows.slice(0, pageSize).map(({ cursor, details, ...message }) => (
        { ...message, details: details ? JSON.parse(details) : null }
      ));
      return { messages, nextCursor };
    },
    readWebhook: (instanceId) => readWebhook.get(instanceId),
    readWebhookSecret: (instanceId) => readWebhookSecret.get(instanceId)?.secret,
    replaceWebhook(instanceId, url) {
      const secret = newToken();
      replaceWebhook(instanceId, url, secret);
      return { url, secret };
    },
    deleteWebhook(instanceId) {
      db.prepare('DELETE FROM instance_webhooks WHERE instance_id = ?').run(instanceId);
    },
    pendingWebhooks: (now, limit) => pendingWebhooks.all(now, limit),
    retryWebhook: (id, nextAttemptAt) => retryWebhook.run(nextAttemptAt, id),
    completeWebhook: (id) => completeWebhook.run(id),
    rotateKey(id, ownerId) {
      const apiKey = newToken();
      const result = db.prepare('UPDATE instances SET api_key_hash = ? WHERE id = ? AND owner_id = ?')
        .run(digest(apiKey), id, ownerId);
      return result.changes ? apiKey : null;
    },
    markPaired(id, authId) {
      db.prepare('UPDATE instances SET paired = 1 WHERE id = ? AND auth_id = ?').run(id, authId);
    },
    replaceAuth(id) {
      const authId = randomUUID();
      db.prepare('UPDATE instances SET auth_id = ?, paired = 0 WHERE id = ?').run(authId, id);
      return authId;
    },
    close: () => db.close(),
  };
}

import { fileURLToPath } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import QRCode from 'qrcode';
import { attachmentContent, parseAttachment } from './attachments.js';
import { ApiError } from './errors.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { webhookUrl } from './webhooks.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const tokenPattern = '[a-f0-9]{64}';
const bearerPattern = new RegExp(`^Bearer (${tokenPattern})$`, 'i');
const cookiePattern = new RegExp(`(?:^|;\\s*)whatsapp_session=(${tokenPattern})(?:;|$)`);
const sessionAge = 7 * 24 * 60 * 60 * 1000;
const json = express.json({ limit: '32kb', inflate: false });

function requireJson(req, _res, next) {
  const contentType = req.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return next(new ApiError(415, 'unsupported_media_type', 'Use Content-Type: application/json.'));
  }
  next();
}

function readSession(req) {
  return cookiePattern.exec(req.get('cookie') ?? '')?.[1];
}

function credentials(req) {
  const { email, password } = req.body ?? {};
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw new ApiError(400, 'invalid_email', 'Enter a valid email address.');
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new ApiError(400, 'invalid_password', 'Use a password between 12 and 128 characters.');
  }
  return { email: address, password };
}

function readInstanceId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)) {
    throw new ApiError(400, 'invalid_instance_id', 'Supply the instanceId shown in the dashboard.');
  }
  return value;
}

function readRecipient(value) {
  if (typeof value !== 'string' || !/^\+?[1-9][0-9]{6,14}$/.test(value)) {
    throw new ApiError(400, 'invalid_recipient', 'Use a phone number with its country code, such as +254712345678.');
  }
  return value.replace(/^\+/, '');
}

function requireMatchingInstance(req, res) {
  const id = readInstanceId(req.body?.instanceId);
  if (id !== res.locals.instance.id) {
    throw new ApiError(403, 'instance_access_denied', 'This API key cannot send for that instance.');
  }
}

export function createApi({ store, instances, logger, secureCookies }) {
  const app = express();
  let activeAttachmentRequests = 0;
  app.disable('x-powered-by');
  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: secureCookies, path: '/' };

  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  async function submitMessage(res, number, content, fileName) {
    const { id } = res.locals.instance;
    const messageId = await instances.sendMessage(id, number, content, fileName);
    logger.info({ instanceId: id, messageId }, 'Submitted WhatsApp message');
    res.status(202).json({ instanceId: id, messageId, status: 'submitted' });
  }

  async function send(req, res) {
    const { to, text } = req.body;
    const number = readRecipient(to);
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > 4096) {
      throw new ApiError(400, 'invalid_text', 'Supply nonblank text of up to 4096 UTF-16 code units.');
    }
    await submitMessage(res, number, { text });
  }

  app.use('/v1', (req, res, next) => {
    const token = bearerPattern.exec(req.get('authorization') ?? '')?.[1];
    const instance = token && store.instanceByKey(token);
    if (!instance) {
      res.set('WWW-Authenticate', 'Bearer');
      return next(new ApiError(401, 'unauthorized', 'A valid instance API key is required.'));
    }
    res.locals.instance = instance;
    next();
  });
  app.get('/v1/status', (_req, res) => {
    const { id, status } = instances.describe(res.locals.instance);
    res.json({ instanceId: id, whatsapp: status });
  });
  app.get('/v1/messages/:messageId/status', (req, res) => {
    const { id } = res.locals.instance;
    const delivery = store.messageDelivery(id, req.params.messageId);
    if (!delivery) throw new ApiError(404, 'message_not_found', 'Message not found for this instance.');
    res.json({ ...delivery, delivered: Boolean(delivery.deliveryConfirmedAt) });
  });
  app.get('/v1/webhook', (_req, res) => {
    const { id } = res.locals.instance;
    res.json({ instanceId: id, url: store.readWebhook(id)?.url ?? null });
  });
  app.put('/v1/webhook', requireJson, json, (req, res) => {
    const { id } = res.locals.instance;
    const url = webhookUrl(req.body?.url);
    const { secret } = store.replaceWebhook(id, url.href);
    res.json({ instanceId: id, url: url.href, secret });
  });
  app.delete('/v1/webhook', (_req, res) => {
    store.deleteWebhook(res.locals.instance.id);
    res.sendStatus(204);
  });
  app.post('/v1/messages', requireJson, json, (req, res, next) => {
    requireMatchingInstance(req, res);
    next();
  }, send);

  async function submitAttachment(req, res, authorizeInstance) {
    if (activeAttachmentRequests >= 8) {
      throw new ApiError(503, 'attachment_upload_busy', 'Too many attachment requests are in progress. Try again shortly.');
    }
    activeAttachmentRequests++;
    try {
      await parseAttachment(req, res);
      authorizeInstance();
      const number = readRecipient(req.body.to);
      const { content, fileName } = await attachmentContent(req.file, req.body.caption);
      await submitMessage(res, number, content, fileName);
    } finally {
      activeAttachmentRequests--;
    }
  }

  app.post('/v1/messages/attachments', (req, res) => submitAttachment(req, res, () => requireMatchingInstance(req, res)));

  const dashboard = express.Router();
  app.use('/dashboard-api', dashboard);
  dashboard.post('/messages/attachments', requireLogin, (req, res) => {
    // A cross-origin HTML form can post multipart data but cannot set this header.
    if (req.get('X-Requested-With') !== 'XMLHttpRequest') {
      throw new ApiError(403, 'invalid_dashboard_request', 'Upload attachments from the dashboard.');
    }
    return submitAttachment(req, res, () => requireOwner(req.body.instanceId, res));
  });
  dashboard.use((req, res, next) => {
    if (req.method === 'POST') return requireJson(req, res, next);
    next();
  }, json);

  const limitAuth = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(new ApiError(429, 'too_many_attempts', 'Too many sign-in attempts. Try again later.')),
  });

  function signIn(req, res, user, status) {
    const session = store.createSession(user.id, sessionAge, readSession(req));
    res.cookie('whatsapp_session', session, { ...cookieOptions, maxAge: sessionAge });
    res.status(status).json({ email: user.email });
  }

  dashboard.post('/signup', limitAuth, async (req, res) => {
    const { email, password } = credentials(req);
    const user = store.createUser(email, await hashPassword(password));
    if (!user) throw new ApiError(409, 'account_exists', 'An account already uses this email address.');
    signIn(req, res, user, 201);
  });
  dashboard.post('/login', limitAuth, async (req, res) => {
    const { email, password } = credentials(req);
    const user = store.userByEmail(email);
    if (!await verifyPassword(password, user?.password_hash)) {
      throw new ApiError(401, 'invalid_credentials', 'The email or password is incorrect.');
    }
    signIn(req, res, user, 200);
  });
  function requireLogin(req, res, next) {
    const user = store.userBySession(readSession(req));
    if (!user) return next(new ApiError(401, 'login_required', 'Please sign in.'));
    res.locals.user = user;
    next();
  }
  dashboard.use(requireLogin);
  dashboard.post('/logout', (req, res) => {
    store.deleteSession(readSession(req));
    res.clearCookie('whatsapp_session', cookieOptions).sendStatus(204);
  });
  dashboard.get('/me', (_req, res) => res.json({ email: res.locals.user.email }));
  dashboard.get('/instances', (_req, res) => {
    const owned = store.ownedInstances(res.locals.user.id);
    res.json({ instances: owned.map((instance) => ({ ...instances.describe(instance), webhookUrl: instance.webhookUrl })) });
  });
  dashboard.post('/instances', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 80) throw new ApiError(400, 'invalid_name', 'Use an instance name of 1 to 80 characters.');
    const instance = store.createInstance(res.locals.user.id, name);
    res.status(201).json({ ...instance, status: 'unpaired' });
  });

  function requireOwner(id, res) {
    const instance = store.ownedInstance(readInstanceId(id), res.locals.user.id);
    if (!instance) throw new ApiError(404, 'instance_not_found', 'Instance not found.');
    res.locals.instance = instance;
    return instance;
  }

  dashboard.get('/instances/:id/history', (req, res) => {
    const { id } = requireOwner(req.params.id, res);
    const cursor = req.query.before;
    let before = Number.MAX_SAFE_INTEGER;
    if (cursor !== undefined) {
      before = Number(cursor);
      if (typeof cursor !== 'string' || !/^\d+$/.test(cursor) || !Number.isSafeInteger(before) || before < 1) {
        throw new ApiError(400, 'invalid_history_cursor', 'Use the nextCursor returned by message history.');
      }
    }
    res.json(store.messageHistory(id, before));
  });

  dashboard.post('/instances/:id/connect', async (req, res) => {
    const instance = requireOwner(req.params.id, res);
    await instances.connect(instance);
    res.json(instances.describe(instance));
  });
  dashboard.get('/instances/:id/pairing', async (req, res) => {
    const { id } = requireOwner(req.params.id, res);
    const code = instances.pairingCode(id);
    const qr = code ? await QRCode.toDataURL(code, { width: 320, errorCorrectionLevel: 'L' }) : null;
    res.json({ qr: code === instances.pairingCode(id) ? qr : null });
  });
  dashboard.post('/instances/:id/rotate-key', (req, res) => {
    const { id } = requireOwner(req.params.id, res);
    res.json({ id, apiKey: store.rotateKey(id, res.locals.user.id) });
  });
  dashboard.post('/instances/:id/webhook', (req, res) => {
    const { id } = requireOwner(req.params.id, res);
    const { href: url } = webhookUrl(req.body?.url);
    if (store.readWebhook(id)?.url !== url) store.replaceWebhook(id, url);
    res.json({ instanceId: id, url });
  });
  dashboard.post('/instances/:id/webhook/secret', (req, res) => {
    const { id } = requireOwner(req.params.id, res);
    const secret = store.readWebhookSecret(id);
    if (!secret) throw new ApiError(404, 'webhook_not_configured', 'Save a webhook URL before copying its signing secret.');
    res.json({ instanceId: id, secret });
  });
  dashboard.post('/messages', (req, res, next) => {
    requireOwner(req.body?.instanceId, res);
    next();
  }, send);

  app.use(express.static(publicDir, { cacheControl: false }));
  app.use((_req, _res, next) => next(new ApiError(404, 'not_found', 'Endpoint not found.')));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') {
      error = new ApiError(400, 'invalid_json', 'Send a valid JSON object.');
    } else if (error.type === 'entity.too.large') {
      error = new ApiError(413, 'body_too_large', 'Keep the request body under 32 KB.');
    } else if (!(error instanceof ApiError) && error.status === 415) {
      error = new ApiError(415, 'unsupported_media_type', 'Use an uncompressed UTF-8 JSON body.');
    }
    if (!(error instanceof ApiError)) {
      logger.error({ errorName: error.name, code: error.code }, 'Request failed');
      error = new ApiError(500, 'internal_error', 'The request failed.');
    } else if (error.cause) {
      logger.warn({ instanceId: res.locals.instance?.id, code: error.code }, 'WhatsApp request failed');
    }
    const details = { code: error.code, message: error.message };
    if (error.messageId) details.messageId = error.messageId;
    res.status(error.status).json({ error: details });
  });

  return app;
}

import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WAMessageStatus } from '@whiskeysockets/baileys';
import Database from 'better-sqlite3';
import pino from 'pino';
import { createApi } from '../src/api.js';
import { watchDeliveryReceipts } from '../src/delivery-receipts.js';
import { ApiError } from '../src/errors.js';
import { createInstances } from '../src/instances.js';
import { openStore } from '../src/store.js';

const logger = pino({ level: 'silent' });

function fakeWhatsApp(calls, sockets) {
  return async ({ sessionDb, onConnected, onMessageStatus }) => {
    const events = new EventEmitter();
    watchDeliveryReceipts(events, onMessageStatus);
    const socket = {
      sessionDb,
      events,
      status: 'connecting',
      get active() { return this.status === 'connected' || this.status === 'awaiting_pairing'; },
      get pairingCode() { return this.status === 'awaiting_pairing' ? sessionDb : undefined; },
      start() { this.status = 'awaiting_pairing'; },
      pair() {
        this.status = 'connected';
        onConnected();
      },
      sendMessage(number, content, beforeSend) {
        if (this.status !== 'connected') throw new ApiError(503, 'whatsapp_unavailable', 'Pair WhatsApp first.');
        const messageId = `message-${calls.length + 1}`;
        beforeSend(messageId);
        calls.push({ sessionDb, number, ...content });
        this.afterPrepare?.(messageId);
        return messageId;
      },
      async close() { this.status = 'stopping'; },
    };
    sockets.push(socket);
    return socket;
  };
}

test('dashboard ownership and instance API keys isolate two WhatsApp senders', async (t) => {
  const store = openStore(':memory:');
  const sends = [];
  const sockets = [];
  const instances = createInstances({ store, dataDir: '.', logger, connectWhatsApp: fakeWhatsApp(sends, sockets) });
  const server = createApi({ store, instances, logger, secureCookies: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await instances.close();
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const landing = await (await fetch(base)).text();
  const signInPath = /href="([^"]+)">Sign in/.exec(landing)?.[1];
  assert.equal(signInPath, '/app/');
  const signInPage = await fetch(base + signInPath);
  assert.equal(signInPage.status, 200);
  assert.match(await signInPage.text(), /id="auth-form"/);

  async function request(path, { cookie, key, body, expected = 200 } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, expected, `${path} expected ${expected}`);
    return {
      cookie: response.headers.get('set-cookie')?.split(';', 1)[0],
      result: response.status === 204 ? undefined : await response.json(),
    };
  }

  const password = 'a long test password';
  const alice = (await request('/dashboard-api/signup', { body: { email: 'alice@example.com', password }, expected: 201 })).cookie;
  const bob = (await request('/dashboard-api/signup', { body: { email: 'bob@example.com', password }, expected: 201 })).cookie;
  await request('/dashboard-api/login', { body: { email: 'alice@example.com', password: 'incorrect password' }, expected: 401 });
  const login = await request('/dashboard-api/login', { cookie: alice, body: { email: 'ALICE@example.com', password } });
  assert.equal(login.result.email, 'alice@example.com');
  assert.notEqual(login.cookie, alice);
  await request('/dashboard-api/me', { cookie: alice, expected: 401 });

  const first = (await request('/dashboard-api/instances', { cookie: login.cookie, body: { name: 'Orders' }, expected: 201 })).result;
  const second = (await request('/dashboard-api/instances', { cookie: bob, body: { name: 'Support' }, expected: 201 })).result;
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.apiKey, second.apiKey);
  const list = (await request('/dashboard-api/instances', { cookie: login.cookie })).result.instances;
  assert.deepEqual(list, [{ id: first.id, name: 'Orders', status: 'unpaired', webhookUrl: null }]);

  const firstPath = `/dashboard-api/instances/${first.id}`;
  await request(`${firstPath}/pairing`, { cookie: bob, expected: 404 });
  await request(`${firstPath}/connect`, { cookie: bob, body: {}, expected: 404 });
  await request(`${firstPath}/rotate-key`, { cookie: bob, body: {}, expected: 404 });
  const target = { instanceId: first.id, to: '+254712345678', text: 'Hello' };
  await request('/dashboard-api/messages', { cookie: bob, body: target, expected: 404 });
  await request('/v1/messages', { key: second.apiKey, body: target, expected: 403 });
  await request('/v1/messages', { key: first.apiKey, body: { to: target.to, text: target.text }, expected: 400 });
  await request('/v1/messages', { key: first.apiKey, body: target, expected: 503 });
  assert.equal(sends.length, 0);

  await Promise.all([
    request(`${firstPath}/connect`, { cookie: login.cookie, body: {} }),
    request(`${firstPath}/connect`, { cookie: login.cookie, body: {} }),
  ]);
  assert.equal(sockets.length, 1);
  const pairing = (await request(`${firstPath}/pairing`, { cookie: login.cookie })).result;
  assert.match(pairing.qr, /^data:image\/png;base64,/);
  await request(`${firstPath}/pairing`, { key: first.apiKey, expected: 401 });
  await request(`/dashboard-api/instances/${second.id}/connect`, { cookie: bob, body: {} });
  sockets.forEach((socket) => socket.pair());
  assert.notEqual(sockets[0].sessionDb, sockets[1].sessionDb);
  assert.equal(store.pairedInstances().length, 2);
  assert.equal((await request(`${firstPath}/pairing`, { cookie: login.cookie })).result.qr, null);
  const firstSend = await request('/v1/messages', { key: first.apiKey, body: target, expected: 202 });
  assert.deepEqual(firstSend.result, { instanceId: first.id, messageId: 'message-1', status: 'submitted' });
  assert.equal(sends[0].number, '254712345678');
  assert.equal(sends[0].text, 'Hello');
  await request('/dashboard-api/messages', { cookie: bob, body: { ...target, instanceId: second.id }, expected: 202 });
  assert.equal(sends[1].sessionDb, sockets[1].sessionDb);

  const { apiKey } = (await request(`${firstPath}/rotate-key`, { cookie: login.cookie, body: {} })).result;
  await request('/v1/messages', { key: first.apiKey, body: target, expected: 401 });
  await request('/v1/messages', { key: apiKey, body: target, expected: 202 });
  await request('/dashboard-api/logout', { cookie: login.cookie, body: {}, expected: 204 });
  await request('/dashboard-api/instances', { cookie: login.cookie, expected: 401 });
});

test('delivery lookup records WhatsApp receipts without confusing submission, tenant access, or event order', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'whatsapp-delivery-test-'));
  const path = join(folder, 'gateway.sqlite');
  const store = openStore(path);
  const sends = [];
  const sockets = [];
  const instances = createInstances({ store, dataDir: folder, logger, connectWhatsApp: fakeWhatsApp(sends, sockets) });
  const user = store.createUser('delivery@example.com', 'unused');
  const first = store.createInstance(user.id, 'Sender');
  const other = store.createInstance(user.id, 'Another instance');
  const external = store.createUser('other-delivery@example.com', 'unused');
  const ownerSession = store.createSession(user.id, 60000);
  const externalSession = store.createSession(external.id, 60000);
  store.replaceWebhook(first.id, 'https://backend.example.com/whatsapp');
  await instances.connect(store.instanceByKey(first.apiKey));
  const [socket] = sockets;
  socket.pair();

  const server = createApi({ store, instances, logger, secureCookies: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await instances.close();
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/v1/messages`;
  const headers = (key) => ({ Authorization: `Bearer ${key}` });
  const send = () => fetch(base, {
    method: 'POST', headers: { ...headers(first.apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ instanceId: first.id, to: '+254712345678', text: 'Delivery test' }),
  });
  const lookup = (messageId, key = first.apiKey) => fetch(`${base}/${messageId}/status`, { headers: headers(key) });
  const update = (id, status, fromMe = true) => socket.events.emit('messages.update', [{ key: { id, fromMe }, update: { status } }]);
  const dashboardHistory = new URL(`/dashboard-api/instances/${first.id}/history`, base);
  const history = (session, query = '') => fetch(dashboardHistory.href + query, { headers: { Cookie: `whatsapp_session=${session}` } });

  const submitted = await send();
  assert.equal(submitted.status, 202);
  const { messageId } = await submitted.json();
  assert.equal((await fetch(`${base}/${messageId}/status`)).status, 401);
  assert.equal((await lookup(messageId, other.apiKey)).status, 404);
  assert.equal((await lookup('not-tracked')).status, 404);
  update(messageId, WAMessageStatus.SERVER_ACK);
  update(messageId, WAMessageStatus.DELIVERY_ACK, false);
  const initial = await (await lookup(messageId)).json();
  assert.equal(initial.status, 'submitted');
  assert.equal(initial.delivered, false);
  assert.equal(initial.deliveryConfirmedAt, null);
  assert.equal(store.pendingWebhooks(Date.now(), 10).length, 0);

  update(messageId, WAMessageStatus.DELIVERY_ACK);
  const delivered = await (await lookup(messageId)).json();
  assert.equal(delivered.instanceId, first.id);
  assert.equal(delivered.messageId, messageId);
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.delivered, true);
  assert.ok(Number.isFinite(Date.parse(delivered.deliveryConfirmedAt)));
  update(messageId, WAMessageStatus.DELIVERY_ACK);
  update(messageId, WAMessageStatus.ERROR);
  assert.deepEqual(await (await lookup(messageId)).json(), delivered);

  socket.events.emit('messages.upsert', { messages: [{ key: { id: messageId, fromMe: true }, status: WAMessageStatus.READ }] });
  update(messageId, WAMessageStatus.DELIVERY_ACK);
  const read = await (await lookup(messageId)).json();
  assert.equal(read.status, 'read');
  assert.equal(read.delivered, true);
  assert.equal(read.deliveryConfirmedAt, delivered.deliveryConfirmedAt);
  assert.equal((await fetch(dashboardHistory)).status, 401);
  assert.equal((await history(externalSession)).status, 404);
  assert.equal((await history(ownerSession, '?before=invalid')).status, 400);
  const historyPage = await (await history(ownerSession)).json();
  assert.equal(historyPage.nextCursor, null);
  assert.equal(historyPage.messages.length, 1);
  const [listed] = historyPage.messages;
  assert.equal(listed.messageId, messageId);
  assert.equal(listed.status, 'read');
  assert.equal(listed.deliveryConfirmedAt, read.deliveryConfirmedAt);
  assert.equal(listed.details.recipient, '+254712345678');
  assert.equal(listed.details.text, 'Delivery test');
  assert.ok(Number.isFinite(Date.parse(listed.details.createdAt)));
  const [event] = store.pendingWebhooks(Date.now(), 10);
  assert.ok(event);
  assert.equal(JSON.parse(event.payload).data.messageId, messageId);
  assert.equal(store.pendingWebhooks(Date.now(), 10).length, 1);

  socket.afterPrepare = (id) => update(id, WAMessageStatus.DELIVERY_ACK);
  const earlyReceipt = await (await send()).json();
  assert.equal((await (await lookup(earlyReceipt.messageId)).json()).status, 'delivered');

  socket.afterPrepare = () => { throw new ApiError(502, 'send_outcome_unknown', 'Submission uncertain.'); };
  const uncertain = await send();
  assert.equal(uncertain.status, 502);
  const { error } = await uncertain.json();
  assert.ok(error.messageId);
  assert.equal((await (await lookup(error.messageId)).json()).status, 'unknown');
  update(error.messageId, WAMessageStatus.READ);
  assert.equal((await (await lookup(error.messageId)).json()).delivered, true);

  const reopenedStore = openStore(path);
  try {
    assert.deepEqual(reopenedStore.messageDelivery(first.id, messageId), {
      instanceId: first.id, messageId, status: 'read',
      updatedAt: read.updatedAt, deliveryConfirmedAt: read.deliveryConfirmedAt,
    });
  } finally {
    reopenedStore.close();
  }
});

test('paired instances resume with their own databases and relinking selects a fresh database', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'whatsapp-gateway-test-'));
  const database = join(folder, 'gateway.sqlite');
  let store = openStore(database);
  let instances;
  try {
    const owner = store.createUser('user@example.com', 'unused');
    const first = store.createInstance(owner.id, 'Paired');
    store.createInstance(owner.id, 'Unpaired');
    const existing = store.instanceByKey(first.apiKey);
    store.markPaired(existing.id, existing.authId);
    store.close();

    store = openStore(database);
    const sockets = [];
    instances = createInstances({ store, dataDir: folder, logger, connectWhatsApp: fakeWhatsApp([], sockets) });
    instances.restore();
    await instances.connect(store.instanceByKey(first.apiKey));
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].sessionDb, join(folder, 'whatsapp-instances', `${existing.authId}.sqlite`));

    sockets[0].status = 'relink_required';
    await instances.connect(store.instanceByKey(first.apiKey));
    assert.equal(sockets[0].status, 'stopping');
    assert.notEqual(sockets[1].sessionDb, sockets[0].sessionDb);
    assert.equal(store.instanceByKey(first.apiKey).paired, 0);
    sockets[1].pair();
    assert.equal(store.instanceByKey(first.apiKey).paired, 1);
  } finally {
    await instances?.close();
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('multipart sends only supported images and documents for the authenticated instance', async (t) => {
  const store = openStore(':memory:');
  const sends = [];
  const sockets = [];
  const instances = createInstances({ store, dataDir: '.', logger, connectWhatsApp: fakeWhatsApp(sends, sockets) });
  const owner = store.createUser('attachments@example.com', 'unused');
  const otherUser = store.createUser('other-attachments@example.com', 'unused');
  const ownerSession = store.createSession(owner.id, 60000);
  const otherSession = store.createSession(otherUser.id, 60000);
  const first = store.createInstance(owner.id, 'One');
  const second = store.createInstance(owner.id, 'Two');
  await instances.connect(store.instanceByKey(first.apiKey));
  sockets[0].pair();
  const server = createApi({ store, instances, logger, secureCookies: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await instances.close();
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/messages/attachments';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9qkAAAAASUVORK5CYII=', 'base64');
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const file = (bytes, name, type) => [new Blob([bytes], { type }), name];

  function form(attachments = [], instanceId = first.id) {
    const body = new FormData();
    body.append('instanceId', instanceId);
    body.append('to', '+254712345678');
    for (const attachment of attachments) body.append('file', ...attachment);
    return body;
  }

  async function post(body, expected, { key = first.apiKey, contentType } = {}) {
    const headers = key ? { Authorization: 'Bearer ' + key } : {};
    if (contentType) headers['Content-Type'] = contentType;
    const response = await fetch(url, { method: 'POST', headers, body });
    assert.equal(response.status, expected);
    return response.json();
  }

  const image = form([file(png, 'photo.png', 'application/octet-stream')]);
  image.append('caption', 'Your order is ready');
  assert.deepEqual(await post(image, 202), { instanceId: first.id, messageId: 'message-1', status: 'submitted' });
  assert.deepEqual(sends[0].image, png);
  assert.equal(sends[0].mimetype, 'image/png');
  assert.equal(sends[0].caption, 'Your order is ready');
  assert.equal(sends[0].number, '254712345678');
  sockets[0].events.emit('messages.update', [{ key: { id: 'message-1', fromMe: true }, update: { status: WAMessageStatus.DELIVERY_ACK } }]);
  const attachmentStatus = await fetch(new URL('/v1/messages/message-1/status', url), { headers: { Authorization: `Bearer ${first.apiKey}` } });
  assert.equal((await attachmentStatus.json()).delivered, true);
  const [attachmentHistory] = store.messageHistory(first.id, Number.MAX_SAFE_INTEGER).messages;
  assert.equal(attachmentHistory.details.kind, 'image');
  assert.equal(attachmentHistory.details.fileName, 'photo.png');
  assert.equal(attachmentHistory.details.text, 'Your order is ready');
  assert.equal(attachmentHistory.status, 'delivered');

  await post(form([file(pdf, 'invoice.pdf', 'application/pdf')]), 202);
  assert.deepEqual(sends[1].document, pdf);
  assert.equal(sends[1].mimetype, 'application/pdf');
  assert.equal(sends[1].fileName, 'invoice.pdf');
  assert.equal(sends[1].caption, undefined);

  await post(form([file('item,quantity\nPencil,2\n', 'items.csv', 'text/csv')]), 202);
  assert.equal(sends[2].mimetype, 'text/csv');
  assert.equal(sends[2].fileName, 'items.csv');
  assert.equal((await post(form([file('imposter', 'photo.png', 'image/png')]), 415)).error.code, 'unsupported_attachment');
  assert.equal((await post(form([file(png, 'photo.exe', 'image/png')]), 415)).error.code, 'unsupported_attachment');
  assert.equal((await post(form([file(png, 'photo.pdf', 'application/pdf')]), 415)).error.code, 'unsupported_attachment');
  assert.equal((await post(form(), 400)).error.code, 'attachment_required');
  assert.equal((await post(form([file(png, 'a.png'), file(pdf, 'b.pdf')]), 400)).error.code, 'invalid_attachment_form');
  assert.equal((await post(form([file(png, 'a.png')], second.id), 403)).error.code, 'instance_access_denied');
  assert.equal((await post(form([file(png, 'a.png')]), 401, { key: '' })).error.code, 'unauthorized');
  assert.equal((await post('{}', 415, { contentType: 'application/json' })).error.code, 'unsupported_media_type');
  assert.equal((await post('bad', 400, { contentType: 'multipart/form-data' })).error.code, 'invalid_attachment_form');

  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
  assert.equal((await post(form([file(oversized, 'large.pdf')]), 413)).error.code, 'attachment_too_large');
  const caption = form([file(png, 'a.png')]);
  caption.append('caption', 'a'.repeat(1025));
  assert.equal((await post(caption, 400)).error.code, 'invalid_caption');

  const dashboardUrl = new URL('/dashboard-api/messages/attachments', url);
  async function dashboardPost(session, expected, addHeader = true) {
    const headers = {};
    if (session) headers.Cookie = `whatsapp_session=${session}`;
    if (addHeader) headers['X-Requested-With'] = 'XMLHttpRequest';
    const response = await fetch(dashboardUrl, {
      method: 'POST', headers, body: form([file(pdf, 'dashboard.pdf', 'application/pdf')]),
    });
    assert.equal(response.status, expected);
    return response.json();
  }

  assert.equal((await dashboardPost(undefined, 401)).error.code, 'login_required');
  assert.equal((await dashboardPost(ownerSession, 403, false)).error.code, 'invalid_dashboard_request');
  assert.equal((await dashboardPost(otherSession, 404)).error.code, 'instance_not_found');
  assert.equal((await dashboardPost(ownerSession, 202)).instanceId, first.id);
  assert.deepEqual(sends[3].document, pdf);
  assert.equal(sends[3].fileName, 'dashboard.pdf');
  assert.equal(sends.length, 4);
});

test('history upgrades existing delivery records and paginates only the selected instance', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'whatsapp-history-test-'));
  const path = join(folder, 'gateway.sqlite');
  let store = openStore(path);
  try {
    const owner = store.createUser('history@example.com', 'unused');
    const first = store.createInstance(owner.id, 'First');
    const second = store.createInstance(owner.id, 'Second');
    store.trackMessage(first.id, 'legacy');
    store.finishMessage(first.id, 'legacy', 'submitted');
    store.close();
    const oldSchema = new Database(path);
    try {
      oldSchema.exec('ALTER TABLE message_delivery DROP COLUMN details');
    } finally {
      oldSchema.close();
    }
    store = openStore(path);
    for (let index = 1; index <= 27; index++) {
      store.trackMessage(first.id, `message-${index}`, { text: `Text ${index}` });
      store.trackMessage(second.id, `separate-${index}`, { text: 'Another instance' });
    }
    const firstPage = store.messageHistory(first.id, Number.MAX_SAFE_INTEGER);
    const secondPage = store.messageHistory(first.id, firstPage.nextCursor);
    assert.equal(firstPage.messages.length, 25);
    assert.equal(firstPage.messages[0].messageId, 'message-27');
    assert.equal(firstPage.messages.at(-1).messageId, 'message-3');
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual(secondPage.messages.map(({ messageId }) => messageId), ['message-2', 'message-1', 'legacy']);
    assert.equal(secondPage.messages.at(-1).details, null);
    assert.equal(secondPage.messages.at(-1).status, 'submitted');
  } finally {
    if (store) store.close();
    await rm(folder, { recursive: true, force: true });
  }
});

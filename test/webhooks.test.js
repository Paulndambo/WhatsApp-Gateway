import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pino from 'pino';
import { createApi } from '../src/api.js';
import { openStore } from '../src/store.js';
import { deliverWebhookBatch, resolveWebhookAddress, webhookHeaders, webhookUrl } from '../src/webhooks.js';

const logger = pino({ level: 'silent' });
const destination = 'https://backend.example.com/whatsapp/delivery';

test('instance webhook configuration is scoped and returns the secret only on registration', async (t) => {
  const store = openStore(':memory:');
  const owner = store.createUser('webhooks@example.com', 'unused');
  const first = store.createInstance(owner.id, 'Orders');
  const second = store.createInstance(owner.id, 'Support');
  const server = createApi({ store, instances: {}, logger, secureCookies: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/webhook';
  const get = (apiKey) => fetch(endpoint, { headers: { Authorization: 'Bearer ' + apiKey } });
  const put = (apiKey, url) => fetch(endpoint, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await put(first.apiKey, 'https://127.0.0.1/')).status, 400);
  const response = await put(first.apiKey, destination);
  assert.equal(response.status, 200);
  const registered = await response.json();
  assert.equal(registered.instanceId, first.id);
  assert.equal(registered.url, destination);
  assert.match(registered.secret, /^[a-f0-9]{64}$/);
  assert.deepEqual(await (await get(first.apiKey)).json(), { instanceId: first.id, url: destination });
  assert.deepEqual(await (await get(second.apiKey)).json(), { instanceId: second.id, url: null });
  const { authId } = store.instanceByKey(first.apiKey);
  store.trackMessage(first.id, 'queued-message');
  store.updateDelivery(first.id, authId, 'queued-message', 'delivered');
  assert.equal(store.pendingWebhooks(Date.now(), 10).length, 1);

  const replacement = await (await put(first.apiKey, destination)).json();
  assert.notEqual(replacement.secret, registered.secret);
  assert.equal(store.pendingWebhooks(Date.now(), 10).length, 0);
  store.trackMessage(first.id, 'pending-when-deleted');
  store.updateDelivery(first.id, authId, 'pending-when-deleted', 'delivered');
  const deleted = await fetch(endpoint, { method: 'DELETE', headers: { Authorization: 'Bearer ' + first.apiKey } });
  assert.equal(deleted.status, 204);
  assert.deepEqual(await (await get(first.apiKey)).json(), { instanceId: first.id, url: null });
  assert.equal(store.pendingWebhooks(Date.now(), 10).length, 0);
});

test('delivery queues one durable event and retries the same payload until acknowledged', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'delivery-webhooks-test-'));
  const database = join(folder, 'gateway.sqlite');
  let store = openStore(database);
  try {
    const owner = store.createUser('queue@example.com', 'unused');
    const instance = store.createInstance(owner.id, 'Webhook sender');
    const { authId } = store.instanceByKey(instance.apiKey);
    const { secret } = store.replaceWebhook(instance.id, destination);
    const messageId = 'message-123';
    store.trackMessage(instance.id, messageId);
    store.finishMessage(instance.id, messageId, 'submitted');
    store.updateDelivery(instance.id, 'different-session', messageId, 'delivered');
    assert.equal(store.pendingWebhooks(Date.now(), 10).length, 0);
    store.updateDelivery(instance.id, authId, messageId, 'read');
    store.updateDelivery(instance.id, authId, messageId, 'delivered');
    store.updateDelivery(instance.id, authId, messageId, 'read');
    store.close();

    store = openStore(database);
    let clock = Date.now();
    const now = () => clock;
    const attempted = [];
    const send = async (event) => {
      attempted.push(event);
      return attempted.length === 1 ? 503 : 204;
    };
    await deliverWebhookBatch({ store, logger, now, send });
    assert.equal(attempted.length, 1);
    const [event] = attempted;
    assert.equal(event.url, destination);
    assert.equal(event.secret, secret);
    const delivery = store.messageDelivery(instance.id, messageId);
    assert.deepEqual(JSON.parse(event.payload), {
      id: event.id,
      type: 'message.delivered',
      createdAt: delivery.deliveryConfirmedAt,
      data: { instanceId: instance.id, messageId, deliveryConfirmedAt: delivery.deliveryConfirmedAt },
    });
    const headers = webhookHeaders(event, clock);
    const timestamp = String(Math.floor(clock / 1000));
    const expected = createHmac('sha256', secret).update(timestamp).update('.').update(event.payload).digest('hex');
    assert.equal(headers['X-Webhook-Id'], event.id);
    assert.equal(headers['X-Webhook-Timestamp'], timestamp);
    assert.equal(headers['X-Webhook-Signature'], 'sha256=' + expected);

    clock += 59_999;
    await deliverWebhookBatch({ store, logger, now, send });
    assert.equal(attempted.length, 1);
    clock++;
    await deliverWebhookBatch({ store, logger, now, send });
    assert.equal(attempted[1].attempts, 1);
    assert.equal(attempted[1].payload, event.payload);
    assert.notEqual(webhookHeaders(attempted[1], clock)['X-Webhook-Signature'], headers['X-Webhook-Signature']);
    assert.equal(store.pendingWebhooks(clock, 10).length, 0);
    store.updateDelivery(instance.id, authId, messageId, 'read');
    assert.equal(store.pendingWebhooks(clock, 10).length, 0);
  } finally {
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('dashboard owners can update and copy instance webhook settings', async (t) => {
  const store = openStore(':memory:');
  const owner = store.createUser('dashboard-owner@example.com', 'unused');
  const other = store.createUser('dashboard-other@example.com', 'unused');
  const instance = store.createInstance(owner.id, 'Orders');
  const ownerSession = store.createSession(owner.id, 60000);
  const otherSession = store.createSession(other.id, 60000);
  const instances = { describe: ({ id, name }) => ({ id, name, status: 'unpaired' }) };
  const server = createApi({ store, instances, logger, secureCookies: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/dashboard-api/instances';
  const headers = (session) => session ? { Cookie: 'whatsapp_session=' + session } : {};
  const post = (suffix, session, body = {}) => fetch(`${base}/${instance.id}/webhook${suffix}`, {
    method: 'POST', headers: { ...headers(session), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post('/secret')).status, 401);
  assert.equal((await post('/secret', ownerSession)).status, 404);
  assert.equal((await post('', otherSession, { url: destination })).status, 404);
  assert.equal((await post('', ownerSession, { url: 'http://backend.example.com' })).status, 400);

  const existing = store.replaceWebhook(instance.id, destination);
  const listed = await (await fetch(base, { headers: headers(ownerSession) })).json();
  assert.deepEqual(listed.instances, [{ id: instance.id, name: 'Orders', status: 'unpaired', webhookUrl: destination }]);
  assert.equal((await post('/secret', otherSession)).status, 404);
  const copy = await post('/secret', ownerSession);
  assert.equal(copy.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await copy.json(), { instanceId: instance.id, secret: existing.secret });

  assert.equal((await post('', ownerSession, { url: destination })).status, 200);
  assert.equal((await (await post('/secret', ownerSession)).json()).secret, existing.secret);
  const updatedUrl = 'https://backend.example.com/whatsapp/new-delivery';
  assert.deepEqual(await (await post('', ownerSession, { url: updatedUrl })).json(), { instanceId: instance.id, url: updatedUrl });
  const updated = await (await post('/secret', ownerSession)).json();
  assert.match(updated.secret, /^[a-f0-9]{64}$/);
  assert.notEqual(updated.secret, existing.secret);
});

test('webhook destination validation accepts only public HTTPS addresses', async () => {
  assert.equal(webhookUrl(destination).href, destination);
  for (const url of [
    'http://backend.example.com', 'https://backend.example.com:8443', 'https://user@backend.example.com',
    'https://backend.example.com/#fragment', 'https://localhost.', 'https://127.0.0.1',
    'https://192.168.1.5', 'https://169.254.169.254', 'https://168.63.129.16',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fc00::1]', 'https://[64:ff9b::7f00:1]',
  ]) assert.throws(() => webhookUrl(url), { code: 'invalid_webhook_url' });

  const publicDns = [{ address: '8.8.8.8', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }];
  assert.deepEqual(await resolveWebhookAddress('backend.example.com', async () => publicDns), publicDns[0]);
  assert.deepEqual(await resolveWebhookAddress('backend.example.com', async () => [publicDns[1]]), publicDns[1]);
  await assert.rejects(resolveWebhookAddress('backend.example.com', async () => [
    publicDns[0], { address: '127.0.0.1', family: 4 },
  ]), { code: 'WEBHOOK_ADDRESS_BLOCKED' });
});

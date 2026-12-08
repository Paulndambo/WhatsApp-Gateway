import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { ApiError } from './errors.js';

const publicIpv6 = ipaddr.parseCIDR('2000::/3');
const retryDelays = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];

function publicAddress(address) {
  if (!isIP(address)) return false;
  const ip = ipaddr.process(address);
  return ip.range() === 'unicast' && ip.toString() !== '168.63.129.16' &&
    (ip.kind() === 'ipv4' || ip.match(publicIpv6));
}

export function webhookUrl(value) {
  const url = typeof value === 'string' && value.length <= 2048 ? URL.parse(value) : null;
  const hostname = url?.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const validHost = hostname && (isIP(hostname) ? publicAddress(hostname) :
    hostname.includes('.') && !/(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(hostname));
  if (!validHost || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new ApiError(400, 'invalid_webhook_url', 'Use a public HTTPS webhook URL on port 443, without credentials or a fragment.');
  }
  return url;
}

export async function resolveWebhookAddress(hostname, resolve = lookup) {
  const addresses = await resolve(hostname, { all: true, order: 'verbatim' });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
    const error = new Error('Webhook destination must resolve to public IP addresses.');
    error.code = 'WEBHOOK_ADDRESS_BLOCKED';
    throw error;
  }
  return addresses.find(({ family }) => family === 4) ?? addresses[0];
}

export function webhookHeaders({ id, secret, payload }, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', secret).update(timestamp + '.' + payload).digest('hex');
  return {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'X-Webhook-Id': id,
    'X-Webhook-Timestamp': timestamp,
    'X-Webhook-Signature': 'sha256=' + signature,
  };
}

function postWebhook(event) {
  return new Promise((resolve, reject) => {
    const req = request(webhookUrl(event.url), {
      method: 'POST',
      headers: webhookHeaders(event),
      signal: AbortSignal.timeout(8000),
      agent: false,
      autoSelectFamily: false,
      rejectUnauthorized: true,
      lookup(hostname, options, callback) {
        // Connect to the checked address directly while TLS still verifies the configured hostname.
        void resolveWebhookAddress(hostname).then(({ address, family }) => {
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        }, callback);
      },
    }, (response) => {
      resolve(response.statusCode);
      response.destroy();
    });
    req.on('error', reject);
    req.end(event.payload);
  });
}

export async function deliverWebhookBatch({ store, logger, send = postWebhook, now = Date.now }) {
  const events = store.pendingWebhooks(now(), 4);
  const results = await Promise.allSettled(events.map(async (event) => {
    let httpStatus;
    let errorCode;
    try {
      httpStatus = await send(event);
    } catch (error) {
      errorCode = error.code ?? error.name;
    }
    if (httpStatus >= 200 && httpStatus < 300) {
      store.completeWebhook(event.id);
      return;
    }

    const nextDelay = retryDelays[event.attempts];
    if (nextDelay) store.retryWebhook(event.id, now() + nextDelay);
    else store.completeWebhook(event.id);
    logger.warn({
      instanceId: event.instanceId, eventId: event.id, attempt: event.attempts + 1, httpStatus, errorCode,
    }, nextDelay ? 'Webhook delivery failed and will be retried' : 'Webhook delivery exhausted its retries');
  }));
  if (results.some(({ status }) => status === 'rejected')) logger.error('Could not update one or more webhook queue entries');
}

export function createWebhookWorker({ store, logger }) {
  let timer;
  let running;
  let stopping = false;

  function schedule(delay) {
    timer = setTimeout(() => {
      running = deliverWebhookBatch({ store, logger })
        .catch((error) => logger.error({ errorName: error.name }, 'Could not process the webhook queue'))
        .finally(() => {
          running = undefined;
          if (!stopping) schedule(1000);
        });
    }, delay);
    timer.unref();
  }

  return {
    start: () => schedule(0),
    async close() {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
  };
}

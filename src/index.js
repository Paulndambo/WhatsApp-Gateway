import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import pino from 'pino';
import { createApi } from './api.js';
import { loadConfig } from './config.js';
import { createInstances } from './instances.js';
import { openStore } from './store.js';
import { createWebhookWorker } from './webhooks.js';

const logger = pino();

async function main() {
  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const store = openStore(join(config.dataDir, 'dashboard.sqlite'));
  const instances = createInstances({ store, dataDir: config.dataDir, logger });
  const webhooks = createWebhookWorker({ store, logger });
  const server = createServer({ requestTimeout: 30000, headersTimeout: 15000 },
    createApi({ store, instances, logger, secureCookies: config.secureCookies }));

  try {
    server.listen(config.port, config.host);
    await once(server, 'listening');
  } catch (error) {
    store.close();
    throw error;
  }

  logger.info({ host: config.host, port: config.port }, 'WhatsApp API is listening');
  instances.restore();
  webhooks.start();

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      logger.error('Shutdown timed out');
      process.exit(1);
    }, 20000);
    deadline.unref();

    const webhookShutdown = webhooks.close();
    server.close(async () => {
      try {
        const results = await Promise.allSettled([instances.close(), webhookShutdown]);
        if (results.some(({ status }) => status === 'rejected')) {
          logger.error('Could not close all gateway services');
          process.exitCode = 1;
        }
      } finally {
        clearTimeout(deadline);
        store.close();
      }
    });
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  logger.error({ err: error }, 'Could not start the WhatsApp API');
  process.exitCode = 1;
});

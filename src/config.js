import { resolve } from 'node:path';

export function loadConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Set PORT to an integer between 1 and 65535.');
  }

  return {
    host: env.HOST || '127.0.0.1',
    port,
    dataDir: resolve(env.DATA_DIR || 'data'),
    secureCookies: env.SECURE_COOKIES === 'true',
  };
}

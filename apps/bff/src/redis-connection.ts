import { createClient, type RedisClientType } from 'redis';
import { config } from './config.js';
import { logger, logStorageFailure } from './logger.js';

/**
 * How a connection behaves while Redis is unreachable.
 * - durable: keeps reconnecting and holds commands until it is back. Sessions and
 *   sign-in transactions use this, so a brief interruption does not sign anyone out.
 * - failfast: gives up at once and reconnects on the next use. Settings and live
 *   support use this, so a page never waits on an optional feature.
 */
export type RedisMode = 'durable' | 'failfast';

export interface RedisConnection {
  readonly client: RedisClientType;
  /** Resolves once commands can be sent; concurrent callers share one attempt. */
  ready(): Promise<void>;
  close(): Promise<void>;
}

/** A connection owned by its caller alone. */
export function createRedisConnection(url: string, mode: RedisMode): RedisConnection {
  const client = (mode === 'durable'
    ? createClient({ url })
    : createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1500, reconnectStrategy: false } })) as RedisClientType;
  // Attached at creation, before any listener a store adds for its own recovery.
  client.on('error', (error: unknown) => {
    if (mode === 'durable') logger.error({ err: error }, 'Portal Redis error');
    else logStorageFailure('redis', error);
  });
  let connecting: Promise<void> | undefined;
  return {
    client,
    async ready() {
      if (client.isReady) return;
      // An open durable client is reconnecting; its commands wait for it.
      if (mode === 'durable' && client.isOpen) return;
      // A second connect() on a client that is already connecting throws.
      connecting ??= client.connect().then(() => undefined).finally(() => { connecting = undefined; });
      await connecting;
    },
    async close() {
      if (!client.isOpen) return;
      if (mode === 'durable') await client.quit();
      else client.destroy();
    },
  };
}

const shared = new Map<string, { connection: RedisConnection; users: number }>();

/**
 * The process-wide connection for a mode, or undefined when Redis is not
 * configured. Each caller closes its own handle; the connection itself closes
 * when the last one does.
 */
export function sharedRedisConnection(mode: RedisMode, url = config.redisUrl): RedisConnection | undefined {
  if (!url) return undefined;
  const key = `${mode}:${url}`;
  const entry = shared.get(key) ?? { connection: createRedisConnection(url, mode), users: 0 };
  shared.set(key, entry);
  entry.users += 1;
  let released = false;
  return {
    client: entry.connection.client,
    ready: () => entry.connection.ready(),
    async close() {
      if (released) return;
      released = true;
      entry.users -= 1;
      if (entry.users > 0) return;
      if (shared.get(key) === entry) shared.delete(key);
      await entry.connection.close();
    },
  };
}

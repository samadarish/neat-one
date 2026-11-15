import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => {
  type Fake = { url: string; options: Record<string, unknown>; isReady: boolean; isOpen: boolean; listeners: Array<(error: unknown) => void>; on: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; quit: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; withCommandOptions: ReturnType<typeof vi.fn>; commands: { get: ReturnType<typeof vi.fn>; eval: ReturnType<typeof vi.fn> } };
  const created: Fake[] = [];
  const createClient = (options: { url: string } & Record<string, unknown>) => {
    const commands = { get: vi.fn(), eval: vi.fn().mockResolvedValue(1) };
    const client: Fake = {
      url: options.url, options, isReady: false, isOpen: false, listeners: [], commands,
      on: vi.fn((_event: string, listener: (error: unknown) => void) => { client.listeners.push(listener); return client; }),
      connect: vi.fn(async () => { client.isOpen = true; await Promise.resolve(); client.isReady = true; }),
      quit: vi.fn(async () => { client.isOpen = false; client.isReady = false; }),
      destroy: vi.fn(() => { client.isOpen = false; client.isReady = false; }),
      withCommandOptions: vi.fn(() => commands),
    };
    created.push(client);
    return client;
  };
  return { created, createClient };
});
vi.mock('redis', () => ({ createClient: redis.createClient }));

import { createRedisConnection, sharedRedisConnection } from '../apps/bff/src/redis-connection';
import { RedisPlaygroundSettingsStore } from '../apps/bff/src/playground-settings';
import { RedisWebsiteSettingsStore } from '../apps/bff/src/website-settings';
import { ReadCache } from '../apps/bff/src/read-cache';
import { DEFAULT_SOCIAL_LINKS } from '@kineticrouter/portal-contract';

beforeEach(() => { redis.created.length = 0; });

describe('shared Redis connections', () => {
  it('gives every user of a mode the same connection and closes it with the last one', async () => {
    const url = 'redis://shared.invalid/0';
    const first = sharedRedisConnection('failfast', url)!, second = sharedRedisConnection('failfast', url)!, third = sharedRedisConnection('failfast', url)!;
    expect(redis.created).toHaveLength(1);
    expect(first.client).toBe(second.client);
    await Promise.all([first.ready(), second.ready(), third.ready()]);
    // Three callers at once still make a single connection attempt.
    expect(redis.created[0]!.connect).toHaveBeenCalledTimes(1);

    await first.close();
    await first.close();
    await second.close();
    expect(redis.created[0]!.destroy).not.toHaveBeenCalled();
    await third.close();
    expect(redis.created[0]!.destroy).toHaveBeenCalledTimes(1);

    // After the last close, the next user gets a fresh connection.
    const later = sharedRedisConnection('failfast', url)!;
    expect(redis.created).toHaveLength(2);
    await later.close();
  });

  it('keeps the two failure behaviours on separate connections', async () => {
    const url = 'redis://modes.invalid/0';
    const durable = sharedRedisConnection('durable', url)!, failfast = sharedRedisConnection('failfast', url)!;
    expect(durable.client).not.toBe(failfast.client);
    const [waiting, quick] = redis.created;
    expect(waiting!.options).toEqual({ url });
    expect(quick!.options).toMatchObject({ disableOfflineQueue: true, socket: { connectTimeout: 1500, reconnectStrategy: false } });
    await durable.ready(); await failfast.ready();
    await durable.close(); await failfast.close();
    expect(waiting!.quit).toHaveBeenCalledTimes(1);
    expect(quick!.destroy).toHaveBeenCalledTimes(1);
  });

  it('lets a reconnecting durable connection queue commands and makes a failed one reconnect', async () => {
    const durable = createRedisConnection('redis://private.invalid/0', 'durable');
    const client = redis.created[0]!;
    client.isOpen = true;
    await durable.ready();
    expect(client.connect).not.toHaveBeenCalled();

    const failfast = createRedisConnection('redis://private.invalid/0', 'failfast');
    const quick = redis.created[1]!;
    quick.connect.mockRejectedValueOnce(new Error('connection refused'));
    await expect(failfast.ready()).rejects.toThrow('connection refused');
    // The failed attempt is not remembered; the next use tries again.
    await failfast.ready();
    expect(quick.connect).toHaveBeenCalledTimes(2);
  });

  it('is not configured when there is no Redis address', () => {
    expect(sharedRedisConnection('durable', '')).toBeUndefined();
    expect(redis.created).toHaveLength(0);
  });
});

describe('settings read cache', () => {
  const stored = (revision: number, playgroundEnabled = true) => JSON.stringify({ revision, enabledModelIds: ['chat'], modelIdentities: [], playgroundEnabled });

  it('reads the store once for repeated and simultaneous reads, then again after five seconds', async () => {
    vi.useFakeTimers();
    try {
      const store = new RedisPlaygroundSettingsStore('redis://cache.invalid/0');
      const { get } = redis.created[0]!.commands;
      get.mockResolvedValue(stored(3));
      const [first, second] = await Promise.all([store.read(), store.read()]);
      expect(first).toEqual(second);
      expect((await store.read()).revision).toBe(3);
      expect(get).toHaveBeenCalledTimes(1);
      // Callers cannot change what the next caller sees.
      first.enabledModelIds.push('tampered');
      expect((await store.read()).enabledModelIds).toEqual(['chat']);

      get.mockResolvedValue(stored(4));
      vi.advanceTimersByTime(5_001);
      expect((await store.read()).revision).toBe(4);
      expect(get).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('shows a save at once and still compares against the stored text', async () => {
    const store = new RedisPlaygroundSettingsStore('redis://cache.invalid/0');
    const { get, eval: compareAndSet } = redis.created[0]!.commands;
    get.mockResolvedValue(stored(3));
    await store.read();
    // Switching Playground off must take effect on the very next read.
    const saved = await store.save({ revision: 3, enabledModelIds: ['chat'], playgroundEnabled: false });
    expect(saved).toMatchObject({ revision: 4, playgroundEnabled: false });
    expect(compareAndSet.mock.calls[0]![1].arguments.slice(0, 2)).toEqual(['present', stored(3)]);
    expect((await store.read()).playgroundEnabled).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('forgets the cached value when a save fails or loses a race', async () => {
    const store = new RedisWebsiteSettingsStore('redis://cache.invalid/0');
    const { get, eval: compareAndSet } = redis.created[0]!.commands;
    const links = { revision: 2, socialLinks: DEFAULT_SOCIAL_LINKS };
    get.mockResolvedValue(JSON.stringify(links));
    const current = await store.read();
    compareAndSet.mockResolvedValueOnce(0);
    await expect(store.save(current)).rejects.toMatchObject({ status: 409 });
    get.mockResolvedValue(JSON.stringify({ ...links, revision: 9 }));
    expect((await store.read()).revision).toBe(9);
  });

  it('never serves an old value in place of a failed read', async () => {
    vi.useFakeTimers();
    try {
      const store = new RedisPlaygroundSettingsStore('redis://cache.invalid/0');
      const { get } = redis.created[0]!.commands;
      get.mockResolvedValue(stored(3));
      await store.read();
      vi.advanceTimersByTime(5_001);
      get.mockRejectedValue(new Error('connection lost'));
      await expect(store.read()).rejects.toMatchObject({ status: 503 });
      // The failure is not cached either: the next read asks the store again.
      get.mockResolvedValue(stored(5));
      expect((await store.read()).revision).toBe(5);
    } finally { vi.useRealTimers(); }
  });

  it('does not let a read that started before a save overwrite it', async () => {
    const cache = new ReadCache<{ revision: number }>(5_000);
    let release!: (value: { revision: number }) => void;
    const slow = cache.read(() => new Promise(resolve => { release = resolve; }));
    cache.set({ revision: 2 });
    release({ revision: 1 });
    // The caller that asked before the save gets what the store told it...
    expect(await slow).toEqual({ revision: 1 });
    // ...but later callers see the saved value.
    expect(await cache.read(async () => ({ revision: 99 }))).toEqual({ revision: 2 });
  });
});

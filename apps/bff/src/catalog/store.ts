import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogSnapshotSchema, type CatalogSnapshot, type DisplayUpdate } from '@kineticrouter/portal-contract';
import { changedDisplay, recordPublication } from './display.js';
import { sharedRedisConnection, type RedisConnection } from '../redis-connection.js';
import { config } from '../config.js';

const key = 'kr:portal:catalog:v1';
export class CatalogError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 503 = 503) { super(message); }
}
export interface CatalogStore {
  read(): Promise<CatalogSnapshot>;
  publish(snapshot: CatalogSnapshot): Promise<CatalogSnapshot>;
  saveDisplay(input: DisplayUpdate): Promise<CatalogSnapshot>;
}
const writes = new Map<string, Promise<void>>();

/** One independent JSON document, with serialized file writes and atomic Redis compare-and-set. */
export class CatalogRecord<T> {
  private memory: string | null = null;
  constructor(
    private readonly name: string, private readonly parse: (value: unknown) => T,
    private readonly file?: string, private readonly redis?: RedisConnection,
  ) {}
  private async raw() {
    if (this.redis) {
      await this.redis.ready();
      return this.redis.client.withCommandOptions({ timeout: 2500 }).get(this.name);
    }
    if (!this.file) return this.memory;
    try { return await readFile(this.file, 'utf8'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; throw err; }
  }
  private decode(raw: string | null) {
    return this.parse(raw === null ? undefined : JSON.parse(raw));
  }
  async read() {
    try { return this.decode(await this.raw()); }
    catch { throw new CatalogError('The published model catalog is unavailable.'); }
  }
  // Only pure transformations can be retried. Billable work always runs outside this operation.
  update(transform: (value: T) => T) {
    const path = this.file ?? this.name;
    const operation = (writes.get(path) ?? Promise.resolve()).then(async () => {
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          const raw = await this.raw();
          const next = this.parse(transform(this.decode(raw)));
          const data = JSON.stringify(next);
          if (this.redis) {
            const result = await this.redis.client.withCommandOptions({ timeout: 3000 }).eval(
              "local old = redis.call('GET', KEYS[1]); if (old or '') ~= ARGV[1] then return 0 end; redis.call('SET', KEYS[1], ARGV[2]); return 1",
              { keys: [this.name], arguments: [raw ?? '', data] });
            if (result !== 1) continue;
          } else if (this.file) {
            await mkdir(dirname(this.file), { recursive: true });
            const temp = this.file + '.' + randomUUID() + '.tmp';
            try { await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true }); await rename(temp, this.file); }
            finally { await unlink(temp).catch(() => {}); }
          } else this.memory = data;
          return next;
        }
        throw new CatalogError('The catalog changed. Check again.', 409);
      } catch (err) {
        if (err instanceof CatalogError) throw err;
        throw new CatalogError('Could not publish the catalog. Check the saved copy before retrying.');
      }
    });
    const done = operation.then(() => {}, () => {});
    writes.set(path, done);
    void done.then(() => { if (writes.get(path) === done) writes.delete(path); });
    return operation;
  }
}

export class SnapshotStore implements CatalogStore {
  private readonly record: CatalogRecord<CatalogSnapshot>;
  constructor(file?: string, redis?: RedisConnection) {
    this.record = new CatalogRecord(key, value => catalogSnapshotSchema.parse(value ?? { revision: 0, publishedAt: null, groups: [] }), file, redis);
  }
  read() { return this.record.read(); }
  publish(snapshot: CatalogSnapshot) {
    return this.record.update(previous => {
      if (previous.revision !== snapshot.revision) throw new CatalogError('Another admin refreshed the catalog. Check the changes again.', 409);
      const publishedAt = new Date().toISOString();
      return { ...snapshot, revision: snapshot.revision + 1, publishedAt, display: recordPublication(previous, snapshot, publishedAt) };
    });
  }
  saveDisplay(input: DisplayUpdate) {
    return this.record.update(previous => {
      const display = changedDisplay(previous, input);
      if (!display) throw new CatalogError('The catalog changed. Check again.', 409);
      return { ...previous, display };
    });
  }
}

export function createCatalogStore() {
  if (process.env.VITEST || config.nodeEnv === 'test') return new SnapshotStore();
  const redis = sharedRedisConnection('failfast');
  if (redis) return new SnapshotStore(undefined, redis);
  if (config.production) throw new Error('A persistent catalog requires Redis.');
  return new SnapshotStore(fileURLToPath(new URL('../../../../.cache/model-catalog.json', import.meta.url)));
}

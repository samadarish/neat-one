import { randomInt, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { z } from 'zod';
import {
  visionBatchSchema, visionPanelSchema, visionSelectionSchema, visionTargetId, type CatalogSnapshot, type VisionItem,
  type VisionBatch, type VisionTarget, type visionPreviewSchema, type visionStartSchema,
} from '@kineticrouter/portal-contract';
import { readOwnedPlaygroundKey, type PlaygroundGateway } from '@kineticrouter/sub2api-client';
import { config } from '../config.js';
import { sharedRedisConnection } from '../redis-connection.js';
import { CatalogError, CatalogRecord, type CatalogStore } from './store.js';
import type { Read } from './discovery.js';

const preferences = z.object({
  id: z.string(), keys: z.array(visionSelectionSchema), batch: visionBatchSchema.optional(), previewVersion: z.string().optional(),
});
const stateSchema = z.object({
  version: z.string(), results: z.record(z.string(), z.boolean()), admins: z.array(preferences),
}).strict();
type State = z.infer<typeof stateSchema>;
export type VisionResults = Pick<State, 'version' | 'results'>;
type Admin = z.infer<typeof preferences>;
const parse = (value: unknown) => stateSchema.parse(value ?? { version: '0', results: {}, admins: [] });
const storeKey = 'kr:portal:catalog:vision:v1';

function visionStore() {
  if (process.env.VITEST || config.nodeEnv === 'test') return new CatalogRecord(storeKey, parse);
  const redis = sharedRedisConnection('failfast');
  if (redis) return new CatalogRecord(storeKey, parse, undefined, redis);
  if (config.production) throw new Error('A persistent catalog requires Redis.');
  return new CatalogRecord(storeKey, parse, fileURLToPath(new URL('../../../../.cache/model-vision.json', import.meta.url)));
}

export function visionFor(state: VisionResults, groupId: string, platform: string, model: string) {
  return state.results[visionTargetId({ groupId, platform, model })];
}

function eligibleGroups(snapshot: CatalogSnapshot, state: VisionResults) {
  return snapshot.groups.map(group => ({
    id: group.id, name: group.name,
    models: group.models.filter(m => m.ready && m.chat).map(({ id, platform }) => ({
      model: id, platform, previous: visionFor(state, group.id, platform, id),
    })),
  })).filter(group => group.models.length);
}

function planTests(snapshot: CatalogSnapshot, state: VisionResults, targets?: VisionTarget[]): VisionItem[] {
  const eligible = eligibleGroups(snapshot, state).flatMap(group =>
    group.models.map(model => ({ ...model, groupId: group.id })));
  const requested = targets && new Map(targets.map(target => [visionTargetId(target), target]));
  const selected = eligible.filter(target => {
    if (!requested) return target.previous === undefined;
    const choice = requested.get(visionTargetId(target));
    return choice && choice.previous === target.previous;
  });
  // Never queue a client-supplied route or silently turn a first check into a paid recheck.
  if (targets && selected.length !== targets.length) throw conflict();
  return selected.map(target => ({ ...target, status: 'queued' }));
}

function owner(state: State, id: string): Admin {
  let admin = state.admins.find(a => a.id === id);
  if (!admin) { admin = { id, keys: [] }; state.admins.push(admin); }
  return admin;
}

// Never replay a paid send after a crash. Require a new preview and confirmation.
function expire(state: State) {
  for (const admin of state.admins) {
    const batch = admin.batch;
    if (batch?.phase === 'preview' && admin.previewVersion !== state.version) {
      delete admin.batch;
      continue;
    }
    if (!batch || batch.expiresAt > Date.now()) continue;
    if (batch.phase === 'preview') delete admin.batch;
    else if (batch.phase === 'running') {
      batch.phase = 'finished';
      for (const item of batch.items) {
        if (item.status === 'running') item.status = 'inconclusive';
        if (item.status === 'queued') item.status = 'skipped';
      }
    }
  }
  return state;
}
const busy = (state: State) => state.admins.some(admin => admin.batch?.phase === 'running');
function panel(state: State, adminId: string, snapshot: CatalogSnapshot) {
  const admin = owner(expire(state), adminId);
  return visionPanelSchema.parse({
    revision: snapshot.revision, busy: busy(state), batch: admin.batch,
    groups: eligibleGroups(snapshot, state).map(group => ({
      ...group, apiKeyId: admin.keys.find(key => key.groupId === group.id)?.apiKeyId,
    })),
  });
}

const colors = { R: '#f00000', G: '#00ad28', B: '#004dff', Y: '#ffe000' };
export async function visionChallenge() {
  const letters = Object.keys(colors) as Array<keyof typeof colors>;
  const sequence = Array.from({ length: 6 }, () => letters[randomInt(letters.length)]!);
  const png = await sharp({ create: { width: 600, height: 140, channels: 3, background: '#ffffff' } })
    .composite(sequence.map((color, i) => ({
      input: { create: { width: 84, height: 84, channels: 3 as const, background: colors[color] } },
      left: 8 + 100 * i, top: 28,
    }))).png().toBuffer();
  return { image: 'data:image/png;base64,' + png.toString('base64'), answer: sequence.join('') };
}

type BackgroundRead = () => Promise<Read | null>;
const conflict = () => new CatalogError('The catalog changed. Check again.', 409);
const countQueued = (batch: VisionBatch) => batch.items.filter(item => item.status === 'queued').length;
const lease = 120_000;

export class VisionService {
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(version: string) => void>();
  private readonly running = new Set<Promise<void>>();
  private watch?: ReturnType<typeof setInterval>;
  private version?: string;
  private checking = false;

  constructor(private readonly catalog: CatalogStore, private readonly gateway: PlaygroundGateway,
    private readonly state = visionStore()) {}

  async results(): Promise<VisionResults> {
    const { version, results } = await this.state.read();
    return { version, results };
  }

  // Other BFF instances only need the opaque change notification. No catalog rebuilds or upstream reads.
  private notify(version: string) {
    if (version === this.version) return;
    this.version = version;
    for (const listener of this.listeners) listener(version);
  }
  subscribe(listener: (version: string) => void) {
    this.listeners.add(listener);
    if (!this.watch && config.production) {
      this.watch = setInterval(async () => {
        if (this.checking) return;
        this.checking = true;
        try { this.notify((await this.results()).version); } catch { /* Keep the last version until storage recovers. */ }
        finally { this.checking = false; }
      }, 5000);
      this.watch.unref();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearInterval(this.watch); this.watch = undefined; }
    };
  }
  get signal() { return this.controller.signal; }
  async close() {
    this.controller.abort();
    clearInterval(this.watch);
    await Promise.allSettled([...this.running]);
  }

  async status(adminId: string) {
    const [state, snapshot] = await Promise.all([this.state.read(), this.catalog.read()]);
    return panel(state, adminId, snapshot);
  }

  async preview(adminId: string, input: z.infer<typeof visionPreviewSchema>, read: Read, signal: AbortSignal) {
    if (!this.gateway.testVision) throw new CatalogError('Vision tests are unavailable.');
    const snapshot = await this.catalog.read();
    if (snapshot.revision !== input.revision) throw conflict();
    const current = expire(await this.state.read());
    if (busy(current)) throw new CatalogError('A Vision check is already running.', 409);
    const items = planTests(snapshot, current, input.targets);
    const keys: Admin['keys'] = [];
    for (const selected of input.keys) {
      if (!snapshot.groups.some(g => g.id === selected.groupId)) throw conflict();
      const key = readOwnedPlaygroundKey(await read('keys/' + selected.apiKeyId), adminId, selected.apiKeyId);
      if (key.groupId !== selected.groupId) throw new CatalogError('Choose your own active key for this group.', 400);
      keys.push(selected);
      const groupItems = items.filter(item => item.groupId === selected.groupId);
      if (!groupItems.length) continue;
      const available = new Set((await this.gateway.models(key.key, signal)).map(row => row.id));
      for (const item of groupItems) if (!available.has(item.model)) item.status = 'skipped';
    }
    for (const item of items) if (!keys.some(k => k.groupId === item.groupId)) item.status = 'skipped';
    signal.throwIfAborted();
    const next = await this.state.update(state => {
      if (busy(expire(state)) || state.version !== current.version) throw conflict();
      const admin = owner(state, adminId);
      admin.keys = keys;
      admin.previewVersion = state.version;
      admin.batch = { id: randomUUID(), revision: snapshot.revision, items, phase: 'preview', expiresAt: Date.now() + 600_000 };
      return state;
    });
    return panel(next, adminId, snapshot);
  }

  async start(adminId: string, input: z.infer<typeof visionStartSchema>, authorize: BackgroundRead) {
    const snapshot = await this.catalog.read();
    const next = await this.state.update(state => {
      if (busy(expire(state)) || this.signal.aborted) throw conflict();
      const batch = owner(state, adminId).batch;
      if (batch?.phase !== 'preview' || batch.id !== input.batchId || batch.revision !== snapshot.revision ||
        countQueued(batch) !== input.requests) throw conflict();
      batch.phase = 'running';
      batch.expiresAt = Date.now() + lease;
      return state;
    });
    const task = this.run(adminId, input.batchId, authorize).catch(() => {
      // A lost store or lease prevents further sends. The expired batch is reconciled on the next read.
    });
    this.running.add(task);
    void task.finally(() => this.running.delete(task));
    return panel(next, adminId, snapshot);
  }

  private async run(adminId: string, id: string, authorize: BackgroundRead) {
    const update = (change: (batch: VisionBatch, state: State) => void) => this.state.update(state => {
      const batch = owner(expire(state), adminId).batch;
      if (batch?.phase !== 'running' || batch.id !== id) throw conflict();
      change(batch, state);
      batch.expiresAt = Date.now() + lease;
      return state;
    });
    for (;;) {
      const next = await update(batch => {
        const queued = batch.items.find(item => item.status === 'queued');
        if (!queued || this.signal.aborted) {
          for (const item of batch.items) if (item.status === 'queued') item.status = 'skipped';
          batch.phase = 'finished';
        } else queued.status = 'running';
      });
      const admin = owner(next, adminId);
      const batch = admin.batch!;
      const item = batch.items.find(row => row.status === 'running');
      if (!item) return;
      const keyId = admin.keys.find(k => k.groupId === item.groupId)?.apiKeyId;
      let result: VisionItem['status'] = 'skipped';
      let stop = this.signal.aborted;
      try {
        const read = stop ? null : await authorize();
        if (!read || (await this.catalog.read()).revision !== batch.revision) stop = true;
        else if (keyId) {
          const key = readOwnedPlaygroundKey(await read('keys/' + keyId), adminId, keyId);
          const signal = AbortSignal.any([this.signal, AbortSignal.timeout(45_000)]);
          if (key.groupId === item.groupId && (await this.gateway.models(key.key, signal)).some(m => m.id === item.model)) {
            const { image, answer } = await visionChallenge();
            signal.throwIfAborted();
            result = await this.gateway.testVision!(key.key, item.model, image, answer, signal);
          }
        }
      } catch { result = 'inconclusive'; }
      const saved = await update((batch, state) => {
        batch.items.find(row => row.status === 'running')!.status = result;
        if (stop) for (const pending of batch.items) if (pending.status === 'queued') pending.status = 'skipped';
        if (!countQueued(batch)) batch.phase = 'finished';
        if (result === 'supported' || result === 'unsupported') {
          state.results[visionTargetId(item)] = result === 'supported';
          state.version = randomUUID();
        }
      });
      if (saved.version !== next.version) this.notify(saved.version);
      if (owner(saved, adminId).batch?.phase === 'finished') return;
    }
  }
}

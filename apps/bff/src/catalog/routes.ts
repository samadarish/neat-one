import type { Context, Hono } from 'hono';
import { setTimeout as delay } from 'node:timers/promises';
import { streamSSE } from 'hono/streaming';
import type { VisionService } from './vision.js';
import { catalogRefreshSchema, displayUpdateSchema, priceTestSchema, visionPreviewSchema, visionStartSchema } from '@kineticrouter/portal-contract';
import { adminDisplay } from './display.js';
import { asRecord, readOwnedPlaygroundKey, type PlaygroundGateway } from '@kineticrouter/sub2api-client';
import { CatalogError, type CatalogStore } from './store.js';
import { discover, type Read } from './discovery.js';
import { review, visibleCatalog } from './views.js';
import { rows, testReceipt } from './prices.js';

type Options = {
  store: CatalogStore;
  vision: VisionService;
  background(c: Context): () => Promise<Read | null>;
  read(c: Context): Read;
  gateway: PlaygroundGateway;
  userId(c: Context): string;
  limited(c: Context): Promise<boolean>;
};

// Only a change token is public. A client must read its own eligible catalog to see the result.
export function visionEvents(c: Context, vision: VisionService) {
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async stream => {
    const signal = AbortSignal.any([vision.signal, c.req.raw.signal]);
    if (signal.aborted) return;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    signal.addEventListener('abort', finish, { once: true });
    stream.onAbort(finish);
    let last: string | undefined;
    const send = (version: string) => {
      if (version === last) return;
      last = version;
      void stream.writeSSE({ data: version }).catch(finish);
    };
    const unsubscribe = vision.subscribe(send);
    const heartbeat = setInterval(() => { void stream.write(': keepalive\n\n').catch(finish); }, 25_000);
    try {
      const { version } = await vision.results();
      if (!last) send(version);
      await done;
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
      signal.removeEventListener('abort', finish);
    }
  });
}

/** Registered behind the same session, CSRF and live admin checks as Model settings. */
export function installCatalogRoutes(app: Hono<any>, options: Options) {
  const success = (c: Context, data: unknown) => c.json({ ok: true, data, requestId: c.get('requestId') });
  app.get('/portal/v1/model-catalog', async c => {
    const read = options.read(c);
    const [snapshot, groups, rates, vision] = await Promise.all([
      options.store.read(), read('groups/available'), read('groups/rates'), options.vision.results(),
    ]);
    return success(c, visibleCatalog(snapshot, { groups, rates }, vision, c.req.query('display')));
  });
  app.get('/portal/v1/admin/model-catalog/display', async c => success(c, adminDisplay(await options.store.read(), c.req.query('display') === '2')));
  app.put('/portal/v1/admin/model-catalog/display', async c => {
    const input = displayUpdateSchema.parse(await c.req.json());
    return success(c, adminDisplay(await options.store.saveDisplay(input), c.req.query('display') === '2'));
  });
  app.get('/portal/v1/admin/model-catalog/vision', async c => success(c, await options.vision.status(options.userId(c))));
  app.post('/portal/v1/admin/model-catalog/vision/preview', async c => {
    const input = visionPreviewSchema.parse(await c.req.json());
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(80_000)]);
    return success(c, await options.vision.preview(options.userId(c), input, options.read(c), signal));
  });
  app.post('/portal/v1/admin/model-catalog/vision/start', async c => {
    const input = visionStartSchema.parse(await c.req.json());
    if (await options.limited(c)) throw new CatalogError('Too many tests. Wait a minute and try again.', 400);
    return success(c, await options.vision.start(options.userId(c), input, options.background(c)));
  });
  app.get('/portal/v1/admin/model-catalog', async c => {
    const previous = await options.store.read();
    const { snapshot, warnings } = await discover(options.read(c), previous);
    return success(c, review(previous, snapshot, warnings));
  });
  app.post('/portal/v1/admin/model-catalog/refresh', async c => {
    const { revision } = catalogRefreshSchema.parse(await c.req.json());
    const previous = await options.store.read();
    if (revision !== previous.revision) throw new CatalogError('The catalog changed. Check again.', 409);
    const { snapshot, warnings } = await discover(options.read(c), previous);
    if (c.req.raw.signal.aborted) throw new CatalogError('Refresh cancelled.');
    const saved = await options.store.publish(snapshot);
    return success(c, review(saved, saved, warnings));
  });
  app.post('/portal/v1/admin/model-catalog/test', async c => {
    const input = priceTestSchema.parse(await c.req.json());
    if (!options.gateway.testPrice) throw new CatalogError('Price tests are unavailable.');
    const read = options.read(c);
    const key = readOwnedPlaygroundKey(await read('keys/' + input.apiKeyId), options.userId(c), input.apiKeyId);
    if (key.groupId !== input.groupId) throw new CatalogError('Choose your own active key for this group.', 400);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45_000)]);
    const [models, draft] = await Promise.all([options.gateway.models(key.key, signal), discover(read, await options.store.read())]);
    const group = draft.snapshot.groups.find(g => g.id === key.groupId);
    const offer = group?.models.find(m => m.id === input.model && m.platform === input.platform && m.chat && m.ready && m.mode === 'token');
    if (!offer || !models.some(m => m.id === offer.id)) throw new CatalogError('This chat model is unavailable to the selected key.', 400);
    if (await options.limited(c)) throw new CatalogError('Too many price tests. Wait a minute and try again.', 400);
    const requestId = await options.gateway.testPrice(key.key, offer.id, signal);
    if (requestId) {
      const query = new URLSearchParams({ request_id: requestId, api_key_id: key.id, group_id: key.groupId });
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt) await delay(1500, undefined, { signal });
        const value = await read('admin/usage?' + query);
        const log = rows(Array.isArray(value) ? value : asRecord(value).items).find(row =>
          row.request_id === requestId && String(row.api_key_id) === key.id && String(row.group_id) === key.groupId &&
          (row.requested_model || row.model) === offer.id);
        if (log) return success(c, testReceipt(offer, log));
      }
    }
    return success(c, { status: 'unverified', components: [] });
  });
}

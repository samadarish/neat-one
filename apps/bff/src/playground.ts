import type { Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { visibleCatalog } from './catalog/views.js';
import type { CatalogStore } from './catalog/store.js';
import { isChatModel, playgroundTurnSchema, playgroundKeyIdSchema, playgroundModelSchema, playgroundSettingsUpdateSchema, type PlaygroundEvent, type PlaygroundSettings } from '@kineticrouter/portal-contract';
import { asRecord, mapPaginated, publicModelPrice, readOwnedPlaygroundKey, unavailableModelPrice, Sub2ApiError, PlaygroundGatewayError, type PlaygroundGateway } from '@kineticrouter/sub2api-client';
import { PlaygroundCatalog } from './playground-catalog.js';
import type { PlaygroundSettingsStore } from './playground-settings.js';
import { playgroundIdentityInstruction } from './playground-identity.js';
import { installConversationRoutes, type ConversationLimits } from './conversation-routes.js';
import { ConversationError, recentContext, tooManyRequests, type ConversationStore, type Owner, type TurnUpdate } from './conversations.js';

export type PlaygroundRouteOptions = {
  accountRequest(c: Context, path: string): Promise<unknown>;
  getUserId(c: Context): string;
  getOwner(c: Context): Owner;
  history: ConversationStore;
  client: PlaygroundGateway;
  settings: PlaygroundSettingsStore;
  catalogStore: CatalogStore;
  modelPricesEnabled(): Promise<boolean>;
  /** True when this account has started too many replies recently. */
  chatRateLimit?(c: Context): Promise<boolean>;
  conversationLimits?: ConversationLimits;
};

/** Replies one account may have streaming at the same time. */
const MAX_ACTIVE_REPLIES = 3;

/** Install after the application's session, Origin and CSRF middleware. */
export function installPlaygroundRoutes(app: Hono<any>, options: PlaygroundRouteOptions) {
  const ownedKey = async (c: Context, id: string) => readOwnedPlaygroundKey(
    await options.accountRequest(c, `keys/${encodeURIComponent(id)}`), options.getUserId(c), id,
  );
  const success = (c: Context, data: unknown) => c.json({ ok: true, data, requestId: c.get('requestId') });
  const catalog = new PlaygroundCatalog(options.client);
  const active = new Map<string, AbortController>();
  const replies = new Map<string, number>();
  const running = new Set<Promise<void>>();
  let draining = false;
  // The slot is taken before any upstream work so simultaneous requests cannot all pass the check.
  const reserveReply = (userId: string) => {
    if ((replies.get(userId) ?? 0) >= MAX_ACTIVE_REPLIES) throw tooManyRequests();
    replies.set(userId, (replies.get(userId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = (replies.get(userId) ?? 1) - 1;
      if (remaining > 0) replies.set(userId, remaining); else replies.delete(userId);
    };
  };
  app.use('/portal/v1/playground/*', async (c, next) => {
    const settings = await options.settings.read();
    if (!settings.playgroundEnabled) throw new Sub2ApiError({ status: 403, code: 'PLAYGROUND_DISABLED', message: 'Playground is currently disabled.' });
    c.set('playgroundSettings', settings);
    await next();
  });
  installConversationRoutes(app, options.history, options.getOwner, id => active.get(id)?.abort(), options.conversationLimits);
  const discoverySignal = (c: Context) => AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12_000)]);

  const listKeys = async (c: Context) => {
    const page = pagination(c.req.query('page'), 1, 100_000);
    const pageSize = pagination(c.req.query('pageSize'), 30, 100);
    const raw = await options.accountRequest(c, `keys?${new URLSearchParams({ page: String(page), page_size: String(pageSize), status: 'active', sort_by: 'created_at', sort_order: 'desc' })}`);
    const result = mapPaginated(raw, value => {
      const key = asRecord(value);
      if (!playgroundKeyIdSchema.safeParse(String(key.id)).success) return null;
      let groupId: string;
      try { groupId = readOwnedPlaygroundKey(key, options.getUserId(c), String(key.id)).groupId; }
      catch { return null; }
      return { id: String(key.id), ...(c.req.path.includes('/admin/') ? { groupId } : {}), name: typeof key.name === 'string' ? key.name : 'API key' };
    });
    return success(c, { items: result.items.filter(item => item !== null), total: result.total, page: result.page, pageSize: result.pageSize, pages: result.pages });
  };
  app.get('/portal/v1/playground/keys', listKeys);
  app.get('/portal/v1/admin/playground/keys', listKeys);

  const publicSettings = (settings: PlaygroundSettings) => ({
    revision: settings.revision, enabledModelIds: [...settings.enabledModelIds], hiddenModelIds: settings.hiddenModelIds,
    playgroundEnabled: settings.playgroundEnabled,
    modelIdentities: settings.modelIdentities.map(identity => ({ modelId: identity.modelId, name: identity.name, knowledgeCutoff: identity.knowledgeCutoff })),
  });
  app.get('/portal/v1/admin/playground/settings', async c => success(c, publicSettings(await options.settings.read())));
  app.put('/portal/v1/admin/playground/settings', async c => {
    const input = playgroundSettingsUpdateSchema.parse(await c.req.json());
    const settings = await options.settings.save(input);
    return success(c, publicSettings(settings));
  });
  app.get('/portal/v1/admin/playground/models', async c => {
    const id = playgroundKeyIdSchema.parse(c.req.query('apiKeyId'));
    const key = await ownedKey(c, id);
    return success(c, await catalog.models(options.getUserId(c), key, discoverySignal(c)));
  });

  // A published catalog can rule out known non-chat offers. It is never a prerequisite for a new ID.
  const chatFilter = async (groupId: string, settings: PlaygroundSettings) => {
    const snapshot = await options.catalogStore.read().catch(() => null);
    const offers = snapshot?.groups.find(g => g.id === groupId)?.models ?? [];
    const excluded = new Set([...settings.hiddenModelIds ?? [], ...offers.filter(m => !m.chat).map(m => m.id)]);
    return (model: string) => !excluded.has(model) && isChatModel(model);
  };

  app.get('/portal/v1/playground/models', async c => {
    const id = playgroundKeyIdSchema.parse(c.req.query('apiKeyId'));
    const key = await ownedKey(c, id);
    const settings = c.get('playgroundSettings') as PlaygroundSettings;
    const allowed = await chatFilter(key.groupId, settings);
    const models = await catalog.models(options.getUserId(c), key, discoverySignal(c));
    return success(c, models.filter(model => allowed(model.id)));
  });

  app.get('/portal/v1/model-prices', async c => {
    const id = playgroundKeyIdSchema.parse(c.req.query('apiKeyId'));
    const model = playgroundModelSchema.parse(c.req.query('model'));
    const key = await ownedKey(c, id);
    try {
      const snapshot = await options.catalogStore.read();
      if (snapshot.revision) {
        const [groups, rates] = await Promise.all([options.accountRequest(c, 'groups/available'), options.accountRequest(c, 'groups/rates')]);
        const group = visibleCatalog(snapshot, { groups, rates }).groups.find(g => g.id === key.groupId);
        const offers = group?.models.filter(m => m.id === model) ?? [];
        return success(c, offers.length === 1 && offers[0]!.tiers.length
          ? { status: 'published', group: group!.name, offer: offers[0], observedAt: snapshot.publishedAt } : unavailableModelPrice(model));
      }
      if (!await options.modelPricesEnabled()) return success(c, unavailableModelPrice(model));
      const [plaza, billing] = await Promise.all([
        options.accountRequest(c, 'model-plaza'),
        options.client.billing(key.key, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12_000)])),
      ]);
      return success(c, publicModelPrice(plaza, billing, key, model));
    } catch { return success(c, unavailableModelPrice(model)); }
  });

  app.post('/portal/v1/playground/chat', async c => {
    if (draining) throw new ConversationError(503, 'SERVICE_RESTARTING', 'Too many requests. Try again shortly.');
    if (await options.chatRateLimit?.(c)) throw tooManyRequests();
    const release = reserveReply(options.getUserId(c));
    try { return await reply(c, release); }
    catch (error) { release(); throw error; }
  });

  const reply = async (c: Context, release: () => void) => {
    const raw = await c.req.json();
    if (raw && typeof raw === 'object' && 'messages' in raw) throw new ConversationError(409, 'PLAYGROUND_UPDATE_REQUIRED', 'Refresh the console to use saved conversations.');
    const input = playgroundTurnSchema.parse(raw);
    const key = await ownedKey(c, input.apiKeyId);
    const settings = c.get('playgroundSettings') as PlaygroundSettings;
    if (!(await chatFilter(key.groupId, settings))(input.model)) throw new Sub2ApiError({ status: 400, code: 'MODEL_UNAVAILABLE', message: 'This model is not enabled for Playground. Choose another model.' });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
    const models = await catalog.models(options.getUserId(c), key, discoverySignal(c));
    if (!models.some(model => model.id === input.model)) throw new Sub2ApiError({ status: 400, code: 'MODEL_UNAVAILABLE', message: 'Choose a model available to this API key.' });
    const systemPrompt = playgroundIdentityInstruction(settings.modelIdentities.find(identity => identity.modelId === input.model));
    recentContext([], input, systemPrompt);
    const started = await options.history.begin(options.getUserId(c), input);
    const context = recentContext(started.history, input, systemPrompt);
    active.set(input.conversationId, controller);
    // Shutdown waits for this turn to store its final state.
    let settle = () => {};
    const turn = new Promise<void>(resolve => { settle = resolve; });
    running.add(turn);
    const finishTurn = () => { release(); running.delete(turn); settle(); if (active.get(input.conversationId) === controller) active.delete(input.conversationId); };
    if (draining) controller.abort();
    const began = performance.now();
    const progress: TurnUpdate = { assistantText: '', usage: null, firstTextMs: null, durationMs: null, limited: false, state: 'receiving' };
    let pending: Promise<boolean> | undefined;
    let saveFailed = false;
    let version = 0, savedVersion = 0, savedAt = performance.now();
    const storageError = () => ({ type: 'error', code: 'HISTORY_UNAVAILABLE', message: 'The response could not be fully saved. Reload the conversation before trying again.' });
    const persist = async () => {
      if (pending) await pending;
      const snapshot = { ...progress, usage: progress.usage ? { ...progress.usage } : null, durationMs: progress.durationMs ?? Math.round(performance.now() - began) };
      const writingVersion = version;
      const write = options.history.write(started.turn, snapshot); pending = write;
      try { const kept = await write; savedVersion = writingVersion; savedAt = performance.now(); if (!kept) controller.abort(); return kept; }
      catch (error) { saveFailed = true; throw error; }
      finally { if (pending === write) pending = undefined; }
    };
    const checkpoint = setInterval(() => {
      if (!pending && progress.state === 'receiving' && (version !== savedVersion || performance.now() - savedAt >= 15_000)) void persist().catch(() => controller.abort());
    }, 1000);
    let events: AsyncIterable<PlaygroundEvent>;
    try { events = await options.client.chat(key.key, context.input, signal, systemPrompt ? { systemPrompt } : undefined); }
    catch (error) {
      clearInterval(checkpoint); progress.state = signal.aborted ? 'stopped' : 'failed';
      progress.durationMs = Math.round(performance.now() - began);
      try { await persist(); } finally { finishTurn(); controller.abort(); }
      throw error;
    }
    c.header('X-Accel-Buffering', 'no');
    const response = streamSSE(c, async stream => {
      let disconnected = false, finished = false;
      let failure: unknown;
      stream.onAbort(() => { disconnected = true; controller.abort(); });
      const keepalive = setInterval(() => { void stream.write(': keepalive\n\n').catch(() => controller.abort()); }, 15_000);
      try {
        await stream.writeSSE({ event: 'turn_started', data: JSON.stringify({ type: 'turn_started', conversationId: input.conversationId, turnId: started.turn.id, sequence: started.turn.sequence, revision: started.chat.revision, includedTurns: context.includedTurns, omittedTurns: started.chat.turnCount - 1 - context.includedTurns }) });
        for await (const event of events) {
          if (signal.aborted) break;
          if (event.type === 'text_delta') {
            if (progress.firstTextMs === null && event.text) progress.firstTextMs = Math.round(performance.now() - began);
            if (progress.assistantText.length + event.text.length > 1_000_000) throw new Error('Response exceeded limit');
            progress.assistantText += event.text;
            version++;
          }
          if (event.type === 'usage') { progress.usage = { inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens, totalTokens: event.usage.totalTokens }; version++; }
          if (event.type === 'error' || event.type === 'turn_started') throw new Error('Interrupted upstream response');
          if (event.type === 'done') {
            progress.state = 'complete'; progress.limited = event.finishReason === 'length';
            progress.durationMs = Math.round(performance.now() - began);
            clearInterval(checkpoint);
            if (!await persist()) break;
            finished = true;
          }
          await stream.writeSSE({ event: event.type, data: JSON.stringify(publicStreamEvent(event)) });
          if (finished) break;
        }
      } catch (error) {
        failure = error;
      } finally {
        clearInterval(checkpoint);
        if (!finished) {
          progress.state = disconnected || c.req.raw.signal.aborted ? 'stopped' : 'failed';
          progress.durationMs ??= Math.round(performance.now() - began);
          // Commit the terminal state before the browser cancels its terminal-event reader.
          await persist().catch(() => {});
          if (!disconnected && !c.req.raw.signal.aborted) await stream.writeSSE({ event: 'error', data: JSON.stringify(saveFailed ? storageError() : interruptedEvent(failure)) }).catch(() => {});
        }
        clearInterval(keepalive); controller.abort();
        finishTurn();
      }
    });
    response.headers.set('Cache-Control', 'no-store, max-age=0');
    return response;
  };

  return {
    /** Stops accepting replies, ends the running ones, and resolves once each has stored its final state. */
    async drain() {
      draining = true;
      for (const controller of active.values()) controller.abort();
      await Promise.allSettled([...running]);
    },
  };
}

function pagination(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new Sub2ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'Choose a valid page and page size.' });
  return Number(value);
}

function interruptedEvent(error?: unknown): PlaygroundEvent {
  if (error instanceof PlaygroundGatewayError && error.code === 'STREAM_IDLE_TIMEOUT') return { type: 'error', code: error.code, message: error.message };
  return { type: 'error', code: 'STREAM_INTERRUPTED', message: 'The response was interrupted. Any billed usage remains available in Usage.' };
}

// Even injected or future gateway implementations must cross an allowlist here.
function publicStreamEvent(event: PlaygroundEvent): PlaygroundEvent {
  switch (event.type) {
    case 'turn_started': throw new Error('Unexpected gateway metadata');
    case 'text_delta': return { type: 'text_delta', text: event.text };
    case 'usage': return { type: 'usage', usage: { inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens, totalTokens: event.usage.totalTokens } };
    case 'done': return { type: 'done', finishReason: event.finishReason };
    case 'error': return interruptedEvent();
  }
}

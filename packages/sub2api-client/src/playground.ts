import {
  createStreamIdleTimeout, DEFAULT_PLAYGROUND_REASONING, PLAYGROUND_OUTPUT_TOKENS, playgroundReasoningSchema,
  type ModelPrice, type PlaygroundChatInput, type PlaygroundEvent, type PlaygroundModel, type PlaygroundReasoning,
} from '@kineticrouter/portal-contract';
import { Sub2ApiError, asRecord, arrayValue } from './index.js';

export type OwnedPlaygroundKey = { id: string; key: string; groupId: string };
/** BFF-owned options, separate from the strict customer request contract. */
export type PlaygroundRequestOptions = { systemPrompt?: string };
export interface PlaygroundGateway {
  models(key: string, signal?: AbortSignal): Promise<PlaygroundModel[]>;
  billing(key: string, signal?: AbortSignal): Promise<unknown>;
  testVision?(key: string, model: string, image: string, answer: string, signal: AbortSignal): Promise<'supported' | 'unsupported' | 'inconclusive'>;
  testPrice?(key: string, model: string, signal: AbortSignal): Promise<string | null>;
  chat(key: string, input: PlaygroundChatInput, signal: AbortSignal, options?: PlaygroundRequestOptions): Promise<AsyncIterable<PlaygroundEvent>>;
}

export function readOwnedPlaygroundKey(value: unknown, userId: string, requestedId: string, now = Date.now()): OwnedPlaygroundKey {
  const raw = asRecord(value);
  if (String(raw.id) !== requestedId || String(raw.user_id) !== userId) {
    throw new Sub2ApiError({ status: 404, code: 'KEY_NOT_FOUND', message: 'The selected API key was not found.' });
  }
  const expiresAt = typeof raw.expires_at === 'string' ? Date.parse(raw.expires_at) : undefined;
  if (raw.status !== 'active' || (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= now))) {
    throw new Sub2ApiError({ status: 400, code: 'KEY_UNAVAILABLE', message: 'Choose an active API key that has not expired.' });
  }
  if (typeof raw.key !== 'string' || !raw.key || !/^[1-9]\d*$/.test(String(raw.group_id))) {
    throw new Sub2ApiError({ status: 400, code: 'KEY_UNAVAILABLE', message: 'Choose an API key assigned to a group.' });
  }
  return { id: requestedId, key: raw.key, groupId: String(raw.group_id) };
}

type GatewayFailure = 'http' | 'network' | 'response' | 'timeout';

/** Only locally authored messages and diagnostic categories, never upstream bodies. */
export class PlaygroundGatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly upstreamStatus?: number;
  readonly failure: GatewayFailure;

  constructor(status: number, failure: GatewayFailure = 'http') {
    const messages: Record<number, string> = {
      400: 'The model could not accept this request.', 401: 'The selected API key could not authenticate.',
      402: 'This key has insufficient credit for the request.', 403: 'This request is not allowed for the selected key. Check its access and IP restrictions.',
      404: 'This model or endpoint is unavailable.', 429: 'The selected key or model is at its request limit. Try again later.',
    };
    super(failure === 'timeout' ? 'The model stopped sending data for two minutes. Reload chat to recover saved text. Check Usage before retrying.'
      : failure === 'network' ? 'The model service could not be reached. Try again shortly.'
      : failure === 'response' ? 'The model service returned an unreadable response. Try again or choose another model.'
      : messages[status] ?? 'The model service could not complete this request. Try again shortly or choose another model.');
    this.name = 'PlaygroundGatewayError';
    // A gateway API-key rejection is separate from the console login session.
    this.status = failure === 'timeout' ? 504 : status === 401 ? 403 : status >= 400 && status < 500 ? status : 502;
    this.code = failure === 'timeout' ? 'STREAM_IDLE_TIMEOUT' : status === 401 ? 'PLAYGROUND_KEY_REJECTED' : 'PLAYGROUND_REQUEST_FAILED';
    this.upstreamStatus = failure === 'http' ? status : undefined;
    this.failure = failure;
  }
}

const gatewayError = (status: number, failure: GatewayFailure = 'response') => new PlaygroundGatewayError(status, failure);

function explicitlyRejectsReasoning(value: unknown, effort: PlaygroundReasoning): boolean {
  const root = asRecord(value);
  const error = root.error === undefined ? root : asRecord(root.error);
  if (error.param != null && error.param !== 'reasoning_effort') return false;
  const namedParameter = error.param === 'reasoning_effort';
  if (namedParameter && typeof error.code === 'string' && ['unsupported_parameter', 'unknown_parameter', 'unrecognized_parameter'].includes(error.code)) return true;
  const message = typeof error.message === 'string' ? error.message.toLowerCase().replace(/["'`]/g, '').replace(/\s+/g, ' ') : '';
  if (/\b(?:unsupported|unknown|unrecognized) (?:request )?(?:parameter|argument|field)(?: supplied)?[: ]+reasoning_effort\b/.test(message)
    || /\breasoning_effort (?:parameter )?(?:is )?(?:not supported|unsupported|not recognized)\b/.test(message)
    || /\bdoes not support (?:the )?(?:parameter )?reasoning_effort\b/.test(message)) return true;
  // Only a rejection of the requested level warrants a second attempt.
  const rejected = message.match(/\breasoning_effort does not support (?:the value )?(\w+)\b/)?.[1]
    ?? message.match(/\bunsupported value[: ]+(\w+) for (?:the )?(?:parameter )?reasoning_effort\b/)?.[1]
    ?? message.match(/\breasoning_effort[: ]+(\w+) (?:is )?(?:not supported|unsupported)\b/)?.[1]
    ?? (namedParameter ? message.match(/\bunsupported value[: ]+(low|medium|high)\b/)?.[1]
      ?? message.match(/\b(low|medium|high) (?:is )?(?:not supported|unsupported)\b/)?.[1] : undefined);
  return rejected !== undefined ? rejected === effort : namedParameter && error.code === 'unsupported_value';
}

/** Inspect a small provider response without buffering arbitrary upstream bodies. */
async function boundedJson(response: Response, signal: AbortSignal, onActivity: () => void): Promise<unknown> {
  const maximum = 8 * 1024;
  if (!response.body || response.body.locked || Number(response.headers.get('content-length')) > maximum) {
    if (!response.body?.locked) void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    return false;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let size = 0;
  let text = '';
  try {
    signal.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength) onActivity();
      size += chunk.value.byteLength;
      if (size > maximum) return false;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    signal.throwIfAborted();
    return false;
  } finally {
    signal.removeEventListener('abort', cancel);
    // Cancellation must not extend the shared request deadline, even for a broken body.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * True for a host that is only reachable inside the deployment: a Docker service
 * or container name, loopback, or a private network address. Plain HTTP is
 * acceptable there and nowhere else, because API keys travel on these requests.
 */
export function isPrivateServiceHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return true;
  // A name without a dot is resolved by the container network, not public DNS.
  if (/^[a-z]([a-z0-9_-]*[a-z0-9])?$/.test(host)) return true;
  const address = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (address) {
    const first = Number(address[1]), second = Number(address[2]);
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
  }
  return host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host);
}

/** An upstream may be reached over HTTPS anywhere, or over HTTP on a private host. */
export function isSafeUpstreamUrl(url: URL): boolean {
  return (url.protocol === 'https:' || (url.protocol === 'http:' && isPrivateServiceHost(url.hostname))) && !url.username && !url.password;
}

export class PlaygroundClient implements PlaygroundGateway {
  private readonly baseUrl: string;
  constructor(baseUrl: string, private readonly fetcher: typeof fetch = fetch) {
    const url = new URL(baseUrl);
    if (!isSafeUpstreamUrl(url) || url.search || url.hash) throw new Error('A fixed inference base URL is required: HTTPS, or HTTP to a private service host.');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async fetchResponse(path: string, key: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    try {
      const response = await this.fetcher(`${this.baseUrl}/${path}`, {
        ...init, headers: { Authorization: `Bearer ${key}`, Accept: new Headers(init.headers).get('accept') ?? (path === 'chat/completions' ? 'text/event-stream' : 'application/json'), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
        redirect: 'manual', signal: signal ?? AbortSignal.timeout(12_000),
      });
      if (signal?.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted(); }
      return response;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof PlaygroundGatewayError) throw error;
      throw gatewayError(502, 'network');
    }
  }

  private async request(path: string, key: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const response = await this.fetchResponse(path, key, init, signal);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw gatewayError(response.status, 'http'); }
    return response;
  }

  async models(key: string, signal?: AbortSignal): Promise<PlaygroundModel[]> {
    const response = await this.request('models', key, {}, signal);
    const raw = asRecord(await response.json().catch(() => null));
    if (!Array.isArray(raw.data)) throw gatewayError(502);
    const seen = new Set<string>();
    return raw.data.flatMap(value => {
      const item = asRecord(value);
      if (typeof item.id !== 'string' || !item.id || item.id.length > 200 || /[\x00-\x1f\x7f]/.test(item.id) || seen.has(item.id)) return [];
      seen.add(item.id);
      // Model labels are the requested model IDs; internal reasoning manifests
      // and provider-specific model metadata are deliberately not serialized.
      return [{ id: item.id, name: item.id }];
    });
  }

  async testVision(key: string, model: string, image: string, answer: string, signal: AbortSignal) {
    const response = await this.fetchResponse('chat/completions', key, {
      method: 'POST', headers: { Accept: 'application/json' },
      body: JSON.stringify({ model, stream: false, max_completion_tokens: 32, messages: [{ role: 'user', content: [
        { type: 'text', text: 'Read the six squares from left to right. Return only their six initials, using R for red, B for blue, G for green, Y for yellow.' },
        { type: 'image_url', image_url: { url: image } },
      ] }] }),
    }, signal);
    const body = asRecord(await boundedJson(response, signal, () => {}));
    if (response.status === 400 || response.status === 422) {
      const error = asRecord(body.error);
      const reason = String(error.message ?? body.message ?? '');
      if (error.code === 'unsupported_image_input' || /(?:does not support|cannot accept) (?:[a-z]+ ){0,2}(?:images?\b|vision\b)|(?:image(?:s| input|_url)?|vision) (?:is |are )?(?:not supported|unsupported) (?:by|for|on) (?:this |the )?model/i.test(reason)) return 'unsupported' as const;
    }
    if (!response.ok) return 'inconclusive' as const;
    const choice = asRecord(arrayValue(body.choices)[0]);
    const content = asRecord(choice.message).content;
    return typeof content === 'string' && content.toUpperCase().replace(/[\s,.-]+/g, '') === answer
      ? 'supported' as const : 'inconclusive' as const;
  }

  // Explicit admin action. One small request, no automatic retries, never retain the reply.
  async testPrice(key: string, model: string, signal: AbortSignal): Promise<string | null> {
    const response = await this.request('chat/completions', key, {
      method: 'POST', headers: { Accept: 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_completion_tokens: 16, stream: false }),
    }, signal);
    const requestId = response.headers.get('x-client-request-id');
    // Drain the bounded, non-streaming completion so upstream accounting can finish.
    await response.body?.pipeTo(new WritableStream({ write() {} }), { signal }).catch(() => {});
    return requestId && /^[a-zA-Z0-9._-]{1,120}$/.test(requestId) ? 'client:' + requestId : null;
  }

  async billing(key: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.request('sub2api/billing', key, {}, signal);
    return response.json();
  }

  async chat(key: string, input: PlaygroundChatInput, signal: AbortSignal, options?: PlaygroundRequestOptions): Promise<AsyncIterable<PlaygroundEvent>> {
    const messages = [
      ...(options?.systemPrompt ? [{ role: 'system', content: options.systemPrompt }] : []),
      ...input.messages.map(message => ({ role: message.role, content: message.content })),
    ];
    const effort = input.reasoningEffort === undefined ? DEFAULT_PLAYGROUND_REASONING : playgroundReasoningSchema.parse(input.reasoningEffort);
    const body = { model: input.model, messages, stream: true, stream_options: { include_usage: true }, max_completion_tokens: PLAYGROUND_OUTPUT_TOKENS };
    const idle = createStreamIdleTimeout(signal, 120_000, gatewayError(504, 'timeout'));
    try {
      let response = await this.fetchResponse('chat/completions', key, {
        method: 'POST', body: JSON.stringify({ ...body, reasoning_effort: effort }),
      }, idle.signal);
      idle.signal.throwIfAborted();
      idle.touch();
      if (!response.ok) {
        const validationRejection = response.status === 400 || response.status === 422;
        const useDefault = validationRejection && explicitlyRejectsReasoning(await boundedJson(response, idle.signal, idle.touch), effort);
        if (!useDefault) {
          if (!validationRejection) await response.body?.cancel().catch(() => {});
          throw gatewayError(response.status, 'http');
        }
        // One compatibility retry before streaming, sharing cancellation and the idle watchdog.
        response = await this.request('chat/completions', key, { method: 'POST', body: JSON.stringify(body) }, idle.signal);
        idle.touch();
      }
      if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
        await response.body?.cancel().catch(() => {}); throw gatewayError(502);
      }
      const events = publicChatEvents(response.body, idle.signal, idle.touch);
      return (async function* () {
        try { yield* events; }
        finally { idle.dispose(); }
      })();
    } catch (error) {
      idle.dispose();
      idle.signal.throwIfAborted();
      throw error;
    }
  }
}

async function* sseData(body: ReadableStream<Uint8Array>, signal: AbortSignal, onActivity: () => void): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let dataSize = 0;
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw signal.reason;
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.value?.byteLength) onActivity();
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        if (newline > 256 * 1024) throw gatewayError(502);
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line === '') { if (data.length) yield data.join('\n'); data = []; dataSize = 0; }
        else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '');
          dataSize += value.length + (data.length ? 1 : 0);
          if (dataSize > 256 * 1024) throw gatewayError(502);
          data.push(value);
        }
      }
      if (buffer.length > 256 * 1024) throw gatewayError(502);
      if (chunk.done) return; // Unterminated frames are never presented as complete.
    }
  } finally { signal.removeEventListener('abort', cancel); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function* publicChatEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal, onActivity: () => void = () => {}): AsyncGenerator<PlaygroundEvent> {
  let finishReason: 'stop' | 'length' | 'content_filter' | 'other' | undefined;
  for await (const data of sseData(body, signal, onActivity)) {
    if (data === '[DONE]') {
      if (!finishReason) throw gatewayError(502);
      yield { type: 'done', finishReason };
      return;
    }
    let raw: Record<string, unknown>;
    try { raw = asRecord(JSON.parse(data)); } catch { throw gatewayError(502); }
    if (raw.error || raw.type === 'error') throw gatewayError(502);
    const choice = asRecord(arrayValue(raw.choices).find(value => asRecord(value).index === 0));
    const delta = asRecord(choice.delta);
    if (typeof delta.content === 'string' && delta.content) yield { type: 'text_delta', text: delta.content };
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = ['stop', 'length', 'content_filter'].includes(String(choice.finish_reason)) ? choice.finish_reason as 'stop' | 'length' | 'content_filter' : 'other';
    }
    const usage = asRecord(raw.usage);
    const counts = [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens];
    if (counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) {
      yield { type: 'usage', usage: { inputTokens: counts[0] as number, outputTokens: counts[1] as number, totalTokens: counts[2] as number } };
    }
  }
  throw gatewayError(502);
}

export function unavailableModelPrice(model: string): ModelPrice {
  return { status: 'unavailable', model, message: 'Current model prices are unavailable. Actual billed costs remain available in Usage.' };
}

// v0.1.183 model-plaza token pricing is in USD/token and uses the gateway's
// context-price schedule. We only display fully resolved, flat token prices.
// This adapter formats a quote; it never computes or writes a usage charge.
export function publicModelPrice(plazaValue: unknown, billingValue: unknown, key: OwnedPlaygroundKey, model: string): ModelPrice {
  const unavailable = unavailableModelPrice(model);
  const groups = arrayValue(asRecord(plazaValue).groups).map(asRecord).filter(group => String(group.id) === key.groupId);
  if (groups.length !== 1) return unavailable;
  const group = groups[0]!;
  const models = arrayValue(group.models).map(asRecord).filter(item => item.name === model);
  if (models.length !== 1) return unavailable;
  const item = models[0]!;
  const pricing = asRecord(item.pricing);
  const billing = asRecord(billingValue);
  if (billing.object !== 'sub2api.key_billing' || billing.schema_version !== 1 || billing.billing_scope !== 'token'
    || billing.peak_rate_enabled !== false || group.peak_rate_enabled !== false
    || pricing.billing_mode !== 'token' || !Array.isArray(pricing.intervals) || pricing.intervals.length !== 0
    || item.long_context_basis || item.time_pricing || group.platform !== 'openai' || item.platform !== 'openai') return unavailable;
  const observedAt = typeof billing.observed_at === 'string' ? billing.observed_at : '';
  if (!Number.isFinite(Date.parse(observedAt))) return unavailable;
  const multiplier = decimal(billing.effective_rate_multiplier);
  const input = decimal(pricing.input_price);
  const output = decimal(pricing.output_price);
  if (!multiplier || !input || !output) return unavailable;
  const optionalPrice = (value: unknown) => {
    const parsed = decimal(value);
    return parsed ? multiply(parsed, multiplier, 6) : undefined;
  };
  return { status: 'available', model, currency: 'USD', unit: 'million_tokens', input: multiply(input, multiplier, 6), output: multiply(output, multiplier, 6),
    cacheRead: optionalPrice(pricing.cache_read_price), cacheWrite: optionalPrice(pricing.cache_write_price), observedAt };
}

/** Decimal multiplication for rate cards, including explicit zero and scientific notation. */
export function priceProduct(value: unknown, factor: unknown = 1, unitExponent = 0): string | undefined {
  const amount = decimal(value), multiplier = decimal(factor);
  return amount && multiplier ? multiply(amount, multiplier, unitExponent) : undefined;
}

type Decimal = { coefficient: bigint; scale: number };
function decimal(value: unknown): Decimal | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const source = String(value);
  if (source.length > 80) return undefined;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(source);
  if (!match) return undefined;
  const exponent = Number(match[3] ?? 0);
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 30) return undefined;
  return { coefficient: BigInt(match[1]! + (match[2] ?? '')), scale: (match[2]?.length ?? 0) - exponent };
}
function multiply(a: Decimal, b: Decimal, unitExponent: number): string {
  const value = (a.coefficient * b.coefficient).toString();
  const scale = a.scale + b.scale - unitExponent;
  if (scale <= 0) return value === '0' ? '0' : value + '0'.repeat(-scale);
  const padded = value.padStart(scale + 1, '0');
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`.replace(/\.?0+$/, '') || '0';
}

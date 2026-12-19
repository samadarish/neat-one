import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import type { ApiKey, LiveTraffic, LiveTrafficError, LiveTrafficKey, LiveTrafficRequest, UsageError, UsageEvent } from '@kineticrouter/portal-contract';

/** Reads per minute one browser session may make; the card asks once per poll, so this only stops runaway clients. */
export const LIVE_TRAFFIC_READS_PER_MINUTE = 60;

export const liveKey = (key: Pick<ApiKey, 'id' | 'name' | 'currentConcurrency'>): LiveTrafficKey => ({ id: key.id, name: key.name, running: Math.max(0, Math.round(key.currentConcurrency || 0)) });

export const liveRequest = (event: UsageEvent): LiveTrafficRequest => ({
  id: event.id,
  createdAt: event.createdAt,
  apiKeyName: event.apiKeyName ?? '',
  model: event.model,
  inputTokens: event.inputTokens,
  outputTokens: event.outputTokens,
  cacheReadTokens: event.cacheReadTokens,
  cacheCreationTokens: event.cacheCreationTokens,
  ...(event.firstTokenMs === undefined ? {} : { firstTokenMs: event.firstTokenMs }),
  ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
  ...(event.stream === undefined ? {} : { stream: event.stream }),
});

/** The upstream message and body stay on the server; the card only needs where and why. */
export const liveError = (error: Pick<UsageError, 'id' | 'createdAt' | 'keyName' | 'model' | 'statusCode' | 'category'>): LiveTrafficError => ({
  id: error.id, createdAt: error.createdAt, apiKeyName: error.keyName ?? '', model: error.model, statusCode: error.statusCode, category: error.category,
});

export type LiveTrafficSettings = {
  /** How long one upstream read serves every viewer of an account. */
  pollMs: number;
  /** Failed requests are read on every Nth refresh. */
  errorsEvery: number;
  /** How long the last figures are held after sub2api answers 429. */
  backoffMs: number;
  /** An account nobody has asked about for this long is forgotten. */
  idleMs: number;
  /** Upper bound on accounts held in memory at once. */
  maxAccounts: number;
};

/** Reads one account's live state from sub2api. `errors` resolves to null when the account cannot see failed requests. */
export type LiveTrafficSource = {
  keys(): Promise<LiveTrafficKey[]>;
  requests(): Promise<LiveTrafficRequest[]>;
  errors(): Promise<LiveTrafficError[] | null>;
};

type Account = {
  snapshot?: LiveTraffic;
  fetchedAt: number;
  holdUntil: number;
  refreshes: number;
  lastRead: number;
  errors: LiveTrafficError[] | null;
  pending?: Promise<LiveTraffic>;
};

/**
 * Keeps sub2api traffic from the Live traffic card to one read per account per poll interval,
 * however many tabs, dialogs or pop-out windows that account has open. Reads happen only while
 * someone asks, so an account nobody is watching costs nothing.
 */
export class LiveTrafficService {
  private readonly accounts = new Map<string, Account>();

  constructor(private readonly settings: LiveTrafficSettings, private readonly now: () => number = Date.now) {}

  async read(accountId: string, source: LiveTrafficSource): Promise<LiveTraffic> {
    const now = this.now();
    this.makeRoom(now, !this.accounts.has(accountId));
    let account = this.accounts.get(accountId);
    if (!account) {
      account = { fetchedAt: 0, holdUntil: 0, refreshes: 0, lastRead: now, errors: null };
    } else {
      // Keep the map in last-read order, including reads that join a pending refresh.
      this.accounts.delete(accountId);
    }
    this.accounts.set(accountId, account);
    account.lastRead = now;
    if (account.snapshot && (now - account.fetchedAt < this.settings.pollMs || account.holdUntil > now)) return this.view(account, now);
    if (account.pending) return account.pending;
    const current = account;
    const pending = this.refresh(current, source).finally(() => {
      if (current.pending === pending) current.pending = undefined;
      // All slots may have been busy when this read started.
      if (this.accounts.size > this.settings.maxAccounts) this.makeRoom(this.now(), false);
    });
    current.pending = pending;
    return pending;
  }

  /** Accounts currently held, for tests and diagnostics. */
  get size(): number { return this.accounts.size; }

  private async refresh(account: Account, source: LiveTrafficSource): Promise<LiveTraffic> {
    const readErrors = account.refreshes % this.settings.errorsEvery === 0;
    account.refreshes += 1;
    try {
      const [keys, requests, errors] = await Promise.all([
        source.keys(),
        source.requests(),
        readErrors ? source.errors() : Promise.resolve(undefined),
      ]);
      if (errors !== undefined) account.errors = errors;
      const now = this.now();
      account.fetchedAt = now;
      account.holdUntil = 0;
      account.snapshot = { generatedAt: new Date(now).toISOString(), pollMs: this.settings.pollMs, limited: false, keys, requests, errors: account.errors };
      return this.view(account, now);
    } catch (error) {
      if (!(error instanceof Sub2ApiError) || error.status !== 429) throw error;
      // The account's upstream allowance is spent: hold what we have and let it recover.
      const now = this.now();
      account.holdUntil = now + this.settings.backoffMs;
      account.snapshot ??= { generatedAt: new Date(now).toISOString(), pollMs: this.settings.pollMs, limited: true, keys: [], requests: [], errors: null };
      account.fetchedAt = now;
      return this.view(account, now);
    }
  }

  private view(account: Account, now: number): LiveTraffic {
    const snapshot = account.snapshot!;
    const held = account.holdUntil > now;
    return {
      ...snapshot,
      limited: held,
      // While held, the console waits out the hold instead of asking every few seconds.
      pollMs: held ? Math.max(this.settings.pollMs, account.holdUntil - now) : this.settings.pollMs,
    };
  }

  private makeRoom(now: number, adding: boolean) {
    const target = this.settings.maxAccounts - Number(adding);
    for (const [id, account] of this.accounts) {
      // Everything after the first recent entry was read at least as recently.
      if (this.accounts.size <= target && now - account.lastRead <= this.settings.idleMs) break;
      if (!account.pending) this.accounts.delete(id);
    }
  }
}

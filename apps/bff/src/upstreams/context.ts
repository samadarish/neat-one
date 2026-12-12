import type { DashboardSettings, Funding } from '@kineticrouter/portal-contract/upstreams';
import { usdPerRawUnit, type ListingStarts, type NormalizedSync } from '@kineticrouter/upstream-client';
import type { BrowserSessions } from './browser-session.js';
import type { BrowserRelay } from './relay.js';
import type { DemoPanels } from './fixtures/panels.js';
import type { CredentialBox } from './secrets.js';
import type { ProviderSnapshot, UpstreamRecord, UpstreamStore } from './store.js';

/**
 * What the provider services share (service.ts, sync.ts, price-history.ts,
 * connection.ts): the store, the sealed sign-ins, the demo's sample panels,
 * and one lock per provider.
 */
export type UpstreamContext = {
  readonly store: UpstreamStore;
  readonly credentials: CredentialBox;
  /** Sub2API sign-ins handed over from the browser, kept alive by renewing them (browser-session.ts). */
  readonly sessions: BrowserSessions;
  /** Sub2API sign-ins kept in the owner's Chrome, whose panels are read through it (relay.ts). */
  readonly relay: BrowserRelay;
  /** Demo mode only: which sample panel answers for each provider. Undefined in live mode. */
  readonly demo?: DemoPanels;
  /**
   * Loads one provider, changes it and saves it, under that provider's lock,
   * so two changes at once never undo each other. Other writes about the
   * provider (snapshot, logs, sync points) belong inside `change` too: it runs
   * only while the provider exists. 404 when it does not. `seal`, given the
   * changed record, returns a new sealed sign-in to keep with it (undefined
   * keeps the stored one, null removes it).
   */
  edit(id: string, change: (record: UpstreamRecord) => void | Promise<void>, seal?: (record: UpstreamRecord) => string | null | undefined): Promise<UpstreamRecord>;
};

/** One provider with what its pages are built from, loaded once per request. */
export type LoadedProvider = {
  record: UpstreamRecord;
  snapshot?: ProviderSnapshot;
  /** The latest read as the pages use it (price-history.ts `currentSync`): undefined before the first good sync. */
  sync?: NormalizedSync;
  /** When each of its listed prices began (price-history.ts `listingStartsOf`): only requests since confirm one. */
  listings?: ListingStarts;
};

/**
 * The funding as it applies: a New API panel shown in ¥ is worth its own
 * exchange rate in ¥ per raw unit; everywhere else a shown unit is a raw unit.
 */
export function fundingOf(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined): Funding {
  const display = snapshot?.sync.display;
  const unitsPerRawUnit = record.platform === 'newapi' && record.funding.unit === 'CNY' ? display?.cnyPerRawUnit ?? record.funding.unitsPerRawUnit : 1;
  return { ...record.funding, unitsPerRawUnit };
}

/** What one raw panel unit really cost you, in US dollars. */
export function usdPerRawOf(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined, settings: DashboardSettings): number {
  return usdPerRawUnit(fundingOf(record, snapshot), settings.usdPerCny);
}

/** Runs tasks one at a time per key, in the order they arrive. Process-local: the BFF runs as one process. Not re-entrant. */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try { return await task(); }
    finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

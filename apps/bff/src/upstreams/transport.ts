import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import type { PlatformAdapter } from '@kineticrouter/upstream-client';
import { payloadsFor } from './fixtures/demo.js';
import { DemoPanels } from './fixtures/panels.js';
import type { PanelWire } from './ops.js';
import type { SafeFetch } from './safe-fetch.js';
import type { StoredAuth, UpstreamRecord } from './store.js';

/** A failure reaching or signing in to a provider's panel, worded for the dashboard. */
export class TransportError extends Error {
  constructor(readonly code: 'AUTH_REJECTED' | 'UNREACHABLE' | 'TIMEOUT' | 'UNEXPECTED_REPLY', message: string) { super(message); }
}

/** One provider as a transport sees it: its record, its opened sign-in, and a way to keep a renewed one. */
export type TransportTarget = {
  record: UpstreamRecord;
  auth: StoredAuth;
  /**
   * Seals and keeps a changed sign-in, such as a renewed Sub2API token bundle.
   * Absent when nothing may be kept (Test connection of an unsaved provider).
   */
  saveAuth?(auth: StoredAuth): Promise<void>;
  /** A sign-in handed over from the browser (`browser_session`): its tokens come from here, never from `auth`. */
  session?: SessionHandle;
  /** A sign-in kept in the owner's Chrome (relay.ts): every panel call goes through Chrome, which adds the sign-in itself. */
  relay?: PanelRelay;
};

/** How a read reaches a panel whose sign-in is kept in Chrome (relay.ts BrowserRelay.panel). */
export interface PanelRelay {
  /** Stands in for the guarded fetch: the call is made by Chrome. */
  fetch: SafeFetch;
  /** The panel refused the sign-in kept in Chrome (`code`: its reason): the provider needs Connect again. Returns the error to report. */
  end(code: string | undefined): Promise<TransportError>;
}

/**
 * The server's own token pair for a sign-in handed over from the browser
 * (browser-session.ts), as one read uses it. Renewals are shared with every
 * other read of the provider and stored before they are used; the panel is
 * never signed out.
 */
export interface SessionHandle {
  /** An access token to use now, renewed first when it expires within 10 minutes. */
  token(): Promise<string>;
  /** The panel said `used` expired (401 TOKEN_EXPIRED): a newer token, renewed unless another read renewed it already. */
  renew(used: string): Promise<string>;
  /** Whether `token` came from a renewal this handle made: a 401 for it means the panel refused the renewed sign-in. */
  renewed(token: string): boolean;
  /**
   * The panel refused `used` for good (`code`: its reason, such as
   * SESSION_BINDING_MISMATCH, or AFTER_REFRESH): the provider is marked as
   * needing Connect again, with why, and nothing calls the panel until then.
   * Always throws the TransportError to report.
   */
  end(used: string, code: string | undefined): Promise<never>;
}

/** Reads newer than these (a log id or time, as the panel pages them): incremental log reads. */
export type ReadOptions = { since?: { logs?: string | number; errors?: string | number } };

/**
 * Makes the reads an adapter lists and returns their replies under the
 * adapter's endpoint keys, in the shapes the fixtures use (paged logs merged
 * into one envelope), so the adapters stay as they are. Failures are
 * TransportErrors: a provider's 401 or 403 never leaves as a Sub2ApiError.
 */
export interface UpstreamTransport {
  readAll(target: TransportTarget, adapter: PlatformAdapter, now: number, options?: ReadOptions): Promise<Record<string, unknown>>;
}

/**
 * How a change reaches providers' panels (Stage 3): the providers' locks,
 * taken for the whole run (a sync and a change must never renew one sign-in
 * at once), and one wire per provider, whose stored sign-in `load` opens on
 * its first request. HttpTransport in live mode; fixtures/fake-panels.ts
 * FakePanels in demo mode and tests.
 */
export interface PanelAccess {
  hold(providers: Array<{ id: string; name: string }>): Promise<{ release(): void }>;
  wire(provider: { id: string; name: string; platform: Platform }, load: () => Promise<TransportTarget>): PanelWire;
}

/** Answers from the demo fixtures, with a realistic delay. Ignores `since`: a sample panel always answers in full. */
export class FixtureTransport implements UpstreamTransport {
  constructor(
    private readonly latencyMs: () => number = () => 600 + Math.random() * 900,
    /** Which sample panel answers for each provider. */
    readonly panels: DemoPanels = new DemoPanels(),
  ) {}

  async readAll({ record, auth }: TransportTarget, adapter: PlatformAdapter, now: number): Promise<Record<string, unknown>> {
    const delay = this.latencyMs();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    if (/(^|\.)(fail|offline)\./.test(new URL(record.baseUrl).hostname)) throw new TransportError('UNREACHABLE', 'The panel did not answer. Check the address and try again.');
    if (auth.method === 'browser_session' || auth.method === 'browser_relay') throw new TransportError('UNEXPECTED_REPLY', 'Demo mode signs in to no panel: Connect works in live mode only.');
    if (record.credentialsRejected) {
      throw new TransportError('AUTH_REJECTED', auth.method === 'password'
        ? 'Sign-in rejected: check the sign-in name and password.'
        : 'Access token rejected: it may have expired or lack the needed scopes.');
    }
    const payloads = payloadsFor(this.panels.kindFor(record.id, record.platform), now);
    for (const endpoint of adapter.endpoints) if (!endpoint.optional && !(endpoint.key in payloads)) throw new TransportError('UNEXPECTED_REPLY', `The panel gave no reply for ${endpoint.path}.`);
    return payloads;
  }
}

import { Client, Pool, type PoolClient } from 'pg';
import type { DashboardSettings, OverviewChange } from '@kineticrouter/portal-contract/upstreams';
import { totalKey, type GroupCheck, type KeyEvidence, type OwnError, type OwnUsage, type UsageTotal, type UsedModel } from '@kineticrouter/upstream-client';
import { logStorageFailure } from '../logger.js';
import { UpstreamsError } from './errors.js';
import { ingestTraffic, trafficCut, type OwnCursors, type OwnErrorList, type OwnTraffic, type OwnTrafficBatch, type TrafficCursor, type TrafficTables } from './traffic.js';
import {
  CHANGE_LOG_KEPT, OVERVIEW_STATES, UNFINISHED_STATES, DEFAULT_SETTINGS, LOGS_READ_LIMIT, SYNC_POINTS_KEPT, providerMissing, recentFrom, settingsChanged,
  type ConnectTicketResult, type MergeLogsOptions, type KeptSnapshot, type OwnerChoices, type ProviderEntry, type ProviderLog, type ProviderLogKind, type ProviderSnapshot,
  type SettingsValues, type StoredConnectTicket, type StoredPriceChange, type StoredSyncPoint, type UpstreamRecord, type UpstreamStore,
  type AccountKeyChoice, type ChangeRecord, type ChangeRun, type LockHolder, type MadeItem, type MadeWrite, type SpendReservation, type SpendReservationInput, type SpendRow, type WriteLease,
  emptyBackgroundStatus, type BackgroundStatus, type RunnerHolder, type RunnerLease,
} from './store.js';
import type { StepRecord } from './ops.js';

/**
 * The provider dashboard's store in PostgreSQL, for live mode. The same
 * semantics as MemoryUpstreamStore (test/upstreams-store.test.ts runs one
 * suite against both), on the pattern of ../support-postgres.ts:
 *
 * - tables `kr_upstreams_*`, made on first use under one advisory lock;
 * - a few indexed columns and the record itself in `data jsonb`; a provider's
 *   sealed sign-in in its own `credentials` column, never inside `data`;
 * - Connect tickets (connect.ts) in plain columns, with only the SHA-256 of
 *   their secret; claiming one is a single conditional UPDATE;
 * - times are kept as the ISO text the services use, compared as text in the
 *   "C" collation, exactly as the memory store compares them;
 * - each call is one transaction; bulk writes go in bounded batches so every
 *   statement stays well inside the 5 s statement timeout;
 * - a failure is logged (logStorageFailure) and answers 503; the dashboard's
 *   own errors (404, 409) pass through.
 */

const schema = `
CREATE TABLE IF NOT EXISTS kr_upstreams_providers (
 id text PRIMARY KEY, position bigint GENERATED ALWAYS AS IDENTITY, created_at text COLLATE "C" NOT NULL,
 data jsonb NOT NULL, credentials text
);
CREATE INDEX IF NOT EXISTS kr_upstreams_providers_order ON kr_upstreams_providers(created_at, position);
CREATE TABLE IF NOT EXISTS kr_upstreams_snapshots (
 upstream_id text PRIMARY KEY REFERENCES kr_upstreams_providers(id) ON DELETE CASCADE, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS kr_upstreams_sync_points (
 upstream_id text NOT NULL REFERENCES kr_upstreams_providers(id) ON DELETE CASCADE,
 at text COLLATE "C" NOT NULL, last_seen_at text COLLATE "C" NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (upstream_id, at)
);
CREATE TABLE IF NOT EXISTS kr_upstreams_logs (
 upstream_id text NOT NULL REFERENCES kr_upstreams_providers(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind IN ('usage','error','test')), id text COLLATE "C" NOT NULL,
 at text COLLATE "C" NOT NULL, group_name text, model text NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (upstream_id, kind, id)
);
CREATE INDEX IF NOT EXISTS kr_upstreams_logs_time ON kr_upstreams_logs(upstream_id, kind, at, id);
CREATE TABLE IF NOT EXISTS kr_upstreams_price_changes (
 upstream_id text NOT NULL REFERENCES kr_upstreams_providers(id) ON DELETE CASCADE,
 id text COLLATE "C" NOT NULL, at text COLLATE "C" NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (upstream_id, id)
);
CREATE INDEX IF NOT EXISTS kr_upstreams_price_changes_time ON kr_upstreams_price_changes(at DESC, id);
CREATE TABLE IF NOT EXISTS kr_upstreams_state (
 key text PRIMARY KEY CHECK (key IN ('settings','choices','write_lock','background')), revision integer NOT NULL, data jsonb NOT NULL
);
DO $state$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kr_upstreams_state_key_check' AND conrelid = 'kr_upstreams_state'::regclass
   AND pg_get_constraintdef(oid) NOT LIKE '%background%') THEN
  ALTER TABLE kr_upstreams_state DROP CONSTRAINT kr_upstreams_state_key_check;
  ALTER TABLE kr_upstreams_state ADD CONSTRAINT kr_upstreams_state_key_check CHECK (key IN ('settings','choices','write_lock','background'));
 END IF;
END $state$;
CREATE TABLE IF NOT EXISTS kr_upstreams_made (
 account_id text PRIMARY KEY, position bigint GENERATED ALWAYS AS IDENTITY, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS kr_upstreams_change_log (
 id text PRIMARY KEY, position bigint GENERATED ALWAYS AS IDENTITY, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS kr_upstreams_own_cursors (
 list text PRIMARY KEY CHECK (list IN ('usage','requestErrors','upstreamErrors')), data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS kr_upstreams_own_totals (
 at text COLLATE "C" NOT NULL, key text COLLATE "C" NOT NULL, group_id text NOT NULL, model text NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (at, key)
);
CREATE TABLE IF NOT EXISTS kr_upstreams_own_requests (
 id text COLLATE "C" PRIMARY KEY, at text COLLATE "C" NOT NULL, data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS kr_upstreams_own_requests_time ON kr_upstreams_own_requests(at);
CREATE TABLE IF NOT EXISTS kr_upstreams_own_errors (
 list text NOT NULL CHECK (list IN ('requestErrors','upstreamErrors')), id text COLLATE "C" NOT NULL,
 at text COLLATE "C" NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (list, id)
);
CREATE INDEX IF NOT EXISTS kr_upstreams_own_errors_time ON kr_upstreams_own_errors(list, at);
CREATE TABLE IF NOT EXISTS kr_upstreams_connect_tickets (
 id text PRIMARY KEY, upstream_id text NOT NULL REFERENCES kr_upstreams_providers(id) ON DELETE CASCADE,
 admin_id text NOT NULL, secret_hash text NOT NULL, panel_origin text NOT NULL,
 created_at text COLLATE "C" NOT NULL, expires_at text COLLATE "C" NOT NULL, used_at text COLLATE "C",
 state text NOT NULL CHECK (state IN ('waiting','working','connected','failed')), account text, message text
);
CREATE INDEX IF NOT EXISTS kr_upstreams_connect_tickets_expiry ON kr_upstreams_connect_tickets(expires_at);
CREATE TABLE IF NOT EXISTS kr_upstreams_key_evidence (
 account_id text COLLATE "C" PRIMARY KEY, upstream_id text NOT NULL, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS kr_upstreams_group_checks (
 account_id text COLLATE "C" PRIMARY KEY, upstream_id text NOT NULL, data jsonb NOT NULL
);
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS state text;
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS kind text;
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS admin_id text;
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS run_id text;
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS client_token text;
ALTER TABLE kr_upstreams_change_log ADD COLUMN IF NOT EXISTS updated_at text COLLATE "C";
CREATE INDEX IF NOT EXISTS kr_upstreams_change_log_open ON kr_upstreams_change_log(state) WHERE state IN ('applying','undoing');
CREATE UNIQUE INDEX IF NOT EXISTS kr_upstreams_change_log_client ON kr_upstreams_change_log(admin_id, client_token) WHERE client_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS kr_upstreams_change_steps (
 change_id text NOT NULL REFERENCES kr_upstreams_change_log(id) ON DELETE CASCADE,
 run text NOT NULL CHECK (run IN ('apply','undo')), attempt integer NOT NULL, position integer NOT NULL,
 state text NOT NULL CHECK (state IN ('planned','sent','done','failed','unknown','interrupted')),
 updated_at text COLLATE "C" NOT NULL, data jsonb NOT NULL,
 PRIMARY KEY (change_id, run, attempt, position)
);
CREATE TABLE IF NOT EXISTS kr_upstreams_made_items (
 id text PRIMARY KEY, position bigint GENERATED ALWAYS AS IDENTITY,
 change_id text NOT NULL, upstream_id text NOT NULL,
 purpose text NOT NULL CHECK (purpose IN ('setup','price_test','speed_test')),
 account_id text UNIQUE, key_id text,
 state text NOT NULL CHECK (state IN ('key','account','removed','leftover')),
 key_sealed text, data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS kr_upstreams_made_items_upstream ON kr_upstreams_made_items(upstream_id);
CREATE TABLE IF NOT EXISTS kr_upstreams_spend (
 change_id text NOT NULL, upstream_id text NOT NULL, day text COLLATE "C" NOT NULL,
 reserved_usd double precision NOT NULL, spent_usd double precision,
 state text NOT NULL CHECK (state IN ('reserved','settled')), updated_at text COLLATE "C" NOT NULL,
 PRIMARY KEY (change_id, upstream_id)
);
CREATE INDEX IF NOT EXISTS kr_upstreams_spend_day ON kr_upstreams_spend(day, upstream_id);
ALTER TABLE kr_upstreams_spend ADD COLUMN IF NOT EXISTS pending boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS kr_upstreams_spend_pending ON kr_upstreams_spend(upstream_id, day) WHERE pending;`;

/** One schema change at a time across BFF processes (741029118-741029120 are taken by the other stores). */
const SCHEMA_LOCK = 741029122;
/** One ingest of your Sub2API's traffic at a time across BFF processes, so a request read by two of them is counted once. */
const TRAFFIC_LOCK = 741029123;
/**
 * The one write lock of Stage 3's changes (design 7.6): a session lock, held
 * on its own connection for the whole run.
 */
export const WRITE_LOCK = 741029124;
/**
 * Stage 4's runner lock: only the BFF holding it runs the background work. A
 * session lock held for the life of the process on a client of its own,
 * outside the pool and the gate (tryRunnerLock).
 */
export const RUNNER_LOCK = 741029125;
/** Rows per INSERT: a few hundred kilobytes of JSON, far inside the statement timeout. */
const BATCH = 500;
/** Connections at most: the shared database allows 30 in all. The runner lock's own client is one more (5 in all). */
const CONNECTIONS = 4;

export function storageUnavailable(): UpstreamsError {
  return new UpstreamsError(503, 'UPSTREAMS_STORAGE_UNAVAILABLE', 'The provider dashboard’s storage is unavailable. Try again shortly.');
}

export function databaseMissing(): UpstreamsError {
  return new UpstreamsError(503, 'UPSTREAMS_DATABASE_MISSING', 'Live mode needs a database: set UPSTREAMS_DATABASE_URL (or SUPPORT_DATABASE_URL, PLAYGROUND_DATABASE_URL or ANALYTICS_DATABASE_URL).');
}

/**
 * JSON text for a jsonb column. PostgreSQL refuses the NUL character in jsonb,
 * so one a panel sent is replaced by U+FFFD (an escaped backslash before
 * "u0000" is left alone). A sync point's own NUL-joined keys are stored
 * without it (pointData).
 */
function json(value: unknown): string {
  const text = JSON.stringify(value);
  return text.includes('\\u0000') ? text.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1\\ufffd') : text;
}

/** Sync points key prices by `group\0model`: kept as [parts, prices] pairs, so nothing is lost. */
function pointData(point: StoredSyncPoint): unknown {
  return { multipliers: point.multipliers, base: Object.entries(point.base).map(([key, prices]) => [key.split('\u0000'), prices]) };
}
function pointFrom(row: { at: string; last_seen_at: string; data: { multipliers: StoredSyncPoint['multipliers']; base: Array<[string[], StoredSyncPoint['base'][string]]> } }): StoredSyncPoint {
  return { at: row.at, multipliers: row.data.multipliers, base: Object.fromEntries(row.data.base.map(([parts, prices]) => [parts.join('\u0000'), prices])), lastSeenAt: row.last_seen_at };
}

/** The last value for each key, in order. */
function unique<T>(items: T[], key: (item: T) => string): T[] {
  return [...new Map(items.map(item => [key(item), item])).values()];
}
function batches<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += BATCH) result.push(items.slice(index, index + BATCH));
  return result;
}

function cursorsFrom(rows: Array<{ list: keyof OwnCursors; data: TrafficCursor }>): OwnCursors {
  return Object.fromEntries(rows.map(row => [row.list, row.data])) as OwnCursors;
}

/** The traffic tables inside one ingest's transaction, every write in bounded batches. */
function trafficTables(client: PoolClient): TrafficTables {
  return {
    cursors: async () => cursorsFrom((await client.query('SELECT list, data FROM kr_upstreams_own_cursors')).rows),
    saveCursors: async cursors => {
      for (const [list, data] of Object.entries(cursors)) {
        if (data) await client.query('INSERT INTO kr_upstreams_own_cursors(list,data) VALUES($1,$2::jsonb) ON CONFLICT (list) DO UPDATE SET data=excluded.data', [list, json(data)]);
      }
    },
    requestIds: async since => new Set((await client.query<{ id: string }>('SELECT id FROM kr_upstreams_own_requests WHERE at >= $1', [since])).rows.map(row => row.id)),
    addRequests: async rows => {
      for (const batch of batches(rows)) {
        await client.query(`INSERT INTO kr_upstreams_own_requests(id,at,data)
          SELECT item->>'id', item->>'at', item FROM jsonb_array_elements($1::jsonb) AS item ON CONFLICT (id) DO NOTHING`, [json(batch)]);
      }
    },
    totals: async keys => {
      const found: UsageTotal[] = [];
      for (const batch of batches(keys)) {
        const result = await client.query<{ data: UsageTotal }>(`SELECT total.data FROM kr_upstreams_own_totals AS total
          JOIN unnest($1::text[], $2::text[]) AS wanted(at, key) ON total.at = wanted.at AND total.key = wanted.key`, [batch.map(item => item.at), batch.map(item => item.key)]);
        found.push(...result.rows.map(row => row.data));
      }
      return found;
    },
    saveTotals: async totals => {
      for (const batch of batches(totals)) {
        await client.query(`INSERT INTO kr_upstreams_own_totals(at,key,group_id,model,data)
          SELECT item->'total'->>'at', item->>'key', item->'total'->>'groupId', item->'total'->>'model', item->'total' FROM jsonb_array_elements($1::jsonb) AS item
          ON CONFLICT (at,key) DO UPDATE SET data=excluded.data`, [json(batch.map(total => ({ key: totalKey(total), total })))]);
      }
    },
    addErrors: async (list, rows) => {
      for (const batch of batches(rows)) {
        await client.query(`INSERT INTO kr_upstreams_own_errors(list,id,at,data)
          SELECT $1, item->>'id', item->>'at', item FROM jsonb_array_elements($2::jsonb) AS item ON CONFLICT (list,id) DO NOTHING`, [list, json(batch)]);
      }
    },
    prune: async cut => {
      const requests = await client.query('DELETE FROM kr_upstreams_own_requests WHERE at < $1', [cut.requestsBefore]);
      const totals = await client.query('DELETE FROM kr_upstreams_own_totals WHERE at < $1', [cut.totalsBefore]);
      const errors = await client.query('DELETE FROM kr_upstreams_own_errors WHERE at < $1', [cut.errorsBefore]);
      return (requests.rowCount ?? 0) + (totals.rowCount ?? 0) + (errors.rowCount ?? 0);
    },
  };
}

type TicketRow = {
  id: string; upstream_id: string; admin_id: string; secret_hash: string; panel_origin: string; created_at: string; expires_at: string;
  used_at: string | null; state: StoredConnectTicket['state']; account: string | null; message: string | null;
};
const TICKET_COLUMNS = 'id,upstream_id,admin_id,secret_hash,panel_origin,created_at,expires_at,used_at,state,account,message';
function ticketFrom(row: TicketRow): StoredConnectTicket {
  return {
    id: row.id, upstreamId: row.upstream_id, adminId: row.admin_id, secretHash: row.secret_hash, panelOrigin: row.panel_origin,
    createdAt: row.created_at, expiresAt: row.expires_at, usedAt: row.used_at, state: row.state, account: row.account, message: row.message,
  };
}

/**
 * Combine independent history reads issued together by the dashboard. Each slot
 * gets its own rows, including repeated provider IDs. Flush on the microtask
 * boundary, before any database I/O completes. Keep batches small because a
 * busy provider's entire usage window can be large. Never cache a result.
 */
function batchReads<Input, Row extends { slot: number }>(size: number, fetch: (inputs: Input[]) => Promise<Row[]>) {
  let pending: { inputs: Input[]; rows: Promise<Row[][]> } | undefined;
  return (input: Input): Promise<Row[]> => {
    if (!pending) {
      const inputs: Input[] = [];
      const rows = Promise.resolve().then(async () => {
        if (pending?.inputs === inputs) pending = undefined;
        const groups = inputs.map((): Row[] => []);
        for (const row of await fetch(inputs)) groups[row.slot - 1]!.push(row);
        return groups;
      });
      pending = { inputs, rows };
    }
    const { inputs, rows } = pending;
    const index = inputs.push(input) - 1;
    if (inputs.length === size) pending = undefined;
    return rows.then(groups => groups[index]!);
  };
}

/** At most `size` calls at once. The rest wait here, not in the pool's queue, which gives up after connectionTimeoutMillis. */
class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly size: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try { return await task(); }
    finally { release(); }
  }
  /** Takes a slot until the function returned is called (once). The write lock holds one for its whole run. */
  async acquire(): Promise<() => void> {
    if (this.active < this.size) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    };
  }
}

type ChangeRow = { id: string; data: Omit<ChangeRecord, 'steps'> };
type StepRow = { change_id: string; run: ChangeRun; attempt: number; data: StepRecord };
type MadeRow = { id: string; change_id: string; upstream_id: string; purpose: MadeItem['purpose']; account_id: string | null; key_id: string | null; state: MadeItem['state']; data: MadeItem['data']; has_key: boolean };
const MADE_COLUMNS = 'id,change_id,upstream_id,purpose,account_id,key_id,state,data,key_sealed IS NOT NULL AS has_key';
function madeFrom(row: MadeRow): MadeItem {
  return { id: row.id, changeId: row.change_id, upstreamId: row.upstream_id, purpose: row.purpose, accountId: row.account_id, keyId: row.key_id, state: row.state, data: row.data, hasSealedKey: row.has_key };
}
/** A change's own fields as kept in `data` (its steps are rows of their own). */
const changeData = ({ steps: _steps, ...entry }: ChangeRecord) => entry;
/** A row of kr_upstreams_spend as read. */
type SpendDbRow = { change_id: string; upstream_id: string; day: string; reserved_usd: number; spent_usd: number | null; state: 'reserved' | 'settled'; pending: boolean; updated_at: string };
const SPEND_COLUMNS = 'change_id, upstream_id, day, reserved_usd, spent_usd, state, pending, updated_at';
const spendFrom = (row: SpendDbRow): SpendRow => ({
  changeId: row.change_id, upstreamId: row.upstream_id, day: row.day, reservedUsd: Number(row.reserved_usd),
  spentUsd: row.spent_usd === null ? null : Number(row.spent_usd), state: row.state, pending: Boolean(row.pending), updatedAt: row.updated_at,
});
/** PostgreSQL's unique_violation. */
const isUniqueViolation = (error: unknown): error is { constraint?: string } => Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === '23505';
const clientTokenUsed = () => new UpstreamsError(409, 'CLIENT_TOKEN_USED', 'This click already started a change.');

export class PostgresUpstreamStore implements UpstreamStore {
  readonly pool: Pool;
  readonly configured: boolean;
  private initialized?: Promise<void>;
  private readonly gate = new Gate(CONNECTIONS);
  /** The runner lock's clients still open: close() ends them. */
  private readonly runnerClients = new Set<Client>();

  constructor(private readonly url: string, options: { searchPath?: string } = {}) {
    this.configured = Boolean(url);
    this.pool = new Pool({
      connectionString: url || 'postgresql://127.0.0.1:1/unconfigured', max: CONNECTIONS,
      connectionTimeoutMillis: 1500, idleTimeoutMillis: 30_000, statement_timeout: 5000,
      query_timeout: 6500, application_name: 'kineticrouter-upstreams',
      ...(options.searchPath ? { options: `-c search_path=${options.searchPath}` } : {}),
    });
    this.pool.on('error', error => logStorageFailure('upstreams-pool', error));
  }

  private async initialize(): Promise<void> {
    if (!this.url) throw databaseMissing();
    if (!this.initialized) this.initialized = this.transaction(async client => {
      await client.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`);
      await client.query(schema);
    }, false).catch(error => { this.initialized = undefined; throw error; });
    await this.initialized;
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>, initialize = true): Promise<T> {
    if (initialize) await this.initialize();
    return this.gate.run(async () => {
      let client: PoolClient | undefined;
      try {
        client = await this.pool.connect();
        await client.query('BEGIN');
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client?.query('ROLLBACK').catch(() => {});
        if (error instanceof UpstreamsError) throw error;
        logStorageFailure('upstreams', error);
        throw storageUnavailable();
      } finally { client?.release(); }
    });
  }

  /** One read, outside a transaction. */
  private async query<R extends Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<R[]> {
    await this.initialize();
    return this.gate.run(async () => {
      try { return (await this.pool.query(sql, values)).rows as R[]; }
      catch (error) { logStorageFailure('upstreams', error); throw storageUnavailable(); }
    });
  }

  /** Holds the provider against a delete until the write commits; 404 when it is gone. */
  private async requireProvider(client: PoolClient, id: string): Promise<void> {
    const found = await client.query('SELECT 1 FROM kr_upstreams_providers WHERE id=$1 FOR KEY SHARE', [id]);
    if (!found.rowCount) throw providerMissing();
  }

  // ---------------------------------------------------------------- Providers

  async listProviders(): Promise<UpstreamRecord[]> {
    return (await this.query<{ data: UpstreamRecord }>('SELECT data FROM kr_upstreams_providers ORDER BY created_at, position')).map(row => row.data);
  }
  async getProvider(id: string): Promise<UpstreamRecord | undefined> {
    return (await this.query<{ data: UpstreamRecord }>('SELECT data FROM kr_upstreams_providers WHERE id=$1', [id]))[0]?.data;
  }
  async saveProvider(record: UpstreamRecord, credentials?: string | null): Promise<void> {
    // $5: null was passed, so the stored sign-in is removed; left out, it is kept.
    await this.transaction(client => client.query(`INSERT INTO kr_upstreams_providers(id,created_at,data,credentials) VALUES($1,$2,$3::jsonb,$4)
      ON CONFLICT (id) DO UPDATE SET created_at=excluded.created_at, data=excluded.data,
      credentials=CASE WHEN $5::boolean THEN NULL ELSE COALESCE(excluded.credentials, kr_upstreams_providers.credentials) END`,
    [record.id, record.createdAt, json(record), credentials ?? null, credentials === null]));
  }
  async readCredentials(id: string): Promise<string | undefined> {
    return (await this.query<{ credentials: string | null }>('SELECT credentials FROM kr_upstreams_providers WHERE id=$1', [id]))[0]?.credentials ?? undefined;
  }
  async readRelayCredentials(ids: readonly string[]) {
    if (!ids.length) return [];
    return this.query<{ id: string; baseUrl: string; credentials: string }>(`
      SELECT id, data->>'baseUrl' AS "baseUrl", credentials
      FROM kr_upstreams_providers
      WHERE id = ANY($1::text[]) AND credentials IS NOT NULL AND data->>'platform' = 'sub2api'
        AND data->'auth' @> '{"method":"browser_session","keptIn":"chrome","state":"connected"}'::jsonb`, [ids]);
  }
  async deleteProvider(id: string): Promise<boolean> {
    // Its snapshot, sync points, logs and price changes go with it (ON DELETE CASCADE). Its changes stay in the log;
    // what Stage 3 made there and has removed goes (the route refuses the delete while anything else is left).
    return this.transaction(async client => {
      const deleted = Boolean((await client.query('DELETE FROM kr_upstreams_providers WHERE id=$1', [id])).rowCount);
      if (deleted) await client.query("DELETE FROM kr_upstreams_made_items WHERE upstream_id=$1 AND state='removed'", [id]);
      return deleted;
    });
  }

  // ---------------------------------------------------------------- Last read

  async readSnapshot(id: string): Promise<ProviderSnapshot | undefined> {
    return (await this.query<{ data: ProviderSnapshot }>('SELECT data FROM kr_upstreams_snapshots WHERE upstream_id=$1', [id]))[0]?.data;
  }
  async saveSnapshot(id: string, snapshot: ProviderSnapshot): Promise<void> {
    await this.transaction(async client => {
      await this.requireProvider(client, id);
      await client.query('INSERT INTO kr_upstreams_snapshots(upstream_id,data) VALUES($1,$2::jsonb) ON CONFLICT (upstream_id) DO UPDATE SET data=excluded.data', [id, json(snapshot)]);
    });
  }
  /**
   * One query. A row's version is its xmin, the transaction that wrote that
   * version of the row: every save writes a new one, and a reader sees only
   * committed versions, so the same xmin means the same content. A read the
   * caller holds at its version is not sent again (its column comes back
   * NULL); the caller's own copy is handed back instead.
   */
  async listProvidersWithSnapshots(kept?: ReadonlyMap<string, KeptSnapshot>): Promise<ProviderEntry[]> {
    const ids: string[] = [], versions: string[] = [];
    for (const [id, item] of kept ?? []) { ids.push(id); versions.push(item.version); }
    const rows = await this.query<{ record: UpstreamRecord; record_version: string; snapshot_version: string | null; snapshot: ProviderSnapshot | null }>(`
      SELECT p.data AS record, p.xmin::text AS record_version, s.xmin::text AS snapshot_version,
        CASE WHEN s.upstream_id IS NULL OR s.xmin::text = k.version THEN NULL ELSE s.data END AS snapshot
      FROM kr_upstreams_providers p
      LEFT JOIN kr_upstreams_snapshots s ON s.upstream_id = p.id
      LEFT JOIN unnest($1::text[], $2::text[]) AS k(id, version) ON k.id = p.id
      ORDER BY p.created_at, p.position`, [ids, versions]);
    return rows.map(row => {
      const entry: ProviderEntry = { record: row.record, recordVersion: row.record_version };
      const snapshot = row.snapshot ?? (row.snapshot_version !== null ? kept?.get(row.record.id)?.snapshot : undefined);
      if (snapshot && row.snapshot_version !== null) {
        entry.snapshot = snapshot;
        entry.snapshotVersion = row.snapshot_version;
      }
      return entry;
    });
  }

  // ---------------------------------------------------------------- Sync points

  private readonly pointsByProvider = batchReads<string, Parameters<typeof pointFrom>[0] & { slot: number }>(32, ids =>
    this.query(`SELECT r.slot::int, p.at, p.last_seen_at, p.data
      FROM unnest($1::text[]) WITH ORDINALITY AS r(id, slot)
      JOIN kr_upstreams_sync_points p ON p.upstream_id = r.id
      ORDER BY r.slot, p.at`, [ids]));

  async listSyncPoints(id: string): Promise<StoredSyncPoint[]> {
    return (await this.pointsByProvider(id)).map(pointFrom);
  }
  async saveSyncPoint(id: string, point: StoredSyncPoint): Promise<void> {
    await this.transaction(async client => {
      await this.requireProvider(client, id);
      await client.query(`INSERT INTO kr_upstreams_sync_points(upstream_id,at,last_seen_at,data) VALUES($1,$2,$3,$4::jsonb)
        ON CONFLICT (upstream_id,at) DO UPDATE SET last_seen_at=excluded.last_seen_at, data=excluded.data`, [id, point.at, point.lastSeenAt, json(pointData(point))]);
      await client.query(`DELETE FROM kr_upstreams_sync_points WHERE upstream_id=$1 AND at < (
        SELECT at FROM kr_upstreams_sync_points WHERE upstream_id=$1 ORDER BY at DESC OFFSET $2 LIMIT 1)`, [id, SYNC_POINTS_KEPT - 1]);
    });
  }

  // ---------------------------------------------------------------- Logs

  async mergeLogs<K extends ProviderLogKind>(id: string, kind: K, logs: Array<ProviderLog<K>>, options: MergeLogsOptions = {}): Promise<void> {
    const { remove, replaceFrom, dropBefore, keep } = options;
    await this.transaction(async client => {
      await this.requireProvider(client, id);
      if (remove?.length) await client.query('DELETE FROM kr_upstreams_logs WHERE upstream_id=$1 AND kind=$2 AND id = ANY($3::text[])', [id, kind, remove]);
      if (replaceFrom !== undefined) await client.query('DELETE FROM kr_upstreams_logs WHERE upstream_id=$1 AND kind=$2 AND at >= $3', [id, kind, replaceFrom]);
      for (const batch of batches(unique(logs, log => log.id))) {
        await client.query(`INSERT INTO kr_upstreams_logs(upstream_id,kind,id,at,group_name,model,data)
          SELECT $1, $2, item->>'id', item->>'at', item->>'group', item->>'model', item FROM jsonb_array_elements($3::jsonb) AS item
          ON CONFLICT (upstream_id,kind,id) DO UPDATE SET at=excluded.at, group_name=excluded.group_name, model=excluded.model, data=excluded.data`, [id, kind, json(batch)]);
      }
      if (dropBefore) await client.query('DELETE FROM kr_upstreams_logs WHERE upstream_id=$1 AND kind=$2 AND at < $3', [id, kind, dropBefore]);
      if (keep) {
        // `recent`: from `ms` before the newest log kept, worked out here as the memory store does (store.ts recentFrom).
        const newest = keep.recent ? (await client.query<{ at: string | null }>('SELECT max(at) AS at FROM kr_upstreams_logs WHERE upstream_id=$1 AND kind=$2', [id, kind])).rows[0]?.at ?? undefined : undefined;
        const from = keep.recent ? recentFrom(newest, keep.recent.ms) : null;
        await client.query(`DELETE FROM kr_upstreams_logs AS log USING (
            SELECT id FROM (
              SELECT id, at,
                row_number() OVER (PARTITION BY group_name, model ORDER BY at DESC, id DESC) AS in_pair,
                row_number() OVER (ORDER BY at DESC, id DESC) AS overall
              FROM kr_upstreams_logs WHERE upstream_id=$1 AND kind=$2
            ) ranked WHERE in_pair > $3 AND overall > $4 AND NOT ($5::text IS NOT NULL AND at >= $5::text AND overall <= $6)
          ) AS outside
          WHERE log.upstream_id=$1 AND log.kind=$2 AND log.id=outside.id`, [id, kind, Math.max(0, keep.perPair), Math.max(0, keep.newest), from, Math.max(0, keep.recent?.max ?? 0)]);
      }
    });
  }
  // LIMIT applies to each request separately. Select the newest rows first,
  // then return them oldest first, with the log ID breaking timestamp ties.
  private readonly logsByProvider = batchReads<
    { id: string; kind: ProviderLogKind; since: string | null; limit: number },
    { slot: number; data: ProviderLog<ProviderLogKind> }
  >(12, requests => this.query(`
    SELECT r.slot::int, l.data
    FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[])
      WITH ORDINALITY AS r(provider, kind, since, take, slot)
    CROSS JOIN LATERAL (
      SELECT data, at, id FROM kr_upstreams_logs
      WHERE upstream_id = r.provider AND kind = r.kind AND (r.since IS NULL OR at >= r.since)
      ORDER BY at DESC, id DESC LIMIT r.take
    ) AS l
    ORDER BY r.slot, l.at, l.id`, [
    requests.map(r => r.id), requests.map(r => r.kind), requests.map(r => r.since), requests.map(r => r.limit),
  ]));

  async readLogs<K extends ProviderLogKind>(id: string, kind: K, options: { since?: string; limit?: number } = {}): Promise<Array<ProviderLog<K>>> {
    const rows = await this.logsByProvider({ id, kind, since: options.since ?? null, limit: Math.max(0, Math.floor(options.limit ?? LOGS_READ_LIMIT)) });
    return rows.map(row => row.data as ProviderLog<K>);
  }
  async hasOldLogIds(id: string): Promise<boolean> {
    // Ids only, and it stops at the first one found (the store.ts memory version says the same).
    const rows = await this.query<{ found: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM kr_upstreams_logs WHERE upstream_id=$1 AND (
          (kind IN ('usage','test') AND left(id, length($1::text) + 1) = $1::text || ':' AND substr(id, length($1::text) + 2) ~ '^[0-9]+$')
          OR (kind = 'error' AND left(id, length($1::text) + 5) = $1::text || ':err:' AND substr(id, length($1::text) + 6) ~ '^[0-9]+$'))
      ) AS found`, [id]);
    return rows[0]?.found === true;
  }

  // ---------------------------------------------------------------- Price changes

  private readonly changesByProvider = batchReads<string, { slot: number; data: StoredPriceChange }>(32, ids =>
    this.query(`SELECT r.slot::int, p.data
      FROM unnest($1::text[]) WITH ORDINALITY AS r(id, slot)
      JOIN kr_upstreams_price_changes p ON p.upstream_id = r.id
      ORDER BY r.slot, p.at DESC, p.id`, [ids]));

  async listPriceChanges(id?: string): Promise<StoredPriceChange[]> {
    const rows = id === undefined
      ? await this.query<{ data: StoredPriceChange }>('SELECT data FROM kr_upstreams_price_changes ORDER BY at DESC, id')
      : await this.changesByProvider(id);
    return rows.map(row => row.data);
  }
  async savePriceChanges(id: string, changes: StoredPriceChange[]): Promise<void> {
    await this.transaction(async client => {
      await this.requireProvider(client, id);
      for (const batch of batches(unique(changes, change => change.id))) {
        await client.query(`INSERT INTO kr_upstreams_price_changes(upstream_id,id,at,data)
          SELECT $1, item->>'id', item->>'at', item FROM jsonb_array_elements($2::jsonb) AS item
          ON CONFLICT (upstream_id,id) DO UPDATE SET at=excluded.at, data=excluded.data`, [id, json(batch)]);
      }
    });
  }

  // ---------------------------------------------------------------- Settings and choices

  async readSettings(): Promise<DashboardSettings> {
    const row = (await this.query<{ revision: number; data: SettingsValues }>("SELECT revision,data FROM kr_upstreams_state WHERE key='settings'"))[0];
    return row ? { ...row.data, revision: row.revision } : structuredClone(DEFAULT_SETTINGS);
  }
  async saveSettings(values: SettingsValues, revision: number): Promise<DashboardSettings> {
    const { revision: _ignored, ...data } = values as SettingsValues & { revision?: number };
    return this.transaction(async client => {
      // The first save inserts the row; every later one moves it on only from the revision it was read at.
      const saved = revision === 0
        ? await client.query("INSERT INTO kr_upstreams_state(key,revision,data) VALUES('settings',1,$1::jsonb) ON CONFLICT (key) DO NOTHING RETURNING revision", [json(data)])
        : await client.query("UPDATE kr_upstreams_state SET revision=revision+1, data=$1::jsonb WHERE key='settings' AND revision=$2 RETURNING revision", [json(data), revision]);
      const next = saved.rows[0]?.revision as number | undefined;
      if (next === undefined) throw settingsChanged();
      return { ...structuredClone(data), revision: next };
    });
  }
  async readChoices(): Promise<OwnerChoices | undefined> {
    return (await this.query<{ data: OwnerChoices }>("SELECT data FROM kr_upstreams_state WHERE key='choices'"))[0]?.data;
  }
  async saveChoices(choices: OwnerChoices): Promise<void> {
    await this.transaction(client => client.query("INSERT INTO kr_upstreams_state(key,revision,data) VALUES('choices',0,$1::jsonb) ON CONFLICT (key) DO UPDATE SET data=excluded.data", [json(choices)]));
  }

  // ---------------------------------------------------------------- Accounts matched to provider keys (own.ts)

  async readKeyEvidence(): Promise<KeyEvidence[]> {
    return (await this.query<{ data: KeyEvidence }>('SELECT data FROM kr_upstreams_key_evidence ORDER BY account_id')).map(row => row.data);
  }
  async saveKeyEvidence(evidence: KeyEvidence[], remove: string[] = []): Promise<void> {
    if (!evidence.length && !remove.length) return;
    await this.transaction(async client => {
      if (remove.length) await client.query('DELETE FROM kr_upstreams_key_evidence WHERE account_id = ANY($1::text[])', [remove]);
      for (const batch of batches(unique(evidence, entry => entry.accountId))) {
        await client.query(`INSERT INTO kr_upstreams_key_evidence(account_id,upstream_id,data)
          SELECT item->>'accountId', item->>'upstreamId', item FROM jsonb_array_elements($1::jsonb) AS item
          ON CONFLICT (account_id) DO UPDATE SET upstream_id=excluded.upstream_id, data=excluded.data`, [json(batch)]);
      }
    });
  }

  async readGroupChecks(): Promise<GroupCheck[]> {
    return (await this.query<{ data: GroupCheck }>('SELECT data FROM kr_upstreams_group_checks ORDER BY account_id')).map(row => row.data);
  }
  async saveGroupChecks(checks: GroupCheck[], remove: string[] = []): Promise<void> {
    if (!checks.length && !remove.length) return;
    await this.transaction(async client => {
      if (remove.length) await client.query('DELETE FROM kr_upstreams_group_checks WHERE account_id = ANY($1::text[])', [remove]);
      for (const batch of batches(unique(checks, check => check.accountId))) {
        await client.query(`INSERT INTO kr_upstreams_group_checks(account_id,upstream_id,data)
          SELECT item->>'accountId', item->>'upstreamId', item FROM jsonb_array_elements($1::jsonb) AS item
          ON CONFLICT (account_id) DO UPDATE SET upstream_id=excluded.upstream_id, data=excluded.data`, [json(batch)]);
      }
    });
  }

  // ---------------------------------------------------------------- Your Sub2API's traffic (traffic.ts)

  async readOwnCursors(): Promise<OwnCursors> {
    return cursorsFrom(await this.query<{ list: keyof OwnCursors; data: TrafficCursor }>('SELECT list, data FROM kr_upstreams_own_cursors'));
  }
  async ingestOwnTraffic(batch: OwnTrafficBatch): Promise<OwnCursors> {
    return this.transaction(async client => {
      await client.query(`SELECT pg_advisory_xact_lock(${TRAFFIC_LOCK})`);
      return ingestTraffic(trafficTables(client), batch);
    });
  }
  async readOwnTraffic(since: string): Promise<OwnTraffic> {
    const [cursors, totals, requests, errors] = await Promise.all([
      this.readOwnCursors(),
      this.query<{ data: UsageTotal }>('SELECT data FROM kr_upstreams_own_totals WHERE at >= $1 ORDER BY at, key', [since]),
      this.query<{ data: OwnUsage }>('SELECT data FROM kr_upstreams_own_requests ORDER BY at, id'),
      this.query<{ list: OwnErrorList; data: OwnError }>('SELECT list, data FROM kr_upstreams_own_errors WHERE at >= $1 ORDER BY at, id', [since]),
    ]);
    return {
      cursors, totals: totals.map(row => row.data), requests: requests.map(row => row.data),
      requestErrors: errors.filter(row => row.list === 'requestErrors').map(row => row.data),
      upstreamErrors: errors.filter(row => row.list === 'upstreamErrors').map(row => row.data),
    };
  }
  async listOwnTrafficModels(since: string): Promise<UsedModel[]> {
    const rows = await this.query<{ group_id: string; model: string }>(`SELECT group_id, model FROM kr_upstreams_own_totals WHERE at >= $1
      GROUP BY group_id, model ORDER BY max(data->>'lastAt' COLLATE "C") DESC, group_id COLLATE "C", model COLLATE "C"`, [since]);
    return rows.map(row => ({ groupId: row.group_id, model: row.model }));
  }

  // ---------------------------------------------------------------- Connect tickets (connect.ts)

  async saveConnectTicket(ticket: StoredConnectTicket): Promise<void> {
    await this.transaction(async client => {
      await this.requireProvider(client, ticket.upstreamId);
      await client.query(`INSERT INTO kr_upstreams_connect_tickets(id,upstream_id,admin_id,secret_hash,panel_origin,created_at,expires_at,used_at,state,account,message)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [ticket.id, ticket.upstreamId, ticket.adminId, ticket.secretHash, ticket.panelOrigin, ticket.createdAt, ticket.expiresAt, ticket.usedAt, ticket.state, ticket.account, ticket.message]);
    });
  }
  async readConnectTicket(id: string): Promise<StoredConnectTicket | undefined> {
    const row = (await this.query<TicketRow>(`SELECT ${TICKET_COLUMNS} FROM kr_upstreams_connect_tickets WHERE id=$1`, [id]))[0];
    return row ? ticketFrom(row) : undefined;
  }
  async claimConnectTicket(id: string, at: string): Promise<StoredConnectTicket | undefined> {
    // One statement: of two claims at once, only one finds the ticket still waiting.
    const row = (await this.transaction(client => client.query<TicketRow>(`UPDATE kr_upstreams_connect_tickets SET state='working', used_at=$2
      WHERE id=$1 AND state='waiting' AND used_at IS NULL AND expires_at > $2 RETURNING ${TICKET_COLUMNS}`, [id, at]))).rows[0];
    return row ? ticketFrom(row) : undefined;
  }
  async finishConnectTicket(id: string, result: ConnectTicketResult): Promise<void> {
    await this.transaction(client => client.query(`UPDATE kr_upstreams_connect_tickets SET state=$2, account=$3, message=$4 WHERE id=$1 AND state='working'`,
      [id, result.state, result.account, result.message]));
  }
  async pruneConnectTickets(before: string): Promise<void> {
    await this.transaction(client => client.query('DELETE FROM kr_upstreams_connect_tickets WHERE expires_at < $1', [before]));
  }

  // ---------------------------------------------------------------- Stage 3: changes, steps, made items, the write lock, test spend (design 10)

  /** Changes with their steps, in the order of `rows`. */
  private async withSteps(rows: ChangeRow[], client?: PoolClient): Promise<ChangeRecord[]> {
    if (!rows.length) return [];
    const sql = `SELECT change_id, run, attempt, data FROM kr_upstreams_change_steps WHERE change_id = ANY($1::text[])
      ORDER BY change_id, run COLLATE "C", attempt, position`;
    const values = [rows.map(row => row.id)];
    const steps = client ? (await client.query<StepRow>(sql, values)).rows : await this.query<StepRow>(sql, values);
    const byChange = new Map<string, ChangeRecord['steps']>();
    for (const step of steps) {
      const list = byChange.get(step.change_id) ?? [];
      list.push({ ...step.data, run: step.run, attempt: step.attempt });
      byChange.set(step.change_id, list);
    }
    return rows.map(row => ({ ...row.data, steps: byChange.get(row.id) ?? [] }));
  }

  /** Writes a change's own columns; false when `runId` no longer holds it. A client token another change has: 409. */
  private async writeChange(client: PoolClient, entry: ChangeRecord, runId: string | null): Promise<boolean> {
    const values = [entry.id, json(changeData(entry)), entry.state, entry.kind, entry.adminId, entry.runId, entry.clientToken, entry.updatedAt];
    try {
      if (runId === null) {
        await client.query(`INSERT INTO kr_upstreams_change_log(id,data,state,kind,admin_id,run_id,client_token,updated_at)
          VALUES($1,$2::jsonb,$3,$4,$5,$6,$7,$8)`, values);
        return true;
      }
      const saved = await client.query(`UPDATE kr_upstreams_change_log SET data=$2::jsonb, state=$3, kind=$4, admin_id=$5, run_id=$6, client_token=$7, updated_at=$8
        WHERE id=$1 AND state IS NOT NULL AND run_id=$9`, [...values, runId]);
      return Boolean(saved.rowCount);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      if (runId === null && error.constraint === 'kr_upstreams_change_log_pkey') throw new UpstreamsError(409, 'CHANGE_EXISTS', 'A change with this id exists already.');
      throw clientTokenUsed();
    }
  }

  /**
   * Keeps the newest CHANGE_LOG_KEPT changes, trimming only finished ones
   * (`failed`, `undone`, `final`) with nothing made still there: undoable or
   * unfinished changes are never trimmed. Their steps go with them.
   */
  private async trimChanges(client: PoolClient): Promise<void> {
    await client.query(`DELETE FROM kr_upstreams_change_log WHERE id IN (
        SELECT change.id FROM kr_upstreams_change_log AS change
        WHERE change.state IN ('failed','undone','final')
          AND NOT EXISTS (SELECT 1 FROM kr_upstreams_made_items AS made WHERE made.change_id = change.id AND made.state <> 'removed')
        ORDER BY change.position
        LIMIT GREATEST(0, (SELECT count(*) FROM kr_upstreams_change_log WHERE state IS NOT NULL) - $1)
      )`, [CHANGE_LOG_KEPT]);
  }

  async createChange(entry: ChangeRecord): Promise<void> {
    await this.transaction(async client => {
      await this.writeChange(client, entry, null);
      for (const batch of batches(entry.steps)) {
        await client.query(`INSERT INTO kr_upstreams_change_steps(change_id,run,attempt,position,state,updated_at,data)
          SELECT $1, item->>'run', (item->>'attempt')::integer, (item->'step'->>'position')::integer, item->'step'->>'state', item->'step'->>'updatedAt', item->'step'
          FROM jsonb_array_elements($2::jsonb) AS item`, [entry.id, json(batch.map(({ run, attempt, ...step }) => ({ run, attempt, step })))]);
      }
      await this.trimChanges(client);
    });
  }
  async saveChange(entry: ChangeRecord, runId: string): Promise<boolean> {
    return this.transaction(async client => {
      const saved = await this.writeChange(client, entry, runId);
      if (saved) await this.trimChanges(client);
      return saved;
    });
  }
  async getChange(id: string): Promise<ChangeRecord | undefined> {
    const rows = await this.query<ChangeRow>('SELECT id, data FROM kr_upstreams_change_log WHERE id=$1 AND state IS NOT NULL', [id]);
    return (await this.withSteps(rows))[0];
  }
  async changeByClientToken(adminId: string, token: string): Promise<ChangeRecord | undefined> {
    const rows = await this.query<ChangeRow>('SELECT id, data FROM kr_upstreams_change_log WHERE admin_id=$1 AND client_token=$2 AND state IS NOT NULL', [adminId, token]);
    return (await this.withSteps(rows))[0];
  }
  async listChanges(): Promise<ChangeRecord[]> {
    return this.withSteps(await this.query<ChangeRow>('SELECT id, data FROM kr_upstreams_change_log WHERE state IS NOT NULL ORDER BY position'));
  }
  async changeSummary() {
    const [summary] = await this.query<{ total: number; unfinished: string[] }>(`
      SELECT count(*)::int AS total,
        COALESCE(array_agg(id ORDER BY position) FILTER (WHERE state = ANY($1::text[])), ARRAY[]::text[]) AS unfinished
      FROM kr_upstreams_change_log WHERE state IS NOT NULL`, [UNFINISHED_STATES]);
    return summary!;
  }
  async changeAlerts() {
    return this.query<OverviewChange>(`
      WITH leftovers AS (
        SELECT change_id, jsonb_agg(jsonb_build_object('upstreamId', upstream_id,
          'name', COALESCE(data->>'keyName', key_id, id)) ORDER BY position) AS items
        FROM kr_upstreams_made_items WHERE state = 'leftover' GROUP BY change_id
      )
      SELECT c.id, c.state, c.data->>'title' AS title, c.data->>'message' AS message,
        COALESCE(l.items, '[]'::jsonb) AS leftover
      FROM kr_upstreams_change_log c LEFT JOIN leftovers l ON l.change_id = c.id
      WHERE c.state IS NOT NULL AND (c.state = ANY($1::text[]) OR l.change_id IS NOT NULL)
      ORDER BY c.position DESC`, [OVERVIEW_STATES]);
  }
  async listOpenChanges(): Promise<ChangeRecord[]> {
    return this.withSteps(await this.query<ChangeRow>("SELECT id, data FROM kr_upstreams_change_log WHERE state IN ('applying','undoing') ORDER BY position"));
  }
  async saveStep(changeId: string, runId: string, run: ChangeRun, attempt: number, position: number, step: StepRecord, made?: MadeWrite): Promise<boolean> {
    return this.transaction(async client => {
      // The change's row is locked first, so a recovery that replaces its run id waits for this write, or this one finds it replaced.
      const held = await client.query('SELECT 1 FROM kr_upstreams_change_log WHERE id=$1 AND state IS NOT NULL AND run_id=$2 FOR UPDATE', [changeId, runId]);
      if (!held.rowCount) return false;
      const stored = { ...step, position };
      await client.query(`INSERT INTO kr_upstreams_change_steps(change_id,run,attempt,position,state,updated_at,data) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
        ON CONFLICT (change_id,run,attempt,position) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at, data=excluded.data`,
      [changeId, run, attempt, position, step.state, step.updatedAt, json(stored)]);
      if (made) {
        const { hasSealedKey: _read, ...item } = made.item;
        // $9: keep the sealed key stored (keySealed left out); otherwise it is replaced, or cleared with null.
        await client.query(`INSERT INTO kr_upstreams_made_items(id,change_id,upstream_id,purpose,account_id,key_id,state,key_sealed,data)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$10::jsonb)
          ON CONFLICT (id) DO UPDATE SET change_id=excluded.change_id, upstream_id=excluded.upstream_id, purpose=excluded.purpose,
            account_id=excluded.account_id, key_id=excluded.key_id, state=excluded.state, data=excluded.data,
            key_sealed=CASE WHEN $9::boolean THEN kr_upstreams_made_items.key_sealed ELSE excluded.key_sealed END`,
        [item.id, item.changeId, item.upstreamId, item.purpose, item.accountId, item.keyId, item.state, made.keySealed ?? null, made.keySealed === undefined, json(item.data)]);
      }
      return true;
    });
  }
  async listMadeItems(): Promise<MadeItem[]> {
    return (await this.query<MadeRow>(`SELECT ${MADE_COLUMNS} FROM kr_upstreams_made_items ORDER BY position`)).map(madeFrom);
  }
  async readMadeKey(id: string): Promise<string | undefined> {
    return (await this.query<{ key_sealed: string | null }>('SELECT key_sealed FROM kr_upstreams_made_items WHERE id=$1', [id]))[0]?.key_sealed ?? undefined;
  }
  async clearMadeKey(id: string): Promise<void> {
    await this.transaction(client => client.query('UPDATE kr_upstreams_made_items SET key_sealed=NULL WHERE id=$1 AND key_sealed IS NOT NULL', [id]));
  }
  async setAccountKeyChoice(accountId: string, value: AccountKeyChoice | null, fallback?: OwnerChoices): Promise<void> {
    // One statement, one entry: a page edit and a set-up never overwrite each other's entries.
    const first = structuredClone(fallback ?? { accountGroups: {}, groupSplits: {} });
    const keys = { ...first.accountKeys };
    if (value === null) delete keys[accountId]; else keys[accountId] = value;
    await this.transaction(client => client.query(`INSERT INTO kr_upstreams_state(key,revision,data) VALUES('choices',0,$1::jsonb)
      ON CONFLICT (key) DO UPDATE SET data = jsonb_set(kr_upstreams_state.data, '{accountKeys}',
        CASE WHEN $3::jsonb IS NULL THEN COALESCE(kr_upstreams_state.data->'accountKeys', '{}'::jsonb) - $2::text
          ELSE COALESCE(kr_upstreams_state.data->'accountKeys', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb) END)`,
    [json({ ...first, accountKeys: keys }), accountId, value === null ? null : json(value)]));
  }

  /**
   * The write lock (design 7.6): `pg_try_advisory_lock` on a connection of its
   * own, taken inside a slot of the gate that it holds until release, so the
   * other store calls keep their 3 slots and none waits in the pool's queue.
   * A connection error marks the lease lost (and is never thrown); `alive()`
   * also asks PostgreSQL that the lock is still granted to this session.
   * Release unlocks, or destroys the connection when that fails, so a lock
   * can never leak to whoever gets that connection next.
   */
  async tryWriteLock(holder: LockHolder): Promise<WriteLease | null> {
    await this.initialize();
    const releaseSlot = await this.gate.acquire();
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
    } catch (error) {
      releaseSlot();
      logStorageFailure('upstreams', error);
      throw storageUnavailable();
    }
    const connection = client;
    const state = { lost: false, released: false };
    const onError = (error: Error) => {
      state.lost = true;
      logStorageFailure('upstreams-write-lock', error);
    };
    connection.on('error', onError);
    const finish = (destroy?: Error) => {
      connection.removeListener('error', onError);
      connection.release(destroy ?? (state.lost ? new Error('The write lock connection was lost.') : undefined));
      releaseSlot();
    };
    try {
      const taken = (await connection.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${WRITE_LOCK}) AS ok`)).rows[0]?.ok === true;
      if (!taken) { finish(); return null; }
      // A session lock outlives statements: an idle-session limit (PostgreSQL 14+) must not end it. Older servers have none.
      await connection.query('SET idle_session_timeout = 0').catch(() => undefined);
      await connection.query(`INSERT INTO kr_upstreams_state(key,revision,data) VALUES('write_lock',0,$1::jsonb)
        ON CONFLICT (key) DO UPDATE SET data=excluded.data`, [json(holder)]);
    } catch (error) {
      // Destroyed rather than released: the lock may be held on it.
      finish(error instanceof Error ? error : new Error(String(error)));
      logStorageFailure('upstreams', error);
      throw storageUnavailable();
    }
    return {
      holder: structuredClone(holder),
      get lost() { return state.lost; },
      alive: async () => {
        if (state.lost || state.released) return false;
        try {
          const granted = await connection.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=${WRITE_LOCK} AND objsubid=1 AND pid=pg_backend_pid() AND granted`);
          if (!granted.rowCount) state.lost = true;
        } catch { state.lost = true; }
        return !state.lost;
      },
      release: async () => {
        if (state.released) return;
        state.released = true;
        if (state.lost) { finish(); return; }
        try {
          await connection.query("DELETE FROM kr_upstreams_state WHERE key='write_lock'");
          const unlocked = (await connection.query<{ ok: boolean }>(`SELECT pg_advisory_unlock(${WRITE_LOCK}) AS ok`)).rows[0]?.ok === true;
          finish(unlocked ? undefined : new Error('The write lock was not held at release.'));
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
  }
  async writeLockHolder(): Promise<LockHolder | undefined> {
    return (await this.query<{ data: LockHolder }>("SELECT data FROM kr_upstreams_state WHERE key='write_lock'"))[0]?.data;
  }

  /** Spent so far on a day: a running test's reservation, else what the panel showed it charged (never the cap). */
  private async spendOf(client: PoolClient | undefined, day: string): Promise<{ globalUsd: number; byProvider: Record<string, number> }> {
    const sql = `SELECT upstream_id, sum(CASE WHEN state='reserved' THEN reserved_usd ELSE COALESCE(spent_usd, 0) END) AS usd
      FROM kr_upstreams_spend WHERE day=$1 GROUP BY upstream_id`;
    const rows = client ? (await client.query<{ upstream_id: string; usd: number }>(sql, [day])).rows : await this.query<{ upstream_id: string; usd: number }>(sql, [day]);
    const byProvider: Record<string, number> = {};
    let globalUsd = 0;
    for (const row of rows) {
      const usd = Number(row.usd) || 0;
      byProvider[row.upstream_id] = usd;
      globalUsd += usd;
    }
    return { globalUsd, byProvider };
  }
  async reserveSpend(input: SpendReservationInput): Promise<SpendReservation> {
    // Made under the write lock, so no other reservation runs meanwhile.
    return this.transaction(async client => {
      const { globalUsd, byProvider } = await this.spendOf(client, input.day);
      const providerLeftUsd = Math.max(0, input.perProviderDayUsd - (byProvider[input.upstreamId] ?? 0));
      const globalLeftUsd = Math.max(0, input.globalDayUsd - globalUsd);
      const capUsd = Math.min(input.wantUsd, providerLeftUsd, globalLeftUsd);
      if (!(capUsd > 0) || capUsd < input.minUsd) return { ok: false as const, providerLeftUsd, globalLeftUsd };
      await client.query(`INSERT INTO kr_upstreams_spend(change_id,upstream_id,day,reserved_usd,spent_usd,state,pending,updated_at) VALUES($1,$2,$3,$4,NULL,'reserved',false,$5)
        ON CONFLICT (change_id,upstream_id) DO UPDATE SET day=excluded.day, reserved_usd=excluded.reserved_usd, spent_usd=NULL, state='reserved', pending=false, updated_at=excluded.updated_at`,
      [input.changeId, input.upstreamId, input.day, capUsd, input.at]);
      return { ok: true as const, capUsd };
    });
  }
  async settleSpend(changeId: string, upstreamId: string, usd: number, pending = false): Promise<void> {
    await this.transaction(client => client.query("UPDATE kr_upstreams_spend SET spent_usd=$3, state='settled', pending=$5, updated_at=$4 WHERE change_id=$1 AND upstream_id=$2",
      [changeId, upstreamId, usd, new Date().toISOString(), pending]));
  }
  async spendToday(day: string): Promise<{ globalUsd: number; byProvider: Record<string, number> }> {
    return this.spendOf(undefined, day);
  }
  async pendingSpend(upstreamId: string, sinceDay: string): Promise<SpendRow[]> {
    return (await this.query<SpendDbRow>(`SELECT ${SPEND_COLUMNS} FROM kr_upstreams_spend WHERE upstream_id=$1 AND pending AND day >= $2 ORDER BY updated_at`, [upstreamId, sinceDay])).map(spendFrom);
  }
  async openReservations(): Promise<SpendRow[]> {
    return (await this.query<SpendDbRow>(`SELECT ${SPEND_COLUMNS} FROM kr_upstreams_spend WHERE state='reserved' ORDER BY updated_at`)).map(spendFrom);
  }

  // ---------------------------------------------------------------- Stage 4: background work (design 3.0, 3.4, 3.5)

  /**
   * The runner lock: `pg_try_advisory_lock(RUNNER_LOCK)` on a client of its
   * own, outside the pool and the gate, so holding it for the life of the
   * process never takes one of the 4 slots that pages and ingests share. It
   * touches no table, so the schema is not needed. A connection that cannot
   * be made is logged and answers null (there is no request to answer 503
   * to); the scheduler tries again at its next tick. A connection error marks
   * the lease lost and ends the client; `alive()` also asks PostgreSQL that
   * the lock is still granted to this session. Release unlocks and ends the
   * client; ending the session drops the lock whatever happens.
   */
  async tryRunnerLock(holder: RunnerHolder): Promise<RunnerLease | null> {
    if (!this.url) return null;
    const client = new Client({
      connectionString: this.url, connectionTimeoutMillis: 1500, statement_timeout: 5000, query_timeout: 6500,
      keepAlive: true, application_name: 'kineticrouter-upstreams-runner',
    });
    const state = { lost: false, released: false, ended: false };
    const end = async () => {
      if (state.ended) return;
      state.ended = true;
      this.runnerClients.delete(client);
      await client.end().catch(() => undefined);
    };
    client.on('error', error => {
      if (state.released) return;
      state.lost = true;
      logStorageFailure('upstreams-runner', error);
      void end();
    });
    // Ended other than by release (close(), the server): the lock went with the session.
    client.on('end', () => { if (!state.released) state.lost = true; });
    this.runnerClients.add(client);
    try {
      await client.connect();
      const taken = (await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${RUNNER_LOCK}) AS ok`)).rows[0]?.ok === true;
      if (!taken) { await end(); return null; }
      // A session lock outlives statements: an idle-session limit (PostgreSQL 14+) must not end it. Older servers have none.
      await client.query('SET idle_session_timeout = 0').catch(() => undefined);
    } catch (error) {
      logStorageFailure('upstreams-runner', error);
      await end();
      return null;
    }
    return {
      holder: structuredClone(holder),
      get lost() { return state.lost; },
      alive: async () => {
        if (state.lost || state.released) return false;
        try {
          const granted = await client.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=${RUNNER_LOCK} AND objsubid=1 AND pid=pg_backend_pid() AND granted`);
          if (!granted.rowCount) state.lost = true;
        } catch { state.lost = true; }
        // A lost lease is dropped by the scheduler without a release: its client goes now.
        if (state.lost) await end();
        return !state.lost;
      },
      release: async () => {
        if (state.released) return;
        state.released = true;
        if (!state.lost) await client.query(`SELECT pg_advisory_unlock(${RUNNER_LOCK})`).catch(() => undefined);
        await end();
      },
    };
  }

  async readBackgroundStatus(): Promise<BackgroundStatus> {
    const row = (await this.query<{ data: Partial<BackgroundStatus> }>("SELECT data FROM kr_upstreams_state WHERE key='background'"))[0];
    return { ...emptyBackgroundStatus(), ...row?.data };
  }
  async saveBackgroundStatus(patch: Partial<BackgroundStatus>): Promise<void> {
    // One upsert; `||` merges the top-level fields given into what is kept.
    await this.transaction(client => client.query(`INSERT INTO kr_upstreams_state(key,revision,data) VALUES('background',0,$1::jsonb)
      ON CONFLICT (key) DO UPDATE SET data = kr_upstreams_state.data || excluded.data`, [json(patch)]));
  }
  async pruneOwnTraffic(now: number): Promise<number> {
    // Under the ingest's lock, so it never cuts between an ingest's reads and writes.
    return this.transaction(async client => {
      await client.query(`SELECT pg_advisory_xact_lock(${TRAFFIC_LOCK})`);
      const tables = trafficTables(client);
      return tables.prune(trafficCut(await tables.cursors(), now));
    });
  }
  async prunePriceChanges(before: string): Promise<number> {
    return this.transaction(async client => (await client.query('DELETE FROM kr_upstreams_price_changes WHERE at < $1', [before])).rowCount ?? 0);
  }
  async pruneSpend(beforeDay: string): Promise<number> {
    return this.transaction(async client => (await client.query("DELETE FROM kr_upstreams_spend WHERE state='settled' AND NOT pending AND day < $1", [beforeDay])).rowCount ?? 0);
  }

  async health(): Promise<void> {
    await this.transaction(client => client.query('SELECT 1'));
  }
  async close(): Promise<void> {
    // A runner lock still held goes with its client (ending the session drops it).
    await Promise.all([...this.runnerClients].map(client => client.end().catch(() => undefined)));
    this.runnerClients.clear();
    await this.pool.end();
  }
}

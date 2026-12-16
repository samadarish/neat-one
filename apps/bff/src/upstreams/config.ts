import { platforms, writeKinds, type Platform, type WriteKind, type WriteTrial } from '@kineticrouter/portal-contract/upstreams';

/**
 * The provider dashboard's switches. They live here, not in ../config.ts, so
 * their names and messages stay inside the folder the translation check skips.
 *
 * - UPSTREAMS_ENABLED (off): the dashboard and its routes exist.
 * - UPSTREAMS_MODE (demo): `demo` runs on sample data and never contacts a
 *   panel or Sub2API. `live` reads the real providers and your real Sub2API.
 * - ENABLE_UPSTREAM_WRITES (off): changes are sent for real, in live mode only.
 *   Demo mode always simulates them, whatever this says.
 * - UPSTREAMS_WRITE_ALLOW (empty): trial mode. A comma list of `group:<id>`,
 *   `account:<id>` and `provider:<id>`: a live change may touch only these
 *   (writeAllowOf). Empty: no limit.
 * - UPSTREAMS_WRITE_KINDS (unset = all): a comma list of `accounts_route`,
 *   `model_routing`, `setup`, `price_test` (which also covers the model speed
 *   test). A kind left out answers 403 UPSTREAM_WRITE_KIND_OFF on apply, retry
 *   and tests. Undo, clean-up and check never need a kind.
 * - UPSTREAMS_WRITE_PLATFORMS (unset = all): a comma list of `sub2api`,
 *   `newapi`, `oneapi`. A set-up, price test or speed test on a provider of
 *   another panel type answers 403 UPSTREAM_WRITE_PLATFORM_OFF. Undo and
 *   clean-up are never refused by it.
 * - UPSTREAMS_ENCRYPTION_KEY: seals the providers' sign-ins. Required only when
 *   the dashboard is on in live mode; there is no fallback in any NODE_ENV.
 *   UPSTREAMS_ENCRYPTION_KEY_PREVIOUS (optional) is tried when opening, so
 *   stored sign-ins survive a change of key.
 * - UPSTREAMS_DATABASE_URL (optional): where live mode keeps its data. Left
 *   out, the support, Playground or analytics database is used, in that order.
 * - UPSTREAMS_BACKGROUND (off): Stage 4. The dashboard runs by itself: provider
 *   syncs, quick address tests, clean-up, and the every-minute read of your
 *   Sub2API when the key below is set. Live mode with the dashboard on only;
 *   ignored in demo mode and with the dashboard off.
 * - SUB2API_ADMIN_API_KEY (unset): Stage 4. A read-only scoped admin key
 *   (adm_sc_…) for the every-minute read. Used only by the background reader,
 *   only for GETs of your Sub2API's requests and failures. Left out, that read
 *   is off: pages still read your Sub2API with the signed-in admin's session.
 * - SUB2API_ADMIN_API_KEY_FULL_ACCESS (off): Stage 4. Accept a key that does
 *   not start with adm_sc_.
 * - UPSTREAMS_FIND_MODELS_DAILY (on): with background work and changes on, each
 *   Sub2API provider's groups that its panel lists no model in are asked once a
 *   day which models they serve (a temporary key per group, capped at $0.001,
 *   deleted straight after; no paid request). Set it to false to stop that.
 *
 * The three write lists are read leniently here, which runs in every BFF and
 * test, and refused only by checkUpstreamsSettings, which runs only with the
 * dashboard on in live mode: a BFF with the dashboard off starts whatever they say.
 */
export type UpstreamsMode = 'demo' | 'live';

export type UpstreamsSettings = {
  enabled: boolean;
  mode: UpstreamsMode;
  writes: boolean;
  /** UPSTREAMS_WRITE_ALLOW as written, one entry each (writeAllowOf types them). */
  writeAllow: string[];
  /** UPSTREAMS_WRITE_KINDS: the kinds it lists that this server knows. Left out: unset, so every kind (writeKindsOf). */
  writeKinds?: WriteKind[];
  /** UPSTREAMS_WRITE_PLATFORMS: the panel types it lists that this server knows. Left out: unset, so all three (writePlatformsOf). */
  writePlatforms?: Platform[];
  /** What the three write lists say that this server cannot use, one sentence each. checkUpstreamsSettings refuses to start with any in live mode. */
  writeProblems?: string[];
  /** Seals the providers' sign-ins. Never logged, never sent anywhere. */
  encryptionKey?: string;
  /** The key before the last change of key: tried when opening a sealed sign-in. */
  encryptionKeyPrevious?: string;
  /** UPSTREAMS_DATABASE_URL, or the first configured of the support, Playground and analytics databases. */
  databaseUrl?: string;
  /** Stage 4, UPSTREAMS_BACKGROUND: the scheduler runs. It has an effect only with the dashboard on in live mode. */
  background: boolean;
  /** Stage 4, SUB2API_ADMIN_API_KEY: the background reader's key. Never logged, never sent anywhere but your Sub2API's admin reads (three GETs). */
  adminApiKey?: string;
  /** Stage 4, SUB2API_ADMIN_API_KEY_FULL_ACCESS: accept an admin key that is not scoped (adm_sc_). */
  adminApiKeyFullAccess: boolean;
  /** UPSTREAMS_FIND_MODELS_DAILY: the daily model discovery (daily-find.ts). Left out: on. It runs only with background work and changes on. */
  findModelsDaily?: boolean;
  /**
   * Tests only, never read from the environment: the sample panels answer at
   * once instead of after their realistic delays.
   */
  instant?: boolean;
};

const readBoolean = (value: string | undefined, fallback = false) => {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

const readList = (value: string | undefined) => [...new Set((value ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean))];

const readText = (value: string | undefined) => value?.trim() ? value.trim() : undefined;

/** The session key the BFF falls back to outside production. It is in the repository, so it is never good enough here. */
const DEVELOPMENT_SESSION_KEY = 'kineticrouter-local-development-session-key';
/** Words that mark a value copied from an example file, as ../config.ts checks for SESSION_ENCRYPTION_KEY. */
const PLACEHOLDER = /(replace|generate|change.?me|random.?secret)/i;
const MIN_KEY_LENGTH = 32;
/** The prefix of Sub2API's scoped admin keys, which can be limited to reading. */
export const SCOPED_ADMIN_KEY_PREFIX = 'adm_sc_';
/** SUB2API_ADMIN_API_KEY: 16 to 512 printable ASCII characters with no spaces, so a header can carry it. */
const ADMIN_KEY = /^[\x21-\x7e]{16,512}$/;

/** One entry of UPSTREAMS_WRITE_ALLOW. */
export type WriteAllowEntry = { kind: 'group' | 'account' | 'provider'; id: string };
const ALLOW_ENTRY = /^(group|account|provider):(.+)$/;

/**
 * UPSTREAMS_WRITE_ALLOW typed: the entries it can use, and a sentence for
 * each it cannot (a bare id, an unknown kind, an empty id).
 */
export function parseWriteAllow(list: string[]): { entries: WriteAllowEntry[]; problems: string[] } {
  const entries: WriteAllowEntry[] = [];
  const problems: string[] = [];
  for (const item of list) {
    const match = ALLOW_ENTRY.exec(item);
    const id = match?.[2]?.trim();
    if (match && id) entries.push({ kind: match[1] as WriteAllowEntry['kind'], id });
    else if (!item.includes(':')) problems.push(`UPSTREAMS_WRITE_ALLOW: “${item}” needs its kind: group:${item}, account:${item} or provider:${item}.`);
    else problems.push(`UPSTREAMS_WRITE_ALLOW: “${item}” is not group:<id>, account:<id> or provider:<id>.`);
  }
  return { entries, problems };
}

/** A comma list of known values: those it names, and a sentence for each unknown one. */
function readKnown<T extends string>(name: string, value: string | undefined, known: readonly T[]): { values?: T[]; problems: string[] } {
  if (value === undefined || !value.trim()) return { problems: [] };
  const items = readList(value.toLowerCase());
  const values = items.filter((item): item is T => (known as readonly string[]).includes(item));
  const problems = items.filter(item => !(known as readonly string[]).includes(item)).map(item => `${name}: “${item}” is not one of ${known.join(', ')}.`);
  return { values, problems };
}

export function readUpstreamsSettings(env: Record<string, string | undefined> = process.env): UpstreamsSettings {
  const enabled = readBoolean(env.UPSTREAMS_ENABLED);
  const mode = (env.UPSTREAMS_MODE ?? '').trim().toLowerCase() || 'demo';
  if (enabled && mode !== 'demo' && mode !== 'live') throw new Error('UPSTREAMS_MODE must be demo or live.');
  const encryptionKey = readText(env.UPSTREAMS_ENCRYPTION_KEY);
  const encryptionKeyPrevious = readText(env.UPSTREAMS_ENCRYPTION_KEY_PREVIOUS);
  const databaseUrl = readText(env.UPSTREAMS_DATABASE_URL) ?? readText(env.SUPPORT_DATABASE_URL) ?? readText(env.PLAYGROUND_DATABASE_URL) ?? readText(env.ANALYTICS_DATABASE_URL);
  const writeAllow = readList(env.UPSTREAMS_WRITE_ALLOW);
  const kinds = readKnown('UPSTREAMS_WRITE_KINDS', env.UPSTREAMS_WRITE_KINDS, writeKinds);
  const panels = readKnown('UPSTREAMS_WRITE_PLATFORMS', env.UPSTREAMS_WRITE_PLATFORMS, platforms);
  const writeProblems = [...parseWriteAllow(writeAllow).problems, ...kinds.problems, ...panels.problems];
  // Unset lists intentionally mean unrestricted. A malformed trial list must not mean the same thing.
  for (const name of ['UPSTREAMS_WRITE_ALLOW', 'UPSTREAMS_WRITE_KINDS', 'UPSTREAMS_WRITE_PLATFORMS']) {
    if (env[name]?.trim() && !readList(env[name]).length) writeProblems.push(`${name}: expected at least one entry, not just separators.`);
  }
  // Lenient here, like the write lists: checkUpstreamsSettings refuses a key it cannot use, in live mode only.
  const adminApiKey = readText(env.SUB2API_ADMIN_API_KEY);
  return {
    enabled,
    mode: mode === 'live' ? 'live' : 'demo',
    writes: readBoolean(env.ENABLE_UPSTREAM_WRITES),
    writeAllow,
    ...(kinds.values ? { writeKinds: kinds.values } : {}),
    ...(panels.values ? { writePlatforms: panels.values } : {}),
    ...(writeProblems.length ? { writeProblems } : {}),
    ...(encryptionKey ? { encryptionKey } : {}),
    ...(encryptionKeyPrevious ? { encryptionKeyPrevious } : {}),
    ...(databaseUrl ? { databaseUrl } : {}),
    background: readBoolean(env.UPSTREAMS_BACKGROUND),
    ...(adminApiKey ? { adminApiKey } : {}),
    adminApiKeyFullAccess: readBoolean(env.SUB2API_ADMIN_API_KEY_FULL_ACCESS),
    findModelsDaily: readBoolean(env.UPSTREAMS_FIND_MODELS_DAILY, true),
  };
}

function checkKey(name: string, value: string, sessionKeys: string[]) {
  if (value.length < MIN_KEY_LENGTH) throw new Error(`${name} must contain at least ${MIN_KEY_LENGTH} characters.`);
  if (PLACEHOLDER.test(value)) throw new Error(`${name} must be generated; the example placeholder is not allowed.`);
  if (sessionKeys.includes(value)) throw new Error(`${name} must differ from SESSION_ENCRYPTION_KEY.`);
}

/**
 * SUB2API_ADMIN_API_KEY, when set: one line a header can carry, and a scoped
 * key unless SUB2API_ADMIN_API_KEY_FULL_ACCESS. The messages never include it.
 * Checked even while UPSTREAMS_BACKGROUND is off, though it is then not used.
 */
function checkAdminKey(settings: Pick<UpstreamsSettings, 'adminApiKey' | 'adminApiKeyFullAccess'>) {
  const key = settings.adminApiKey;
  if (key === undefined) return;
  if (!ADMIN_KEY.test(key)) throw new Error('SUB2API_ADMIN_API_KEY must be one line of letters, digits and symbols with no spaces (it is sent as a header).');
  if (!key.startsWith(SCOPED_ADMIN_KEY_PREFIX) && !settings.adminApiKeyFullAccess) throw new Error('SUB2API_ADMIN_API_KEY must be a scoped admin key (it starts with adm_sc_), limited to reading. To use a full admin key anyway, set SUB2API_ADMIN_API_KEY_FULL_ACCESS=true.');
}

/**
 * Stops the start when the settings cannot work. Only live mode with the
 * dashboard on needs a key, and only it refuses write lists or an admin key
 * it cannot use: a BFF with the dashboard off, or in demo mode, starts
 * without either.
 */
export function checkUpstreamsSettings(settings: UpstreamsSettings, env: Record<string, string | undefined> = process.env): UpstreamsSettings {
  if (!settings.enabled || settings.mode !== 'live') return settings;
  if (!settings.encryptionKey) throw new Error('UPSTREAMS_ENCRYPTION_KEY is required when UPSTREAMS_MODE=live: it seals the providers’ sign-ins. Generate at least 32 random characters, or set UPSTREAMS_MODE=demo.');
  const sessionKeys = [DEVELOPMENT_SESSION_KEY, ...(env.SESSION_ENCRYPTION_KEY ? [env.SESSION_ENCRYPTION_KEY] : [])];
  checkKey('UPSTREAMS_ENCRYPTION_KEY', settings.encryptionKey, sessionKeys);
  if (settings.encryptionKeyPrevious) {
    checkKey('UPSTREAMS_ENCRYPTION_KEY_PREVIOUS', settings.encryptionKeyPrevious, sessionKeys);
    if (settings.encryptionKeyPrevious === settings.encryptionKey) throw new Error('UPSTREAMS_ENCRYPTION_KEY_PREVIOUS must differ from UPSTREAMS_ENCRYPTION_KEY.');
  }
  const problems = settings.writeProblems ?? parseWriteAllow(settings.writeAllow).problems;
  if (problems.length) throw new Error(problems.join(' '));
  checkAdminKey(settings);
  return settings;
}

/** The kinds of change this server sends: UPSTREAMS_WRITE_KINDS, or every kind when it is unset. */
export const writeKindsOf = (settings: Pick<UpstreamsSettings, 'writeKinds'>): WriteKind[] => settings.writeKinds ? [...settings.writeKinds] : [...writeKinds];
/** The panel types set-ups and tests may change: UPSTREAMS_WRITE_PLATFORMS, or all three when it is unset. */
export const writePlatformsOf = (settings: Pick<UpstreamsSettings, 'writePlatforms'>): Platform[] => settings.writePlatforms ? [...settings.writePlatforms] : [...platforms];
export const kindAllowed = (settings: Pick<UpstreamsSettings, 'writeKinds'>, kind: WriteKind) => writeKindsOf(settings).includes(kind);
export const platformAllowed = (settings: Pick<UpstreamsSettings, 'writePlatforms'>, platform: Platform) => writePlatformsOf(settings).includes(platform);

/** UPSTREAMS_WRITE_ALLOW's usable entries. */
export const writeAllowOf = (settings: Pick<UpstreamsSettings, 'writeAllow'>): WriteAllowEntry[] => parseWriteAllow(settings.writeAllow).entries;

/** Trial mode for `GET meta` (admins only): what the allow-list limits changes to, or null without one. */
export function writeTrialOf(settings: Pick<UpstreamsSettings, 'writeAllow'>): WriteTrial | null {
  const entries = writeAllowOf(settings);
  if (!entries.length) return null;
  const of = (kind: WriteAllowEntry['kind']) => entries.filter(entry => entry.kind === kind).map(entry => entry.id);
  return { groups: of('group'), accounts: of('account'), providers: of('provider') };
}

export const upstreamsConfig: UpstreamsSettings = checkUpstreamsSettings(readUpstreamsSettings());

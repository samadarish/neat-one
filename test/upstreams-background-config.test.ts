import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { PROVIDER_RELAY_PAIRING_HEADERS } from '../packages/portal-contract/src/upstreams';
import { logger } from '../apps/bff/src/logger';
import { checkUpstreamsSettings, readUpstreamsSettings } from '../apps/bff/src/upstreams/config';
import { createUpstreams } from '../apps/bff/src/upstreams/index';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';

// Stage 4 design, section 7 items 1 and 7: the background switches, the admin key's checks, and log redaction.

const SEALING = 'u'.repeat(24) + '-sealing-key-for-tests';
const SCOPED = 'adm_sc_' + 'r'.repeat(24);
const FULL = 'admin-' + 'f'.repeat(30);
const liveOn = { UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'live', UPSTREAMS_ENCRYPTION_KEY: SEALING };
const refusal = (env: Record<string, string>) => {
  try { checkUpstreamsSettings(readUpstreamsSettings(env), {}); } catch (error) { return error as Error; }
  return undefined;
};

describe('the background switches', () => {
  it('are off by default', () => {
    const settings = readUpstreamsSettings({});
    expect(settings.background).toBe(false);
    expect(settings.adminApiKeyFullAccess).toBe(false);
    expect(settings.adminApiKey).toBeUndefined();
    expect('adminApiKey' in settings).toBe(false);
  });

  it('reads all three, the key trimmed, and an empty key as none', () => {
    const settings = readUpstreamsSettings({ ...liveOn, UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: `  ${SCOPED}\n`, SUB2API_ADMIN_API_KEY_FULL_ACCESS: 'yes' });
    expect(settings).toMatchObject({ background: true, adminApiKey: SCOPED, adminApiKeyFullAccess: true });
    expect(readUpstreamsSettings({ UPSTREAMS_BACKGROUND: 'on', SUB2API_ADMIN_API_KEY: '   ' })).toMatchObject({ background: true, adminApiKeyFullAccess: false });
    expect(readUpstreamsSettings({ SUB2API_ADMIN_API_KEY: '   ' }).adminApiKey).toBeUndefined();
    expect(readUpstreamsSettings({ UPSTREAMS_BACKGROUND: 'false', SUB2API_ADMIN_API_KEY_FULL_ACCESS: '0' })).toMatchObject({ background: false, adminApiKeyFullAccess: false });
  });

  it('starts live mode with background on and no key: the key is never required', () => {
    expect(refusal({ ...liveOn, UPSTREAMS_BACKGROUND: 'true' })).toBeUndefined();
    expect(refusal({ ...liveOn, UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED })).toBeUndefined();
  });

  it('refuses a key that is not scoped in live mode with the dashboard on, without saying the key', () => {
    const error = refusal({ ...liveOn, UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: FULL });
    expect(error?.message).toMatch(/must be a scoped admin key \(it starts with adm_sc_\).*SUB2API_ADMIN_API_KEY_FULL_ACCESS=true/);
    expect(error?.message).not.toContain(FULL);
    // Checked even with background off, though it is then not used.
    expect(refusal({ ...liveOn, SUB2API_ADMIN_API_KEY: FULL })?.message).toMatch(/scoped admin key/);
  });

  it('accepts a full admin key with SUB2API_ADMIN_API_KEY_FULL_ACCESS=true', () => {
    expect(refusal({ ...liveOn, UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: FULL, SUB2API_ADMIN_API_KEY_FULL_ACCESS: 'true' })).toBeUndefined();
  });

  it('refuses a key a header cannot carry, or of the wrong length, without saying it', () => {
    const bad = [
      `${SCOPED.slice(0, 12)} ${SCOPED.slice(12)}`,
      `${SCOPED.slice(0, 12)}\n${SCOPED.slice(12)}`,
      `${SCOPED.slice(0, 12)}\t${SCOPED.slice(12)}`,
      `${SCOPED}é`,
      'adm_sc_short',
      'adm_sc_' + 'x'.repeat(506),
    ];
    for (const key of bad) {
      const error = refusal({ ...liveOn, SUB2API_ADMIN_API_KEY: key, SUB2API_ADMIN_API_KEY_FULL_ACCESS: 'true' });
      expect(error?.message, JSON.stringify(key)).toBe('SUB2API_ADMIN_API_KEY must be one line of letters, digits and symbols with no spaces (it is sent as a header).');
    }
    // 16 and 512 characters are both fine.
    expect(refusal({ ...liveOn, SUB2API_ADMIN_API_KEY: 'adm_sc_' + 'x'.repeat(9) })).toBeUndefined();
    expect(refusal({ ...liveOn, SUB2API_ADMIN_API_KEY: 'adm_sc_' + 'x'.repeat(505) })).toBeUndefined();
  });

  it('starts demo mode and a BFF with the dashboard off whatever the key', () => {
    for (const key of [FULL, 'not a key at all', 'x']) {
      expect(refusal({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'demo', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: key })).toBeUndefined();
      expect(refusal({ UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: key })).toBeUndefined();
      expect(() => createUpstreams(readUpstreamsSettings({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'demo', SUB2API_ADMIN_API_KEY: key }))).not.toThrow();
      expect(() => createUpstreams(readUpstreamsSettings({ UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live', SUB2API_ADMIN_API_KEY: key }))).not.toThrow();
    }
    expect(() => createUpstreams(readUpstreamsSettings({ ...liveOn, SUB2API_ADMIN_API_KEY: FULL }), { parts: { store: new MemoryUpstreamStore() } })).toThrow(/scoped admin key/);
  });
});

describe('meta with the background switches', () => {
  const meta = (env: Record<string, string | undefined>) => createUpstreams(readUpstreamsSettings(env), { parts: { store: new MemoryUpstreamStore() } }).meta();

  it('says background off in demo mode and with the dashboard off, whatever the switches say', () => {
    for (const env of [
      { UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'demo', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED },
      { UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED },
      { UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'demo', UPSTREAMS_BACKGROUND: 'true' },
    ]) {
      const value = meta(env);
      expect(value.background).toBe(false);
      expect(value.backgroundOwn ?? false).toBe(false);
    }
    // Live mode with the switch off: off.
    expect(meta(liveOn)).toMatchObject({ background: false });
    expect(meta(liveOn).backgroundOwn ?? false).toBe(false);
  });

  it('says background on in live mode with the switch on, and backgroundOwn only with a key', () => {
    expect(meta({ ...liveOn, UPSTREAMS_BACKGROUND: 'true' })).toMatchObject({ background: true });
    expect(meta({ ...liveOn, UPSTREAMS_BACKGROUND: 'true' }).backgroundOwn ?? false).toBe(false);
    expect(meta({ ...liveOn, UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED })).toMatchObject({ background: true, backgroundOwn: true });
    expect(meta({ ...liveOn, SUB2API_ADMIN_API_KEY: SCOPED })).toMatchObject({ background: false });
    expect(meta({ ...liveOn, SUB2API_ADMIN_API_KEY: SCOPED }).backgroundOwn ?? false).toBe(false);
  });
});

describe('the daily model discovery switch (9 Dec 2026)', () => {
  const meta = (env: Record<string, string | undefined>) => createUpstreams(readUpstreamsSettings(env), { parts: { store: new MemoryUpstreamStore() } }).meta();
  const on = { ...liveOn, UPSTREAMS_BACKGROUND: 'true', ENABLE_UPSTREAM_WRITES: 'true' };

  it('is on unless set off, and runs only with background work and changes on', () => {
    expect(readUpstreamsSettings({}).findModelsDaily).toBe(true);
    expect(readUpstreamsSettings({ UPSTREAMS_FIND_MODELS_DAILY: 'false' }).findModelsDaily).toBe(false);
    expect(meta(on)).toMatchObject({ background: true, findModelsDaily: true });
    expect(meta({ ...on, UPSTREAMS_FIND_MODELS_DAILY: 'off' }).findModelsDaily).toBe(false);
    expect(meta({ ...on, ENABLE_UPSTREAM_WRITES: 'false' }).findModelsDaily).toBe(false);
    expect(meta({ ...on, UPSTREAMS_WRITE_KINDS: 'setup' }).findModelsDaily).toBe(false);
    expect(meta({ ...on, UPSTREAMS_WRITE_PLATFORMS: 'newapi' }).findModelsDaily).toBe(false);
    // Background off, demo mode: not said at all.
    expect(meta({ ...liveOn, ENABLE_UPSTREAM_WRITES: 'true' })).not.toHaveProperty('findModelsDaily');
    expect(meta({ ...on, UPSTREAMS_MODE: 'demo' })).not.toHaveProperty('findModelsDaily');
  });
});

describe('log redaction', () => {
  const target = logger as unknown as Record<symbol, unknown>;
  const original = target[pino.symbols.streamSym];
  const level = logger.level;
  afterEach(() => {
    target[pino.symbols.streamSym] = original;
    logger.level = level;
  });
  const capture = () => {
    const lines: string[] = [];
    target[pino.symbols.streamSym] = { write: (line: string) => { lines.push(line); } };
    logger.level = 'debug';
    return lines;
  };

  it('redacts Connect and relay credentials while keeping request diagnostics', () => {
    const lines = capture();
    const provider = 'sample-panel-id', secret = 'test-only-pairing-marker';
    const headers = {
      [PROVIDER_RELAY_PAIRING_HEADERS.provider]: provider,
      [PROVIDER_RELAY_PAIRING_HEADERS.secret]: secret,
      accept: 'application/json',
    };
    logger.warn({
      headers, req: { headers: { ...headers } }, request: { headers: { ...headers } },
      secret, ticket: { secret }, pairings: [{ secret }], body: { pairings: [{ secret }] },
    }, 'relay check');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).not.toContain(provider);
    const entry = JSON.parse(lines[0]!);
    for (const logged of [entry.headers, entry.req.headers, entry.request.headers]) {
      expect(logged.accept).toBe('application/json');
      expect(logged[PROVIDER_RELAY_PAIRING_HEADERS.secret]).toBe('[REDACTED]');
    }
    expect(headers[PROVIDER_RELAY_PAIRING_HEADERS.secret]).toBe(secret);
  });

  it('hides the admin key, the sealing keys and an x-api-key header, at the top and one level down', () => {
    const lines = capture();
    const sealing = 's'.repeat(40);
    const previous = 'p'.repeat(40);
    logger.info({
      adminApiKey: SCOPED,
      settings: { adminApiKey: SCOPED, encryptionKey: sealing, encryptionKeyPrevious: previous, background: true },
      encryptionKey: sealing,
      encryptionKeyPrevious: previous,
      headers: { 'x-api-key': SCOPED, accept: 'application/json' },
      x: { headers: { 'x-api-key': SCOPED } },
    }, 'redaction check');
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    for (const secret of [SCOPED, sealing, previous]) expect(line).not.toContain(secret);
    const parsed = JSON.parse(line);
    expect(parsed.adminApiKey).toBe('[REDACTED]');
    expect(parsed.settings).toEqual({ adminApiKey: '[REDACTED]', encryptionKey: '[REDACTED]', encryptionKeyPrevious: '[REDACTED]', background: true });
    expect(parsed.encryptionKey).toBe('[REDACTED]');
    expect(parsed.headers).toEqual({ 'x-api-key': '[REDACTED]', accept: 'application/json' });
    expect(parsed.x.headers['x-api-key']).toBe('[REDACTED]');
  });

  it('still hides the request headers it hid before', () => {
    const lines = capture();
    logger.warn({ req: { headers: { 'x-api-key': SCOPED, authorization: `Bearer ${SCOPED}` } } }, 'redaction check');
    expect(lines[0]).not.toContain(SCOPED);
  });
});

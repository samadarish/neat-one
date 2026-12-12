import { decryptJson, encryptJson } from '../crypto.js';
import type { UpstreamsSettings } from './config.js';
import { UpstreamsError } from './errors.js';
import type { KeyBox, SealedKeyContent } from './ops.js';
import type { StoredAuth } from './store.js';

/**
 * Provider sign-ins, sealed before they are stored: AES-256-GCM through
 * ../crypto.ts under UPSTREAMS_ENCRYPTION_KEY.
 *
 * - The sealed text starts with the format's key id, `v1.`.
 * - The plaintext carries the provider id and the panel's origin (scheme,
 *   host and port) next to the sign-in. Both are checked when opening, so a
 *   sign-in is never read back for another provider or sent to another address.
 * - UPSTREAMS_ENCRYPTION_KEY_PREVIOUS, when set, is tried after the current
 *   key. A sign-in it opens is reported as due to be sealed again, and syncs
 *   do that (sync.ts), so a change of key needs no one to type anything.
 * - Anything that cannot be opened is 409 CREDENTIALS_UNREADABLE, "Stored
 *   login unreadable: enter it again.", never a 500 and never the reason.
 */
export interface CredentialBox {
  /** Seals one provider's sign-in for one panel origin. */
  seal(input: SealInput): string;
  /** Opens a sealed sign-in. 409 CREDENTIALS_UNREADABLE when it cannot be read, or was sealed for another provider or origin. */
  open(sealed: string, expect: SealTarget): StoredAuth;
  /** Opens like `open`, and says whether the previous key was needed: then it should be sealed again with the current one. */
  openChecked(sealed: string, expect: SealTarget): OpenedCredentials;
}

export type SealTarget = { providerId: string; origin: string };
export type SealInput = SealTarget & { auth: StoredAuth };
export type OpenedCredentials = { auth: StoredAuth; reseal: boolean };

/** The key id of the sealed format. A new format or key scheme gets a new id. */
const VERSION = 'v1.';
/**
 * Demo mode only, when no key is set: the sample sign-ins kept in memory are
 * sealed with this. It is in the repository, so it guards sample data and
 * nothing else; live mode refuses to start without its own key (config.ts).
 */
const DEMO_KEY = 'kineticrouter-provider-dashboard-demo-mode-sample-data-only';

export function credentialsUnreadable(): UpstreamsError {
  return new UpstreamsError(409, 'CREDENTIALS_UNREADABLE', 'Stored login unreadable: enter it again.');
}

const isText = (value: unknown): value is string => typeof value === 'string';

function isStoredAuth(value: unknown): value is StoredAuth {
  if (!value || typeof value !== 'object') return false;
  const auth = value as Record<string, unknown>;
  if (auth.method === 'password') return isText(auth.login) && isText(auth.password);
  if (auth.method === 'access_token') return isText(auth.accessToken) && (auth.userId === undefined || isText(auth.userId));
  // A sign-in handed over with Connect: the server's own token pair (browser-session.ts).
  if (auth.method === 'browser_session') {
    return isText(auth.accessToken) && isText(auth.refreshToken) && typeof auth.accessExpiresAt === 'number' && Number.isFinite(auth.accessExpiresAt) && isText(auth.account);
  }
  // A sign-in kept in Chrome: only the hash of the extension's secret (relay.ts).
  if (auth.method === 'browser_relay') return isText(auth.secretHash) && /^[0-9a-f]{64}$/.test(auth.secretHash) && isText(auth.account);
  return false;
}

/** Seals with one key. */
export function sealCredentials(input: SealInput, key: string): string {
  return `${VERSION}${encryptJson({ providerId: input.providerId, origin: input.origin, auth: input.auth }, key)}`;
}

/** Opens with the first of `keys` that can, checks the provider and origin, and says which key it took. */
function openWith(sealed: string, expect: SealTarget, keys: string[]): { auth: StoredAuth; key: number } {
  if (!isText(sealed) || !sealed.startsWith(VERSION)) throw credentialsUnreadable();
  const body = sealed.slice(VERSION.length);
  for (const [index, key] of keys.entries()) {
    let value: unknown;
    try { value = decryptJson<unknown>(body, key); } catch { continue; }
    const content = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (content.providerId !== expect.providerId || content.origin !== expect.origin || !isStoredAuth(content.auth)) throw credentialsUnreadable();
    return { auth: content.auth, key: index };
  }
  throw credentialsUnreadable();
}

/** Opens with the first key that can, and checks the provider and origin. */
export function openCredentials(sealed: string, expect: SealTarget, keys: string[]): StoredAuth {
  return openWith(sealed, expect, keys).auth;
}

/**
 * The box for one BFF. Live mode always has a checked key (config.ts). Demo
 * mode uses the same code, with the demo key when none is set.
 */
export function createCredentialBox(settings: Pick<UpstreamsSettings, 'mode' | 'encryptionKey' | 'encryptionKeyPrevious'>): CredentialBox {
  const current = settings.encryptionKey ?? (settings.mode === 'demo' ? DEMO_KEY : undefined);
  if (!current) throw new UpstreamsError(503, 'UPSTREAMS_KEY_MISSING', 'UPSTREAMS_ENCRYPTION_KEY is not set.');
  const previous = settings.encryptionKeyPrevious;
  const keys = [current, ...(previous && previous !== current ? [previous] : [])];
  return {
    seal: input => sealCredentials(input, current),
    open: (sealed, expect) => openWith(sealed, expect, keys).auth,
    openChecked: (sealed, expect) => {
      const { auth, key } = openWith(sealed, expect, keys);
      return { auth, reseal: key > 0 };
    },
  };
}

// ---------------------------------------------------------------- Keys this dashboard makes on panels (Stage 3)

/**
 * The key id of the sealed format of keys made on providers' panels (design
 * 9): `k1.` + encryptJson({providerId, origins, keyId, key}).
 */
const KEY_VERSION = 'k1.';

/** A sealed key that cannot be opened: never the reason, never the key. */
export function keyUnreadable(): UpstreamsError {
  return new UpstreamsError(409, 'KEY_UNREADABLE', 'The key this change made can no longer be read here. Clean up deletes it by its id.');
}

/** A key asked to go to an address it was not sealed for: one added after the key was made, or another provider's. */
export function keyAddressRefused(origin: string): UpstreamsError {
  return new UpstreamsError(400, 'KEY_ADDRESS_REFUSED', `The key was made for this provider’s addresses at that time, so it is never sent to ${origin.slice(0, 120)}.`);
}

/** An address as a key's origins are kept: scheme, host and port, lower case. Null when it is not an address. */
export function keyOrigin(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch { return null; }
}

function isSealedKey(value: unknown): value is SealedKeyContent {
  if (!value || typeof value !== 'object') return false;
  const content = value as Record<string, unknown>;
  return isText(content.providerId) && isText(content.keyId) && isText(content.key) && content.key.length > 0
    && Array.isArray(content.origins) && content.origins.every(isText);
}

/**
 * The box for keys this dashboard makes on providers' panels (ops.ts
 * KeyBox). A key is sealed the moment its create reply arrives, with the
 * provider it belongs to and the origins it may ever be sent to (your
 * Sub2API's and that provider's listed API addresses at that moment), and is
 * opened only for one use: the account create body, the billing check, or a
 * test request. Opening checks the provider and that the destination is one
 * of the sealed origins, so an address added later never receives an
 * existing key. The previous encryption key is tried after the current one.
 */
export function createKeyBox(settings: Pick<UpstreamsSettings, 'mode' | 'encryptionKey' | 'encryptionKeyPrevious'>): KeyBox {
  const current = settings.encryptionKey ?? (settings.mode === 'demo' ? DEMO_KEY : undefined);
  if (!current) throw new UpstreamsError(503, 'UPSTREAMS_KEY_MISSING', 'UPSTREAMS_ENCRYPTION_KEY is not set.');
  const previous = settings.encryptionKeyPrevious;
  const keys = [current, ...(previous && previous !== current ? [previous] : [])];
  return {
    seal(content) {
      const origins = [...new Set(content.origins.map(keyOrigin).filter((origin): origin is string => origin !== null))];
      return `${KEY_VERSION}${encryptJson({ providerId: content.providerId, origins, keyId: content.keyId, key: content.key }, current)}`;
    },
    open(sealed, use) {
      if (!isText(sealed) || !sealed.startsWith(KEY_VERSION)) throw keyUnreadable();
      const body = sealed.slice(KEY_VERSION.length);
      for (const key of keys) {
        let value: unknown;
        try { value = decryptJson<unknown>(body, key); } catch { continue; }
        if (!isSealedKey(value) || value.providerId !== use.providerId) throw keyUnreadable();
        const origin = keyOrigin(use.origin);
        if (!origin || !value.origins.includes(origin)) throw keyAddressRefused(origin ?? use.origin);
        return { providerId: value.providerId, origins: [...value.origins], keyId: value.keyId, key: value.key };
      }
      throw keyUnreadable();
    },
  };
}

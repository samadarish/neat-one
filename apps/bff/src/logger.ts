import pino from 'pino';
import { PROVIDER_RELAY_PAIRING_HEADERS } from '@kineticrouter/portal-contract/upstreams';
import { config } from './config.js';

export const logger = pino({
  level: config.logLevel,
  base: { service: 'kineticrouter-customer-portal' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'request.headers.authorization',
      'request.headers.cookie',
      'password',
      'oldPassword',
      'newPassword',
      'accessToken',
      'refreshToken',
      'tempToken',
      'verifyCode',
      'verify_code',
      'code',
      'cookies',
      'access_token',
      'refresh_token',
      'client_secret',
      '*.key',
      '*.customKey',
      // Provider dashboard: panel sign-ins, created keys and admin API keys.
      'api_key',
      '*.api_key',
      'credentials',
      '*.credentials',
      '*.password',
      'req.headers["x-api-key"]',
      'request.headers["x-api-key"]',
      // Connect tickets and relay pairings. Node normalizes incoming header names to lowercase.
      ...Object.values(PROVIDER_RELAY_PAIRING_HEADERS).flatMap(name => [
        `headers["${name}"]`,
        `*.headers["${name}"]`,
      ]),
      'secret',
      '*.secret',
      'pairings[*].secret',
      '*.pairings[*].secret',
      '*.accessToken',
      '*.refreshToken',
      // Stage 3: a key a change made, sealed (made items keep it in a column of its own).
      'keySealed',
      '*.keySealed',
      'sealedKey',
      '*.sealedKey',
      // Stage 4: the background reader's admin key, the sign-in sealing key, and a nested headers object.
      'adminApiKey',
      '*.adminApiKey',
      'encryptionKey',
      '*.encryptionKey',
      'encryptionKeyPrevious',
      '*.encryptionKeyPrevious',
      'headers["x-api-key"]',
      '*.headers["x-api-key"]',
    ],
    censor: '[REDACTED]',
  },
});

const storageFailures = new Map<string, { until: number; suppressed: number }>();

/**
 * Storage failures reach clients as generic unavailable responses, so the cause
 * is recorded here. One line per scope every five seconds keeps an outage readable.
 */
export function logStorageFailure(scope: string, error: unknown): void {
  const now = Date.now();
  const recent = storageFailures.get(scope);
  if (recent && recent.until > now) { recent.suppressed += 1; return; }
  const cause = error instanceof Error ? error : new Error(String(error));
  logger.error({
    scope,
    failure: { name: cause.name, message: cause.message, errorCode: (cause as { code?: unknown }).code },
    ...(recent?.suppressed ? { suppressed: recent.suppressed } : {}),
  }, 'Storage operation failed');
  storageFailures.set(scope, { until: now + 5_000, suppressed: 0 });
}

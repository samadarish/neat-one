import pino from 'pino';
import { PROVIDER_RELAY_PAIRING_HEADERS } from '@kineticrouter/portal-contract/upstreams';
import { config } from './config.js';

// Errors from HTTP and database clients can include whole requests in their
// messages, causes or custom fields. Keep the operation at the call site and
// only serialize known diagnostic metadata, even for nested library errors.
const errorNames = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'AbortError', 'TimeoutError', 'Sub2ApiError', 'UpstreamsError', 'DatabaseError',
  'SocketClosedUnexpectedlyError', 'ClientClosedError', 'ConnectionTimeoutError',
]);
const systemCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'EACCES', 'ENOENT', 'ENOSPC', 'EMFILE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'SERVICE_UNAVAILABLE',
]);

function errorDiagnostic(error: unknown) {
  if (!(error instanceof Error)) return { name: 'Error' };
  const { name, code, status } = error as Error & { code?: unknown; status?: unknown };
  const knownCode = typeof code === 'string' && (systemCodes.has(code) || /^[0-9]{2}[A-Z0-9]{3}$/.test(code));
  return {
    name: errorNames.has(name) ? name : 'Error',
    ...(knownCode ? { errorCode: code } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
  };
}

export const logger = pino({
  level: config.logLevel,
  serializers: { err: errorDiagnostic },
  base: { service: 'kineticrouter-customer-portal' },
  redact: {
    paths: [
      // Exclude request credentials even when a library preserves header casing.
      ...['authorization', 'Authorization', 'cookie', 'Cookie', 'set-cookie', 'Set-Cookie',
        'x-csrf-token', 'X-CSRF-Token', 'X-Api-Key', 'X-API-Key'].flatMap(name => [
          `headers["${name}"]`, `*.headers["${name}"]`,
        ]),
      'csrfToken', '*.csrfToken', 'sessionId', '*.sessionId',
      'apiKey', '*.apiKey', 'clientSecret', '*.clientSecret',
      '*.oldPassword', '*.newPassword', '*.tempToken', '*.verifyCode', '*.verify_code',
      '*.access_token', '*.refresh_token', '*.client_secret',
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
 * Record diagnostic fields only. One line per scope every five seconds keeps an outage readable.
 */
export function logStorageFailure(scope: string, error: unknown): void {
  const now = Date.now();
  const recent = storageFailures.get(scope);
  if (recent && recent.until > now) { recent.suppressed += 1; return; }
  logger.error({
    scope,
    failure: errorDiagnostic(error),
    ...(recent?.suppressed ? { suppressed: recent.suppressed } : {}),
  }, 'Storage operation failed');
  storageFailures.set(scope, { until: now + 5_000, suppressed: 0 });
}

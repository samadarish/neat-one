import pino from 'pino';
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

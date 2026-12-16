// A panel error can echo request headers, a URL or nested/escaped JSON. Drop
// the entire affected field so a second value or a quoted suffix cannot leak.
const credentialField = /(?:^|[^a-z0-9])(?:authorization|(?:set-)?cookie|(?:x[-_])?api[-_ ]?key|password|passwd|(?:client[-_]?|pairing[-_]?)?secret|(?:(?:access|refresh|id|session)[-_]?)?token|session[-_]?id)\\?["']?\s*[:=]|[?&]key=/i;
const credentialValue = /\bbearer\s+[a-z0-9._~+/-]{4,}|\bsk-[a-z0-9_-]{8,}|\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.|https?:\/\/[^:/\s@]+:[^/\s@]+@/i;

/** Keep normal diagnostics. Bound untrusted text before grouping or persisting it. */
export function errorText(value: string, field: 'message' | 'body' = 'message'): string {
  if (value.length > (field === 'body' ? 4096 : 1024)) return 'Long provider error omitted.';
  if (credentialField.test(value) || credentialValue.test(value)) return 'Credential details removed.';
  return value;
}

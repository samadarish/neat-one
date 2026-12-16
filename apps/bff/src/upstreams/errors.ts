/**
 * Every error the provider dashboard answers with. It has its own branch in
 * app.onError, ahead of Sub2ApiError, so its messages reach the console as
 * written: public-errors.ts would rewrite names such as Sub2API, and a
 * provider's 401 must never sign the administrator out.
 */
export type UpstreamsErrorStatus = 400 | 403 | 404 | 409 | 413 | 423 | 429 | 502 | 503;

export class UpstreamsError extends Error {
  /**
   * `details`: what the console needs besides the message (who holds the
   * write lock, the values Undo would overwrite, the items a provider still
   * has). Plain data only: never a reply, a request body or a secret.
   */
  constructor(readonly status: UpstreamsErrorStatus, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'UpstreamsError';
  }
}

/**
 * Your own Sub2API answered 401 to a request a change sent with the signed-in
 * administrator's session. The executor records the step as not sent,
 * finishes the change record, then throws `original` (the Sub2ApiError) so
 * app.onError answers 401 and the console signs in again, as reads do.
 * Nothing else from a change leaves as a Sub2ApiError.
 */
export class OwnSessionExpired extends Error {
  constructor(readonly original: unknown) {
    super('Your session on your Sub2API ended.');
    this.name = 'OwnSessionExpired';
  }
}

/** The fallback when a form fails validation without a message of its own. */
export const INVALID_INPUT_MESSAGE = 'Check the highlighted fields and try again.';

/**
 * Turns a validation failure into the dashboard's own error, keeping the first
 * issue's message so the form can show it. Anything else is returned unchanged.
 */
export function toUpstreamsError(error: unknown, bodyRead: boolean): unknown {
  if (error instanceof UpstreamsError) return error;
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray((error as { issues: unknown }).issues)) {
    const issue = (error as { issues: Array<{ message?: unknown }> }).issues[0];
    return new UpstreamsError(400, 'VALIDATION_ERROR', typeof issue?.message === 'string' && issue.message ? issue.message : INVALID_INPUT_MESSAGE);
  }
  // A body that is not valid JSON is the caller's mistake.
  if (error instanceof SyntaxError && bodyRead) return new UpstreamsError(400, 'VALIDATION_ERROR', INVALID_INPUT_MESSAGE);
  return error;
}

/** Sub2API in simple mode: the sentence every refusal it causes uses (C27). */
export const SIMPLE_MODE_MESSAGE = 'Your Sub2API runs in simple mode: groups do not limit which accounts serve customers.';

/** What a kind of change is called in a refusal. */
const kindNames: Record<string, string> = {
  accounts_route: 'Address switches', model_routing: 'Changes to who serves a model', remove_accounts: 'Deleting accounts', setup: 'Set-ups', price_test: 'Price tests and model speed tests',
};
const platformNames: Record<string, string> = { sub2api: 'Sub2API', newapi: 'New API', oneapi: 'One API' };

/**
 * Trial mode's refusal of one thing, in plain words (ops.ts trialWhat gives
 * `what`: "maticai (provider:maticai-6f2b89)"), without a full stop: plans
 * and undos end it there, the executor adds that nothing was sent.
 */
export const trialRefusedText = (what: string) => `Trial mode: ${what} isn’t on the trial list (UPSTREAMS_WRITE_ALLOW)`;

/**
 * The refusals of Stage 3's changes, worded once so the routes, the executor
 * and the tests say the same thing. Codes are those of the design (sections
 * 3, 7 and 11).
 */
export const changeErrors = {
  /** UPSTREAMS_WRITE_KINDS leaves this kind out. Undo, clean-up and check never get it. */
  kindOff: (kind: string) => new UpstreamsError(403, 'UPSTREAM_WRITE_KIND_OFF', `${kindNames[kind] ?? 'These changes'} are not switched on yet on this server.`, { kind }),
  /** UPSTREAMS_WRITE_PLATFORMS leaves this panel type out. */
  platformOff: (platform: string) => new UpstreamsError(403, 'UPSTREAM_WRITE_PLATFORM_OFF', `Changes on ${platformNames[platform] ?? platform} panels are not switched on on this server.`, { platform }),
  /** UPSTREAMS_WRITE_ALLOW (trial mode) does not list what a step touches. */
  notAllowed: (what: string) => new UpstreamsError(403, 'UPSTREAM_WRITE_NOT_ALLOWED', `${trialRefusedText(what)}, so nothing was sent.`, { what }),
  /** The fresh read at apply time gives another plan than the preview. Nothing was sent. */
  planChanged: () => new UpstreamsError(409, 'PLAN_CHANGED', 'Something changed on your Sub2API since this preview. Check the new steps.'),
  /** Another change holds the write lock. `holder` null: its holder record was not found. */
  changeRunning: (holder: { adminName: string; since: string } | null) => new UpstreamsError(409, 'CHANGE_RUNNING',
    holder ? `Another change is being applied (by ${holder.adminName}, started ${holder.since}). Try again when it finishes.` : 'Another change is running. Try again when it finishes.',
    holder ? { admin: holder.adminName, since: holder.since } : undefined),
  /** A sync holds the provider's lock for more than 5 s. */
  providerBusy: (provider: string) => new UpstreamsError(409, 'PROVIDER_BUSY', `${provider} is syncing. Try again in a minute.`, { provider }),
  /** The plan is blocked (its reason). */
  blocked: (reason: string) => new UpstreamsError(400, 'CHANGE_BLOCKED', reason),
  nothingToChange: () => new UpstreamsError(400, 'NOTHING_TO_CHANGE', 'Nothing to change: it is already set this way.'),
  /** A value this change set was changed since, so Undo would overwrite it. */
  undoRefused: (refused: unknown[]) => new UpstreamsError(409, 'UNDO_REFUSED', 'It was changed after this change, so Undo would overwrite that. Change it in Sub2API, or undo the later change first.', { refused }),
  /** A later change to the same thing must be undone first. */
  undoBlocked: (later: { id: string; title: string } | null, reason?: string) => new UpstreamsError(409, 'UNDO_BLOCKED',
    reason ?? (later ? `Undo “${later.title}” first: it changed the same thing later.` : 'This change cannot be undone.'), later ? { changeId: later.id, title: later.title } : undefined),
  /** Today's test budget cannot cover the first request. */
  budgetExceeded: (provider: string, leftUsd: number) => new UpstreamsError(409, 'BUDGET_EXCEEDED', `Today’s test budget for ${provider} has $${leftUsd.toFixed(2)} left.`, { leftUsd }),
  /** Keys or accounts this dashboard made at the provider still exist (section 8). */
  providerInUse: (items: unknown[]) => new UpstreamsError(409, 'PROVIDER_IN_USE', 'This provider still has keys or accounts this dashboard made. Clean them up first, or press Check again if you removed them by hand.', { items }),
  /** Sub2API runs in simple mode (C27). */
  simpleMode: () => new UpstreamsError(400, 'SIMPLE_MODE', SIMPLE_MODE_MESSAGE),
  /** An id Sub2API would not take as an int64 (C25). */
  badId: (id: string) => new UpstreamsError(400, 'BAD_ID', `This id is not a number Sub2API accepts: ${id.slice(0, 40)}.`),
  /** A provider refused the stored sign-in on a change: never passed on as a 401. */
  providerAuthRejected: (provider: string) => new UpstreamsError(502, 'PROVIDER_AUTH_REJECTED', `${provider} refused the stored sign-in, so nothing was sent. It is being renewed: press Retry.`),
  /** Your Sub2API wants its compliance notice accepted (423). */
  complianceRequired: () => new UpstreamsError(423, 'SUB2API_COMPLIANCE_REQUIRED', 'Your Sub2API wants you to accept its compliance notice first. Open Sub2API’s admin pages, accept it, then try again.'),
} as const;

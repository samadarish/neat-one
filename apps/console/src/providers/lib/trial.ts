import type { WriteKind, WriteTrial } from '@kineticrouter/portal-contract/upstreams';

/**
 * Trial mode (UPSTREAMS_WRITE_ALLOW) in the dialogs: whether the server would
 * refuse a change before sending anything, worked out from what the dialog
 * knows up front, so its button is off with the reason instead of failing on
 * the first step. It mirrors the server's rule (apps/bff/src/upstreams/ops.ts
 * AllowList), and only where that rule is decided by what is passed here:
 *
 * - No entries at all: no limit. With any entry, a part left empty allows
 *   nothing of that kind (no `provider:` entry: no provider may be changed).
 * - A price test or model speed test only sends requests to its provider's
 *   panel: it needs `provider:<id>`.
 * - A set-up, and a change of who serves a model, touch your group in every
 *   step: they need `group:<id>`. A new key and account (no account of that
 *   provider group in your group yet) also need `provider:<id>`.
 * - An address switch edits each account that moves: it needs
 *   `account:<id>` and `group:<id>` for every group the account is in.
 *
 * Undo, clean-up and Check again never ask: the server decides those.
 */

/** One thing a change touches: its id, and the name the owner knows it by when the dialog has one. */
export type TrialTarget = { id: string; name?: string | null };

export type TrialTargets = {
  /** price_test: the provider tested. setup, model_routing: a provider a new key and account would be made on. */
  providers?: TrialTarget[];
  /** setup, model_routing: your group the change is in. */
  groups?: TrialTarget[];
  /** accounts_route: the accounts that would move, with the groups each is in. */
  accounts?: Array<TrialTarget & { groups?: TrialTarget[] }>;
};

const LIST = 'isn’t on the trial list (UPSTREAMS_WRITE_ALLOW)';

/** True when trial mode limits nothing: no allow-list, or one with no entries. */
export const trialOpen = (trial: WriteTrial | null | undefined): boolean =>
  !trial || (!trial.groups.length && !trial.accounts.length && !trial.providers.length);

/** The name when known, else the id. */
const label = (target: TrialTarget) => target.name?.trim() || target.id;

/**
 * Why trial mode would refuse a change of this kind to these targets, in
 * plain words with the entry to add, or undefined when it would not.
 */
export function trialRefusal(trial: WriteTrial | null | undefined, kind: WriteKind, targets: TrialTargets): string | undefined {
  if (trialOpen(trial)) return undefined;
  const allowed = trial!;
  const provider = (targets.providers ?? []).find(item => !allowed.providers.includes(item.id));
  const group = (targets.groups ?? []).find(item => !allowed.groups.includes(item.id));
  switch (kind) {
    case 'price_test':
      return provider && `Trial mode: ${label(provider)} ${LIST}, so test requests to it are refused. Add provider:${provider.id} to the list to test it.`;
    case 'setup':
    case 'model_routing':
      // The server meets the new key (the provider) before the account in your group.
      if (provider) return `Trial mode: ${label(provider)} ${LIST}, so no key and account can be set up on it. Add provider:${provider.id} to the list to use it.`;
      if (group) return kind === 'setup'
        ? `Trial mode: your group ${label(group)} ${LIST}, so set-ups in it are refused. Add group:${group.id} to the list to set up here.`
        : `Trial mode: your group ${label(group)} ${LIST}, so changes to who serves its models are refused. Add group:${group.id} to the list to change them.`;
      return undefined;
    case 'accounts_route':
      for (const account of targets.accounts ?? []) {
        // As the server checks: every group of the account first, then the account.
        const outside = (account.groups ?? []).find(item => !allowed.groups.includes(item.id));
        if (outside) return `Trial mode: ${label(account)} is in your group ${label(outside)}, which ${LIST}, so its address can’t be switched. Add group:${outside.id} to the list to switch it.`;
        if (!allowed.accounts.includes(account.id)) return `Trial mode: ${label(account)} ${LIST}, so its address can’t be switched. Add account:${account.id} to the list to switch it.`;
      }
      return undefined;
  }
}

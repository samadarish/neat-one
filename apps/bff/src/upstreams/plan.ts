import { platformLabels, type ChangeKind, type ChangeRequest, type ChangeStep, type ConfirmKind, type Difference, type MarginGroup, type MarginReport, type MarginRow, type NeedsConfirm, type OwnAccount, type Platform, type ProviderRole, type ServeOption, type StepState } from '@kineticrouter/portal-contract/upstreams';
import { accountServes, canSchedule, hostFirstText, hostOf, modelCoverage, originOf, routingRuleOf, supportsModelRouting, trustedWithChanges, type ModelRoute, type OwnAccountRaw, type OwnGroupRaw, type OwnSnapshot } from '@kineticrouter/upstream-client';
import { SIMPLE_MODE_MESSAGE, UpstreamsError, trialRefusedText } from './errors.js';
import { dayText } from './not-served.js';
import {
  accountNameFor, idempotencyKeyFor, isRef, isWireId, keyNameFor, opShape, planHash, refTo, resolveRef, resolveSymbols, shownName, trialNamesOf, trialWhat,
  type AllowList, type IdOrRef, type Keeper, type Op, type OpOf, type Ref, type RoutingKeyChange, type StepRecord,
} from './ops.js';

/**
 * Changes the dashboard makes for you, worked out before anything is sent:
 * - pointing accounts at another of their provider's API addresses;
 * - choosing which providers serve a model (on, backup or off);
 * - setting a provider up in one of your groups: a key on its panel, an
 *   account for that key on your Sub2API, the account in your group;
 * - deleting accounts that serve nothing: one whose last model is switched
 *   off, or paused ones you pick (with the keys this dashboard made for them).
 *
 * A plan is its operations in order (`ops`, one per step, ops.ts), the
 * preview's steps (one per op) and the hash apply must send. What the ops do
 * to your Sub2API as read (`applyOps`) gives the preview's "after"; the
 * executor (executor.ts) sends them.
 *
 * Order, so a run that stops part-way never takes away what is not yet
 * replaced: new keys, key checks, new accounts (born expired) and their
 * pause; models added to accounts; the group's routing; new accounts switched
 * on; then what is taken away (models out of lists, accounts paused, then
 * deleted, then their keys made here). A plan
 * is blocked when it would leave a model with nothing serving it, and keeps
 * the accounts that will serve it (`keepers`) for the executor to read again
 * before the first op that takes something away.
 *
 * What serves a model today is read from Sub2API (routing.ts
 * `routingFromSub2Api`): on = listed in the model's routing rule (Claude
 * groups), used first while it has room; backup = not listed, but its model
 * list serves the model (or is empty): it takes the overflow and outages;
 * off = its model list leaves the model out, or it is paused or expired.
 */

// ---------------------------------------------------------------- What was made here

/** A key this dashboard made on a provider's panel. The key itself is never kept in the clear or shown. */
export type CreatedKey = { id: string; upstreamId: string; group: string; name: string; hint: string };
/** An upstream account this dashboard made on your Sub2API. `models`: the models in its model list. `priority`: Sub2API's, lowest first. */
export type CreatedAccount = { id: string; name: string; platform: string; baseUrl: string; groupId: string; upstreamId: string; group: string; keyId: string; models: string[]; createdAt: string; priority?: number | null };
/** Something this dashboard made (store.ts `MadeRecord`), as the account matcher takes it. */
type Made = { account: CreatedAccount; key: CreatedKey };

const identity = (models: string[]) => Object.fromEntries(models.map(model => [model, model]));

// ---------------------------------------------------------------- What a plan is made from, and what it gives

export type PlanProvider = {
  upstreamId: string; upstreamName: string; platform: Platform; groups: string[];
  /** The API address new accounts use, and how it was picked. */
  address: string; addressNote: string;
  /** Every listed API address of the provider (panel address and extra routes), for address switches. Left out: `address` only. */
  addresses?: string[];
  /** How many more keys the panel lets you have (a Sub2API panel allows 200 live keys). Left out or null: not known. */
  keySlotsLeft?: number | null;
  /** The last sync could not sign in, so nothing can be created on its panel. */
  signInFailing: boolean;
};

export type PlanContext = {
  report: MarginReport;
  /** Your Sub2API's accounts, matched to providers. */
  accounts: OwnAccount[];
  /** Your Sub2API as read. */
  own: OwnSnapshot;
  /** Who serves each model of each group today (routing.ts `routingFromSub2Api`). */
  routes: Record<string, Record<string, ModelRoute>>;
  made: Made[];
  providers: PlanProvider[];
  mappings: Record<string, string>;
  now: number;
  /** Your Sub2API's run mode (`GET auth/me`). `simple` blocks set-up, Off and routing (C27). Left out: not known. */
  runMode?: 'standard' | 'simple' | null;
  /** Trial mode: an op it does not allow blocks the plan. Left out: no limit. */
  allow?: AllowList;
  /** Models this dashboard took out of accounts' model lists in changes not undone (`modelsRemovedHere`): those it puts back without asking. */
  removed?: Array<{ accountId: string; model: string }>;
  /**
   * Whether set-ups (UPSTREAMS_WRITE_KINDS `setup`) are switched on. False: an
   * On or Backup choice that needs a new key and account is blocked, since
   * that is a set-up. Left out: switched on.
   */
  setupAllowed?: boolean;
  /** The panel platforms this server may change (UPSTREAMS_WRITE_PLATFORMS): a key made here on another one stays on its panel. Left out: all. */
  panelPlatforms?: Platform[];
};

/** A plan worked out from a context and a request. */
export type BuiltPlan = {
  kind: ChangeKind; title: string; detail: string;
  /** The request it was built from (the hash covers it, with the ops). */
  request: ChangeRequest;
  /** Its operations in order, one per step. */
  ops: Op[];
  /** One per op, in order. */
  steps: ChangeStep[];
  warnings: string[];
  blocked: string | null;
  /** Ticks this plan asks for (they set allowExplicitList or allowAddModels on the request). */
  needsConfirm: NeedsConfirm[];
  /** planHash over kind, request and ops. */
  hash: string;
  /** Per model, the accounts that serve it once the change is made (new ones as Refs). */
  keepers: Keeper[];
  /** The placeholder id each create step's Ref stands for in `targets` and the preview's "after" (`new-1`, `new-key-1`; never sent). */
  previewIds: Record<number, string>;
  /** Models whose cost this changes, to show before and after. */
  affected: Array<{ groupId: string; model: string }>;
  /** What it touches (targetsOf, with preview ids). A later change to the same thing has to be undone first. */
  targets: string[];
  upstreamIds: string[];
  groupIds: string[];
};

/** Where each platform creates and deletes a user's API keys. */
export const keyCalls: Record<Platform, { create: string; remove: string; note(group: string): string }> = {
  sub2api: { create: 'POST /api/v1/keys', remove: 'DELETE /api/v1/keys/:id', note: group => `name, group_id of ${group}, with an Idempotency-Key. The reply holds the full key, which is sealed at once and never shown.` },
  newapi: { create: 'POST /api/token/', remove: 'DELETE /api/token/:id', note: group => `name, group ${group}. The key is read back from the key list (revealed when masked), sealed at once and never shown.` },
  oneapi: { create: 'POST /api/token/', remove: 'DELETE /api/token/:id', note: () => 'name only: One API keys use your account’s one group. The key is sealed at once and never shown.' },
};

const sourceKey = (source: { upstreamId: string; group: string }) => `${source.upstreamId}\u0000${source.group}`;
const list = (names: string[]) => names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const signed = (value: number) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(1)}%`;
const unique = <T>(items: T[]) => [...new Set(items)];
const lowerMedian = (values: number[]) => [...values].sort((left, right) => left - right)[Math.floor((values.length - 1) / 2)]!;
/** Two routing lists hold the same accounts (a list with a new account never equals one without). */
const sameIds = (left: IdOrRef[] | null, right: IdOrRef[] | null) => {
  if (left === null || right === null) return left === right;
  if (left.some(isRef) || right.some(isRef)) return false;
  const a = [...left as string[]].sort(), b = [...right as string[]].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
};

/** The time a new account is born expired at: `expires_at: 1` (C2). */
export const BIRTH_EXPIRY = new Date(1000).toISOString();
/** What a new account gets when there is nothing to copy from (Q10). */
export const NEW_ACCOUNT_DEFAULTS = { priority: 1, concurrency: 10 } as const;
/** How the preview names what a change makes. */
const NEW_ACCOUNT = 'the new account';
const NEW_KEY = 'the new key';
const ADD_MODELS_TEXT = 'Add these models to the accounts’ model lists (they leave them out today).';
const EXPLICIT_LIST_TEXT = 'Write this account’s model list out in full. After this, models added to this group later are not sent to this account until you add them.';
const listNote = (extra?: string) => `Only credentials.model_mapping changes, through Sub2API’s merge update with this one account, so its key and every other setting stay.${extra ? ` ${extra}` : ''}`;

// ---------------------------------------------------------------- The builder

/** Phases, in the order their ops run: creates, models added, routing, new accounts switched on, what is taken away. */
type Phase = 0 | 1 | 2 | 3 | 4;
const CREATE: Phase = 0, ADD: Phase = 1, ROUTING: Phase = 2, SWITCH_ON: Phase = 3, SUBTRACT: Phase = 4;
type Entry = { op: Op; step: ChangeStep; model?: { groupId: string; model: string } };

class Builder {
  private readonly phases: [Entry[], Entry[], Entry[], Entry[], Entry[]] = [[], [], [], [], []];
  readonly warnings: string[] = [];
  readonly upstreamIds = new Set<string>();
  private readonly confirms = new Map<ConfirmKind, NeedsConfirm>();
  /** Per model, why an On choice cannot serve it (named when nothing would serve it). */
  private readonly cannot = new Map<string, string[]>();
  readonly previewIds: Record<number, string> = {};
  private readonly refNames = new Map<number, string>();
  private readonly keepers: Keeper[] = [];
  blocked: string | null = null;
  private madeAccounts = 0;
  /** Accounts this change deletes, by id: every Model Routing rule naming one is written without it first (Sub2API keeps a deleted account's id in its rules, A12). */
  private readonly deleting = new Map<string, OwnAccount>();
  /** Deleted accounts made in Sub2API, not here: their keys stay on the providers' panels. */
  private readonly handMade: string[] = [];
  /** Groups that have their routing op already. */
  private readonly routed = new Set<string>();

  constructor(readonly context: PlanContext) {}

  get now() { return this.context.now; }
  block(reason: string) { this.blocked ??= reason; }
  warn(text: string) { if (!this.warnings.includes(text)) this.warnings.push(text); }
  confirm(kind: ConfirmKind, text: string, item: string, accountId?: string) {
    const entry = this.confirms.get(kind) ?? { kind, text, items: [] };
    if (!entry.items.includes(item)) entry.items.push(item);
    if (accountId !== undefined && !entry.accountIds?.includes(accountId)) entry.accountIds = [...(entry.accountIds ?? []), accountId];
    this.confirms.set(kind, entry);
  }
  cannotServe(model: string, reason: string) { this.cannot.set(model, unique([...(this.cannot.get(model) ?? []), reason])); }

  own(text: string, note?: string): ChangeStep { return { on: 'own', where: 'Your Sub2API', text, call: '', ...(note ? { note } : {}) }; }
  at(provider: { upstreamId: string; upstreamName: string }, text: string, note?: string): ChangeStep { return { on: 'provider', where: provider.upstreamName, upstreamId: provider.upstreamId, text, call: '', ...(note ? { note } : {}) }; }

  /** Adds an op. Returns the Ref of the position it will have if it is a create: creates come first, so that position is known now. */
  push(phase: Phase, entry: Entry): Ref {
    const ref = refTo(this.phases[CREATE].length);
    this.phases[phase].push(entry);
    return ref;
  }
  get entries(): Entry[] { return this.phases.flat(); }
  get hasOps(): boolean { return this.phases.some(phase => phase.length > 0); }
  ops(): Op[] { return this.entries.map(entry => entry.op); }

  // ------------------------------------------------ Reading the context

  group(groupId: string): MarginGroup {
    const group = this.context.report.groups.find(item => item.group.id === groupId);
    if (!group) throw new UpstreamsError(404, 'GROUP_NOT_FOUND', 'This group no longer exists on your Sub2API.');
    return group;
  }
  raw(groupId: string): OwnGroupRaw | undefined {
    return this.context.own.groups.find(item => item.id === groupId);
  }
  row(group: MarginGroup, model: string): MarginRow {
    const row = group.rows.find(item => item.model === model);
    if (!row) throw new UpstreamsError(404, 'MODEL_NOT_FOUND', `This group does not sell ${model}.`);
    return row;
  }
  route(groupId: string, model: string): ModelRoute | undefined {
    return this.context.routes[groupId]?.[model];
  }
  provider(upstreamId: string): PlanProvider {
    const provider = this.context.providers.find(item => item.upstreamId === upstreamId);
    if (!provider) throw new UpstreamsError(400, 'UPSTREAM_NOT_FOUND', 'Choose a provider from the list.');
    return provider;
  }
  /** The provider group's price for a model your group sells, or an error naming what is missing. */
  option(row: MarginRow, source: { upstreamId: string; group: string }): ServeOption {
    const provider = this.provider(source.upstreamId);
    if (!provider.groups.includes(source.group)) throw new UpstreamsError(400, 'GROUP_NOT_FOUND', `${provider.upstreamName} has no group named ${source.group}.`);
    const option = row.options.find(item => sourceKey(item) === sourceKey(source));
    if (!option) throw new UpstreamsError(400, 'MODEL_NOT_OFFERED', `${provider.upstreamName} · ${source.group} does not offer ${row.model}.`);
    return option;
  }
  /** Sub2API runs in simple mode: from `GET auth/me`, or a group read without its routing (C27). */
  simple(groupId?: string): boolean {
    return this.context.runMode === 'simple' || (groupId !== undefined && this.raw(groupId)?.routingMissing === true);
  }
  /**
   * Your accounts in one of your groups that buy from one provider group and
   * can be scheduled now (paused or expired ones are left out). Accounts whose
   * model list leaves a model out are kept: switching that model on may put it
   * back in their list rather than making a new key.
   */
  members(groupId: string, source: { upstreamId: string; group: string }): OwnAccount[] {
    return this.context.accounts.filter(account => canSchedule(account, this.now) && account.groupIds.includes(groupId) && account.match.upstreamId === source.upstreamId && account.match.group === source.group);
  }
  /**
   * Matched by one of the provider's listed addresses, by you, or made here: a domain-only match is not trusted with a change.
   * The engine's rule (routing.ts trustedWithChanges), which the chooser's ServeOption.hostFirst uses too, so they agree.
   */
  trusted(account: OwnAccount): boolean {
    return trustedWithChanges(account);
  }
  addHostFirst(account: OwnAccount): string {
    return hostFirstText(account);
  }
  /** In your group and no other: its `group_ids` is exactly [G]. */
  onlyHere(account: Pick<OwnAccount, 'groupIds'>, groupId: string): boolean {
    return account.groupIds.length === 1 && account.groupIds[0] === groupId;
  }
  mapping(account: OwnAccount): Record<string, string> {
    return { ...this.context.own.accounts.find(item => item.id === account.id)?.modelMapping };
  }
  removedHere(accountId: string, model: string): boolean {
    return this.context.removed?.some(item => item.accountId === accountId && item.model === model) ?? false;
  }
  groupNames(ids: string[]): string {
    return list(ids.map(id => this.context.report.groups.find(item => item.group.id === id)?.group.name ?? id));
  }
  othersOf(account: OwnAccount, groupId: string): string {
    const others = account.groupIds.filter(id => id !== groupId);
    return `your ${this.groupNames(others)} group${others.length > 1 ? 's' : ''}`;
  }
  /** Stops a per-model change Sub2API would not apply as asked. */
  guardComposite(route: ModelRoute | undefined, group: MarginGroup, model: string): void {
    if (route?.composite) this.block(`A composite route (${route.composite}) picks who serves ${model} in ${group.group.name}. Change it on your Sub2API.`);
  }
  priceWarnings(group: MarginGroup, row: MarginRow, option: ServeOption): void {
    const where = `${option.upstreamName} · ${option.group}`;
    // A test request found it does not serve the model there (not-served.ts).
    if (option.notServed) this.warn(`${where} answered a test request on ${dayText(option.notServed.at)} that it does not serve ${row.model}: ${option.notServed.message.replace(/[.!]+$/, '')}.`);
    if (option.realBlended === null) this.warn(`No price is known yet for ${row.model} at ${where}, so its cost will show as unknown until a sync or a price test finds it.`);
    else if (option.marginPct !== null && option.marginPct < 0) this.warn(`${where} costs more for ${row.model} than ${group.group.name} earns on it (${signed(option.marginPct)}).`);
  }
  /** What a rule does outside Claude groups (C1), and how rules covering a model rank when an exact one is written (C6). */
  ruleWarnings(group: MarginGroup, model: string, writesExact: boolean): void {
    const raw = this.raw(group.group.id);
    if (!raw) return;
    const rule = routingRuleOf(raw, model);
    if (!supportsModelRouting(group.group.platform)) {
      if (rule.key) this.warn(`The Model Routing rule ${rule.key} in ${group.group.name} is ignored by Sub2API 0.2.26: it applies in Claude groups only.`);
      return;
    }
    if (!writesExact) return;
    if (rule.via === 'prefix') this.warn(`The Model Routing rule ${rule.key} in ${group.group.name} covers ${model} today. A rule for ${model} alone is written, which Sub2API uses instead of it.`);
    if (rule.via === 'ambiguous') this.warn(`${list(rule.prefixes)} all cover ${model} in ${group.group.name}, so Sub2API picks one of them at random today. A rule for ${model} alone is written, which Sub2API uses instead.`);
  }

  // ------------------------------------------------ Ops

  /**
   * A key on the provider and an account for it on your Sub2API, in one of
   * your groups, born expired and paused; switched on near the end of the
   * change. Returns the new account's Ref, or null when it cannot be made.
   */
  newAccount(group: MarginGroup, source: { upstreamId: string; group: string }, models: string[]): Ref | null {
    const provider = this.provider(source.upstreamId);
    const groupId = group.group.id;
    this.upstreamIds.add(provider.upstreamId);
    if (provider.signInFailing) { this.block(`${provider.upstreamName}’s sign-in is failing, so no key can be created on its panel. Fix the sign-in first.`); return null; }
    if (this.simple(groupId)) { this.block(SIMPLE_MODE_MESSAGE); return null; }
    const index = this.madeAccounts++;
    const ids = { accountId: `new-${index + 1}`, keyId: `new-key-${index + 1}` };
    const { accounts, now } = this.context;
    const platform = group.group.platform;
    const where = `${provider.upstreamName} · ${source.group}`;

    // Copied from the accounts that serve these models in this group today (Q10).
    const peers = accounts.filter(account => canSchedule(account, now) && account.groupIds.includes(groupId) && models.some(model => accountServes(account, model)));
    const numbers = (values: Array<number | null | undefined>) => values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const priorities = numbers(peers.map(account => account.priority));
    const concurrencies = numbers(peers.map(account => account.concurrency)).filter(value => value > 0);
    const loads = numbers(peers.map(account => account.loadFactor)).filter(value => value > 0);
    const priority = priorities.length ? Math.min(...priorities) : NEW_ACCOUNT_DEFAULTS.priority;
    const concurrency = concurrencies.length ? lowerMedian(concurrencies) : NEW_ACCOUNT_DEFAULTS.concurrency;
    const loadFactor = loads.length ? lowerMedian(loads) : null;
    const copied = priorities.length || concurrencies.length
      ? `copied from ${list(peers.map(account => account.name))}: the lowest priority${concurrencies.length ? ', their middle concurrency' : ''}${loadFactor !== null ? ' and load factor' : ''}`
      : `nothing to copy from, so priority ${NEW_ACCOUNT_DEFAULTS.priority} and concurrency ${NEW_ACCOUNT_DEFAULTS.concurrency}`;

    const keyName = keyNameFor(group.group.name, index + 1);
    const name = accountNameFor(provider.upstreamName, source.group, group.group.name, index + 1);
    const baseUrl = originOf(provider.address);
    const calls = keyCalls[provider.platform];

    const keyRef = this.push(CREATE, {
      op: { kind: 'provider.createKey', upstreamId: provider.upstreamId, upstreamName: provider.upstreamName, platform: provider.platform, providerGroup: provider.platform === 'oneapi' ? null : source.group, name: keyName, purpose: 'setup', quota: 'none', expiry: 'never', idempotencyKey: null },
      step: this.at(provider, `Create a key named ${shownName(keyName)}${provider.platform === 'oneapi' ? '' : ` in its ${source.group} group`}`, `${calls.note(source.group)} No spending limit, no expiry. The name ends with this change’s id, set when applied.`),
    });
    this.refNames.set(keyRef.step, NEW_KEY);
    this.previewIds[keyRef.step] = ids.keyId;
    if (provider.platform !== 'oneapi') {
      this.push(CREATE, {
        op: { kind: 'provider.checkKey', upstreamId: provider.upstreamId, upstreamName: provider.upstreamName, platform: provider.platform, key: keyRef, name: keyName, providerGroup: source.group, billing: provider.platform === 'sub2api', capped: false },
        step: this.at(provider, `Check the new key is in ${source.group}${provider.platform === 'sub2api' ? ' and works' : ''}`, provider.platform === 'sub2api'
          ? `Its group id must be the one chosen; then GET /v1/sub2api/billing with the key must name ${source.group}.`
          : `Its group must be ${source.group}.`),
      });
    }
    const billingProbe = provider.platform === 'sub2api';
    const accountRef = this.push(CREATE, {
      op: {
        kind: 'own.createAccount', groupId, groupName: group.group.name, upstreamId: provider.upstreamId, providerGroup: source.group, name, platform, baseUrl,
        key: keyRef, modelMapping: identity(models), priority, concurrency, loadFactor, billingProbe, idempotencyKey: '',
      },
      step: this.own(`Create the account ${shownName(name)} with the new key, in your ${group.group.name} group, serving ${list(models)}`,
        `platform ${platform}, type apikey, group_ids [${groupId}], base_url ${baseUrl} (${provider.addressNote}), priority ${priority}, concurrency ${concurrency}${loadFactor !== null ? `, load factor ${loadFactor}` : ''} (${copied}). Born expired (expires_at 1, auto-pause on), so Sub2API sends it nothing until the last step${billingProbe ? '; Sub2API checks its key’s provider group every 30 minutes' : ''}. Sent with an Idempotency-Key.`),
    });
    this.refNames.set(accountRef.step, NEW_ACCOUNT);
    this.previewIds[accountRef.step] = ids.accountId;
    this.push(CREATE, {
      op: { kind: 'own.setSchedulable', accountId: accountRef, accountName: name, before: true, after: false, groupIds: [groupId] },
      step: this.own('Pause the new account while it is set up', 'A second guard besides its birth expiry. Read back: expired, paused.'),
    });
    this.push(SWITCH_ON, {
      op: { kind: 'own.updateAccount', accountId: accountRef, accountName: name, groupIds: [groupId], field: 'expires_at', before: BIRTH_EXPIRY, after: null },
      step: this.own('Clear the new account’s birth expiry', 'expires_at 0, nothing else.'),
    });
    this.push(SWITCH_ON, {
      op: { kind: 'own.setSchedulable', accountId: accountRef, accountName: name, before: false, after: true, groupIds: [groupId] },
      step: this.own('Switch the new account on', `Last of the additions, so nothing is sent to it before the rest is in place. Read back: in ${group.group.name}, schedulable, no expiry.`),
    });

    this.warn(`The new account at ${where} serves only ${list(models)}: other models of ${group.group.name} are not sent to it.`);
    if (platform === 'openai') this.warn(`Sub2API sends one paid test request (/v1/responses) through a new OpenAI API-key account when it is created, so ${where} is charged for one small request.`);
    if (typeof provider.keySlotsLeft === 'number' && provider.keySlotsLeft < 10) this.warn(`${provider.upstreamName} lets you make ${provider.keySlotsLeft} more key${provider.keySlotsLeft === 1 ? '' : 's'}. Delete keys you no longer use on its panel first if this one fails.`);
    const unknown = accounts.filter(item => canSchedule(item, now) && item.groupIds.includes(groupId) && item.match.upstreamId === provider.upstreamId && !item.match.group);
    if (unknown.length) this.warn(`You already have ${unknown.length === 1 ? 'an account' : 'accounts'} at ${provider.upstreamName} in ${group.group.name} whose provider group is not chosen: ${list(unknown.map(item => item.name))}. If ${unknown.length === 1 ? 'it buys' : 'one buys'} from ${source.group}, choose that under Upstream accounts instead of making a new key.`);
    const paused = accounts.filter(item => !canSchedule(item, now) && item.groupIds.includes(groupId) && item.match.upstreamId === provider.upstreamId && item.match.group === source.group);
    if (paused.length) this.warn(`${list(paused.map(item => item.name))} at ${where} ${paused.length === 1 ? 'is' : 'are'} paused or expired in ${group.group.name}, so a new account is made. Switch ${paused.length === 1 ? 'it' : 'them'} on in Sub2API instead to use ${paused.length === 1 ? 'it' : 'them'}.`);
    return accountRef;
  }

  /** Puts models in an account's model list, in one op. Nothing to do when the list is empty (every model) or has them. */
  addModels(account: OwnAccount, groupId: string, models: string[], why: 'put_back' | 'confirmed'): void {
    const before = this.mapping(account);
    if (!Object.keys(before).length) return;
    const missing = models.filter(model => !accountServes({ models: Object.keys(before) }, model));
    if (!missing.length) return;
    // Real mappings X → Y are kept; a model added maps to itself.
    const after = { ...before, ...identity(missing) };
    this.push(ADD, {
      op: { kind: 'own.updateAccount', accountId: account.id, accountName: account.name, groupIds: [...account.groupIds], field: 'model_mapping', before, after, models: missing, change: 'add' },
      step: this.own(why === 'put_back' ? `Put ${list(missing)} back in ${account.name}’s model list` : `Add ${list(missing)} to ${account.name}’s model list`,
        listNote(why === 'put_back' ? 'This dashboard took it out earlier.' : 'You ticked “Add”.')),
      model: { groupId, model: missing[0]! },
    });
  }

  /**
   * Takes a model out of an account's model list, only for an account in this
   * group alone. A list that serves it only through a `prefix*` entry is not
   * touched (C31); an empty list (every model) is written out in full only
   * with `allowExplicitList`; an account whose last model goes is deleted
   * (retire).
   */
  removeModel(account: OwnAccount, group: MarginGroup, option: ServeOption, model: string, allowExplicit: boolean): void {
    const groupId = group.group.id;
    const routable = supportsModelRouting(group.group.platform);
    if (account.ignoresModelList) { this.block(`${account.name} ignores its model list (an OpenAI passthrough account), so ${model} cannot be switched off for it alone. Change it in Sub2API.`); return; }
    if (!this.onlyHere(account, groupId)) {
      this.warn(`${account.name} also serves ${this.othersOf(account, groupId)}, so ${model} stays in its model list. ${routable
        ? `In ${group.group.name} it then takes ${model} only for the overflow and outages of the providers you switched on.`
        : `Sub2API can still send it ${model} in ${group.group.name}. Give ${group.group.name} its own account at ${option.upstreamName} to switch it off cleanly.`}`);
      return;
    }
    if (this.simple(groupId)) { this.block(SIMPLE_MODE_MESSAGE); return; }
    const coverage = modelCoverage(account.models, model);
    if (coverage.by === 'pattern') { this.block(`${account.name}’s model list allows ${model} through ${coverage.pattern}: change it in Sub2API.`); return; }
    const before = this.mapping(account);
    let after: Record<string, string>;
    let explicit = false;
    if (coverage.by === 'all') {
      const others = group.rows.map(row => row.model).filter(name => name !== model);
      this.confirm('explicit_list', EXPLICIT_LIST_TEXT, `${account.name}: ${others.length ? list(others) : 'no other model, so it is deleted'}`);
      if (!allowExplicit) { this.block(`${account.name}’s model list is empty, which means every model. Tick “Write this account’s model list out in full” to switch ${model} off for it.`); return; }
      after = identity(others);
      explicit = true;
    } else {
      after = { ...before };
      delete after[model];
    }
    // Nothing left for it to serve (an empty list would mean every model): it is deleted rather than kept paused (12 Dec 2026).
    if (!Object.keys(after).length) {
      this.retire(account, `${model} is the last model it serves, so it is deleted`, { groupId, model });
      return;
    }
    this.push(SUBTRACT, {
      op: { kind: 'own.updateAccount', accountId: account.id, accountName: account.name, groupIds: [...account.groupIds], field: 'model_mapping', before, after, models: [model], change: 'remove', subtractive: true, ...(explicit ? { explicit: true } : {}) },
      step: this.own(`Take ${model} out of ${account.name}’s model list`, explicit ? listNote(`Its list was empty (every model), so it is written out in full: ${list(Object.keys(after))}.`) : listNote()),
      model: { groupId, model },
    });
  }

  /**
   * Deletes an account that serves nothing once this change is made (asked
   * for on 12 Dec 2026): paused first while it is on, deleted once no Model
   * Routing rule names it (routing() and finish() write the rules that do
   * without it), then, for an account this dashboard made, the key it made
   * for it on the provider's panel. `model`: the model whose switch-off
   * leaves it nothing, whose keepers are read again before the pause.
   */
  retire(account: OwnAccount, why = 'so it can be deleted', model?: { groupId: string; model: string }): void {
    const subtract = model ? { subtractive: true as const } : {};
    if (account.schedulable !== false) {
      this.push(SUBTRACT, {
        op: { kind: 'own.setSchedulable', accountId: account.id, accountName: account.name, before: true, after: false, groupIds: [...account.groupIds], ...subtract },
        step: this.own(`Pause ${account.name}: ${why}`, `${model ? 'An empty model list would mean every model. ' : ''}Paused first, so Sub2API sends it nothing while it is deleted.`),
        ...(model ? { model } : {}),
      });
    }
    this.push(SUBTRACT, {
      op: { kind: 'own.deleteAccount', accountId: account.id, accountName: account.name, identity: { platform: account.platform, host: hostOf(account.baseUrl), groupIds: [...account.groupIds], name: account.name }, ...subtract },
      step: this.own(`Delete the account ${account.name}`, 'Sent only while it is paused, no Model Routing rule names it, and its name, platform, address and groups read as now. Done once Sub2API answers that it is gone.'),
      ...(model ? { model } : {}),
    });
    this.deleting.set(account.id, account);
    if (account.match.upstreamId) this.upstreamIds.add(account.match.upstreamId);
    const made = this.context.made.find(item => item.account.id === account.id);
    if (!made) { if (account.match.upstreamId) this.handMade.push(account.name); return; }
    const key = made.key;
    const provider = key.id ? this.context.providers.find(item => item.upstreamId === key.upstreamId) : undefined;
    if (!provider) return;
    const op: Op = { kind: 'provider.deleteKey', upstreamId: provider.upstreamId, upstreamName: provider.upstreamName, platform: provider.platform, keyId: key.id, name: key.name };
    const allow = this.context.allow;
    const kept = this.context.made.some(item => item.key.id === key.id && item.key.upstreamId === key.upstreamId && item.account.id !== account.id) ? 'another account made here uses it'
      : provider.signInFailing ? `${provider.upstreamName}’s sign-in is failing`
      : this.context.panelPlatforms && !this.context.panelPlatforms.includes(provider.platform) ? `changes on ${platformName(provider.platform)} panels are not switched on on this server`
      : allow && !allow.open && allow.refused(op) ? 'trial mode leaves this provider out'
      : null;
    if (kept) { this.warn(`The key ${key.name} stays on ${provider.upstreamName}’s panel (${kept}): delete it there once ${account.name} is gone.`); return; }
    this.upstreamIds.add(provider.upstreamId);
    this.push(SUBTRACT, {
      op,
      step: this.at(provider, `Delete the key ${key.name}, made here for ${account.name}`, `${keyCalls[provider.platform].remove}, after a check that the key with this id still has this name. Done once the panel no longer lists it.`),
    });
  }

  /** A group's routing keys with the accounts this change deletes taken out, plus each other rule of the group naming one of them (an empty list deletes the rule). */
  private withoutDeleted(raw: OwnGroupRaw | undefined, keys: Record<string, RoutingKeyChange>): Record<string, RoutingKeyChange> {
    if (!this.deleting.size) return keys;
    const gone = (id: IdOrRef) => !isRef(id) && this.deleting.has(id);
    const next: Record<string, RoutingKeyChange> = {};
    for (const [key, change] of Object.entries(keys)) {
      const after = change.after?.filter(id => !gone(id)) ?? null;
      next[key] = { before: change.before, after: after?.length ? after : null };
    }
    for (const [key, ids] of Object.entries(raw?.modelRouting ?? {})) {
      if (key in next || !ids.some(gone)) continue;
      const after = ids.filter(id => !gone(id));
      next[key] = { before: [...ids], after: after.length ? after : null };
    }
    return next;
  }

  /** A routing op for each group without one whose rules name an account this change deletes: own-writer refuses the delete while one does. */
  private dropDeletedFromRules(): void {
    if (!this.deleting.size) return;
    for (const raw of this.context.own.groups) {
      if (this.routed.has(raw.id)) continue;
      const keys = this.withoutDeleted(raw, {});
      if (!Object.keys(keys).length) continue;
      if (this.simple(raw.id)) { this.block(SIMPLE_MODE_MESSAGE); continue; }
      const names = [...this.deleting.values()].filter(account => Object.values(raw.modelRouting ?? {}).some(ids => ids.includes(account.id))).map(account => account.name);
      const shown = (ids: IdOrRef[] | null) => ids === null ? 'removed' : ids.map(id => isRef(id) ? NEW_ACCOUNT : this.context.accounts.find(account => account.id === id)?.name ?? id).join(', ');
      const enabled = raw.modelRoutingEnabled === true;
      this.push(ROUTING, {
        op: { kind: 'own.setGroupRouting', groupId: raw.id, groupName: raw.name, keys, enabled: { before: enabled, after: enabled }, updatedAt: raw.updatedAt ?? null },
        step: this.own(`Take ${list(names)} out of ${raw.name}’s Model Routing`, `${Object.entries(keys).map(([key, change]) => `model_routing["${key}"] = ${shown(change.after)}`).join('; ')}. Sub2API keeps a deleted account’s id in its rules, so they are written without it first, with the group’s other rules exactly as read just before.`),
      });
      this.routed.add(raw.id);
    }
  }

  /** One routing op for a group, carrying every key this change sets (C26), and every rule naming an account it deletes. Nothing when nothing changes. */
  routing(group: MarginGroup, asked: Record<string, RoutingKeyChange>, text: string): void {
    const groupId = group.group.id;
    const raw = this.raw(groupId);
    const keys = this.withoutDeleted(raw, asked);
    const enabledBefore = raw?.modelRoutingEnabled === true;
    const changed = Object.fromEntries(Object.entries(keys).filter(([, change]) => !sameIds(change.before, change.after)));
    const writes = Object.values(keys).some(change => change.after !== null);
    const enabledAfter = writes ? true : enabledBefore;
    if (!Object.keys(changed).length && enabledAfter === enabledBefore) return;
    if (this.simple(groupId)) { this.block(SIMPLE_MODE_MESSAGE); return; }
    // A rule already as wanted but switched off is carried too, so turning the switch on is one PUT.
    const sent = Object.keys(changed).length ? changed : keys;
    for (const [model, change] of Object.entries(sent)) this.ruleWarnings(group, model, change.after !== null);
    if (!enabledBefore && enabledAfter) {
      const others = Object.keys(raw?.modelRouting ?? {}).filter(key => !(key in sent));
      if (others.length) this.warn(`Model Routing is off in ${group.group.name}. Turning it on also puts its other rules into force: ${list(others)}.`);
    }
    this.warn(`If ${group.group.name} is open in Sub2API’s group editor, saving it there afterwards puts the old routing back. Reload that page before you save it.`);
    const shown = (ids: IdOrRef[] | null) => ids === null ? 'removed' : ids.map(id => isRef(id) ? NEW_ACCOUNT : this.context.accounts.find(account => account.id === id)?.name ?? id).join(', ');
    const what = Object.entries(sent).map(([key, change]) => `model_routing["${key}"] = ${shown(change.after)}`).join('; ');
    this.push(ROUTING, {
      op: { kind: 'own.setGroupRouting', groupId, groupName: group.group.name, keys: sent, enabled: { before: enabledBefore, after: enabledAfter }, updatedAt: raw?.updatedAt ?? null },
      step: this.own(text, `${what}${enabledAfter && !enabledBefore ? ', with model_routing_enabled on' : ''}. Sent with the group’s other rules exactly as read just before, so only ${Object.keys(sent).length === 1 ? 'this key changes' : 'these keys change'}. Sub2API uses the listed accounts first while they have room; the group’s other accounts that serve the model take the overflow and outages.`),
    });
    this.routed.add(groupId);
  }

  /**
   * Blocks unless every model in `models` is still served in the group once
   * every op has run (new accounts switched on, backups and passthrough
   * accounts counted), and keeps those serving accounts as the keepers of the
   * ops that take that model away (5.2 rule 10).
   */
  guard(group: MarginGroup, models: string[]): void {
    const groupId = group.group.id;
    const state = simulate(this.context.accounts, this.ops());
    for (const model of models) {
      const serving = state.filter(account => account.groupIds.includes(groupId) && canSchedule(account, this.now) && accountServes(account, model));
      if (!serving.length) {
        const why = this.cannot.get(model) ?? [];
        this.block(`This would leave ${model} with nothing serving it in ${group.group.name}.${why.length ? ` ${why.join('. ')}.` : ''}`);
        continue;
      }
      this.keepers.push({ groupId, model, accountIds: serving.map(account => account.ref ?? account.id) });
    }
    for (const entry of this.phases[SUBTRACT]) {
      const at = entry.model;
      if (!at) continue;
      const keepers = this.keepers.filter(keeper => keeper.groupId === at.groupId && keeper.model === at.model);
      if (keepers.length) entry.op.keepers = keepers;
    }
  }

  finish(meta: { kind: ChangeKind; title: string; detail: string; request: ChangeRequest; affected: Array<{ groupId: string; model: string }>; groupIds: string[] }): BuiltPlan {
    this.dropDeletedFromRules();
    if (this.deleting.size) {
      this.warn('A delete cannot be undone. To use a provider group again later, switch it on in the chooser or use Use in my groups: that makes a new key and account.');
      if (this.handMade.length) this.warn(`${list(this.handMade)} ${this.handMade.length === 1 ? 'was' : 'were'} made in Sub2API, not here, so ${this.handMade.length === 1 ? 'its key stays' : 'their keys stay'} on the provider’s panel.`);
    }
    const entries = this.entries;
    const ops = entries.map((entry, position) => {
      const op = entry.op;
      if (op.kind === 'own.createAccount') op.idempotencyKey = idempotencyKeyFor(position);
      if (op.kind === 'provider.createKey' && op.platform === 'sub2api') op.idempotencyKey = idempotencyKeyFor(position);
      return op;
    });
    const steps = entries.map((entry, position): ChangeStep => ({ ...entry.step, call: callOf(entry.op, this.refNames), position }));
    // Ids Sub2API takes only as integers (C25): refused here, before any preview can be applied.
    for (const op of ops) {
      const ids = [
        ...(op.kind === 'own.createAccount' || op.kind === 'own.setGroupRouting' ? [op.groupId] : []),
        ...(op.kind === 'own.setSchedulable' || op.kind === 'own.updateAccount' || op.kind === 'own.deleteAccount' ? (isRef(op.accountId) ? [] : [op.accountId]) : []),
        ...(op.kind === 'own.setSchedulable' || op.kind === 'own.updateAccount' ? op.groupIds : []),
        ...(op.kind === 'own.setGroupRouting' ? Object.values(op.keys).flatMap(change => (change.after ?? []).filter((id): id is string => !isRef(id))) : []),
      ];
      const bad = ids.find(id => !isWireId(id));
      if (bad !== undefined) this.block(`This id is not a number Sub2API accepts: ${bad}.`);
    }
    // Trial mode (UPSTREAMS_WRITE_ALLOW).
    const allow = this.context.allow;
    if (allow && !allow.open) {
      // Names the ops do not carry: the providers this dashboard knows, and your Sub2API's groups.
      const known = trialNamesOf(ops);
      const names = {
        provider: (id: string) => known.provider?.(id) ?? this.context.providers.find(provider => provider.upstreamId === id)?.upstreamName,
        group: (id: string) => known.group?.(id) ?? this.context.own.groups.find(group => group.id === id)?.name,
      };
      for (const op of ops) {
        const refused = allow.refused(op, { groupsOf: id => this.context.own.accounts.find(account => account.id === id)?.groupIds, names });
        if (refused) { this.block(`${trialRefusedText(trialWhat(refused))}.`); break; }
      }
    }
    return {
      kind: meta.kind, title: meta.title, detail: meta.detail, request: meta.request,
      ops, steps,
      warnings: this.warnings, blocked: this.blocked, needsConfirm: [...this.confirms.values()],
      hash: planHash({ kind: meta.kind, request: meta.request, ops }),
      keepers: this.keepers, previewIds: { ...this.previewIds },
      affected: meta.affected, targets: targetsOf(ops, id => isRef(id) ? this.previewIds[id.step] : id),
      upstreamIds: [...this.upstreamIds], groupIds: meta.groupIds,
    };
  }
}

/** The request line a step shows: its op's method and path, a new account or key named as such. */
function callOf(op: Op, names: Map<number, string>): string {
  const { method, path } = opShape(op);
  return `${method} ${path.replace(/\{step (\d+)\}/g, (_match, step: string) => `{${names.get(Number(step)) ?? `step ${step}`}}`)}`;
}

// ---------------------------------------------------------------- Simulating ops

type Simulated = Pick<OwnAccount, 'id' | 'status' | 'groupIds' | 'models'> & { schedulable?: boolean; expiresAt?: string | null; autoPauseOnExpired?: boolean; ignoresModelList?: boolean; ref?: Ref };

/** Your accounts as they would be once `ops` ran: new ones added (with their Ref), model lists, pauses and expiries applied. */
function simulate(accounts: OwnAccount[], ops: Op[]): Simulated[] {
  const state: Simulated[] = accounts.map(account => ({ ...account, models: [...(account.models ?? [])] }));
  const find = (id: IdOrRef) => state.find(account => isRef(id) ? account.ref?.step === id.step : !account.ref && account.id === id);
  ops.forEach((op, position) => {
    switch (op.kind) {
      case 'own.createAccount':
        state.push({ id: `{step ${position}}`, ref: refTo(position), status: 'active', groupIds: [op.groupId], models: Object.keys(op.modelMapping), schedulable: true, expiresAt: BIRTH_EXPIRY, autoPauseOnExpired: true });
        break;
      case 'own.setSchedulable': { const account = find(op.accountId); if (account) account.schedulable = op.after; break; }
      case 'own.updateAccount': {
        const account = find(op.accountId);
        if (!account) break;
        if (op.field === 'model_mapping') account.models = Object.keys(op.after);
        if (op.field === 'expires_at') account.expiresAt = null;
        break;
      }
      case 'own.deleteAccount': { const account = find(op.accountId); if (account) state.splice(state.indexOf(account), 1); break; }
      default: break;
    }
  });
  return state;
}

/**
 * The accounts that serve `model` in your group `groupId` once `ops` ran
 * (none: as now): in the group, schedulable at `now`, and their model list
 * covers it (an empty list, or one that ignores its list, covers every
 * model). What the plans' guard counts, for an undo's (changes.ts).
 */
export function servingAfter(accounts: OwnAccount[], ops: Op[], groupId: string, model: string, now: number): string[] {
  return simulate(accounts, ops).filter(account => !account.ref && account.groupIds.includes(groupId) && canSchedule(account, now) && accountServes(account, model)).map(account => account.id);
}

/**
 * Your Sub2API once `ops` ran (as normalizeOwn would read it), for a preview's
 * or an undo's "after": `idOf` gives each created account its id (a preview
 * placeholder, or the real id). Pure: the snapshot given is left as it was.
 */
export function applyOps(snapshot: OwnSnapshot, ops: Op[], idOf: (ref: Ref) => string): OwnSnapshot {
  let next: OwnSnapshot = { ...snapshot, accounts: snapshot.accounts.map(account => ({ ...account })), groups: snapshot.groups.map(group => ({ ...group, modelRouting: { ...group.modelRouting } })) };
  const resolve = (id: IdOrRef) => isRef(id) ? idOf(id) : id;
  const edit = (id: IdOrRef, change: (account: OwnAccountRaw) => void) => { const account = next.accounts.find(item => item.id === resolve(id)); if (account) change(account); };
  ops.forEach((op, position) => {
    switch (op.kind) {
      case 'own.createAccount':
        next.accounts.push({
          id: idOf(refTo(position)), name: op.name, platform: op.platform, type: 'apikey', baseUrl: op.baseUrl, groupIds: [op.groupId], status: 'active', costMultiplier: null, billingGroup: null,
          schedulable: true, priority: op.priority, modelMapping: { ...op.modelMapping }, concurrency: op.concurrency, ...(op.loadFactor === null ? {} : { loadFactor: op.loadFactor }), expiresAt: BIRTH_EXPIRY, autoPauseOnExpired: true,
        });
        break;
      case 'own.setSchedulable': edit(op.accountId, account => { account.schedulable = op.after; }); break;
      case 'own.updateAccount':
        edit(op.accountId, account => {
          if (op.field === 'base_url') account.baseUrl = op.after;
          else if (op.field === 'model_mapping') account.modelMapping = { ...op.after };
          else delete account.expiresAt;
        });
        break;
      case 'own.setGroupRouting':
        next = {
          ...next, groups: next.groups.map(group => {
            if (group.id !== op.groupId) return group;
            const modelRouting = { ...group.modelRouting };
            for (const [key, change] of Object.entries(op.keys)) {
              if (change.after === null) delete modelRouting[key]; else modelRouting[key] = change.after.map(resolve);
            }
            return { ...group, modelRouting, modelRoutingEnabled: op.enabled.after };
          }),
        };
        break;
      case 'own.deleteAccount': next.accounts = next.accounts.filter(account => account.id !== resolve(op.accountId)); break;
      default: break;
    }
  });
  return next;
}

/**
 * What a change touches, for the undo blocker (7.8): one target per routing
 * key (`group:<id>/model:<key>`), `group:<id>/switch` only when it flips
 * Model Routing on or off, and `account:<id>` for every account op. A model
 * put in or taken out of a model list also targets `group:<id>/model:<model>`
 * in each of the account's groups, so a later change to who serves that
 * model is undone first (an earlier undo could leave nothing serving it).
 * `resolve` gives a new account's id: a preview placeholder, or the real one (executor).
 */
export function targetsOf(ops: Op[], resolve: (id: IdOrRef) => string | undefined): string[] {
  const targets = new Set<string>();
  ops.forEach((op, position) => {
    switch (op.kind) {
      case 'own.setGroupRouting':
        for (const key of Object.keys(op.keys)) targets.add(`group:${op.groupId}/model:${key}`);
        if (op.enabled.before !== op.enabled.after) targets.add(`group:${op.groupId}/switch`);
        break;
      case 'own.createAccount': { const id = resolve(refTo(position)); if (id) targets.add(`account:${id}`); break; }
      case 'own.setSchedulable': case 'own.updateAccount': case 'own.deleteAccount': {
        const id = resolve(op.accountId);
        if (id) targets.add(`account:${id}`);
        if (op.kind === 'own.updateAccount' && op.field === 'model_mapping') for (const groupId of op.groupIds) for (const model of op.models) targets.add(`group:${groupId}/model:${model}`);
        break;
      }
      default: break;
    }
  });
  return [...targets];
}

// ---------------------------------------------------------------- The three Sub2API kinds

/** Which provider groups serve one model in one of your groups: on, backup or off (5.2). */
function planModelRouting(context: PlanContext, request: Extract<ChangeRequest, { kind: 'model_routing' }>): BuiltPlan {
  const builder = new Builder(context);
  const group = builder.group(request.groupId);
  const row = builder.row(group, request.model);
  const model = row.model;
  const groupId = group.group.id;
  const routable = supportsModelRouting(group.group.platform);
  if (builder.simple(groupId)) builder.block(SIMPLE_MODE_MESSAGE);
  builder.guardComposite(builder.route(groupId, model), group, model);
  const names = new Map(row.options.map(option => [sourceKey(option), `${option.upstreamName} · ${option.group}`]));
  const wanted = new Map<string, ProviderRole>();
  if (request.sources) {
    for (const source of request.sources) { builder.option(row, source); wanted.set(sourceKey(source), source.role); }
    if (![...wanted.values()].includes('on')) throw new UpstreamsError(400, 'NO_SOURCE_ON', 'Switch on at least one provider.');
    if (!routable && [...wanted.values()].includes('backup')) throw new UpstreamsError(400, 'BACKUP_UNSUPPORTED', `Sub2API 0.2.26 keeps a backup in Claude groups only. In a ${group.group.platform} group a provider is either on or off.`);
  }

  /** The accounts the routing rule lists after this change: those of every provider group switched on (new ones as Refs). */
  const listed: IdOrRef[] = [];
  for (const option of row.options) {
    // Handing the choice back to Sub2API counts every provider group as on: the model goes back where this dashboard took it out.
    const role = request.sources ? wanted.get(sourceKey(option)) ?? 'off' : 'on';
    const where = names.get(sourceKey(option))!;
    const all = builder.members(groupId, option);
    const members = all.filter(account => builder.trusted(account));
    if (role !== 'off') {
      const untrusted = all.find(account => !builder.trusted(account));
      if (untrusted) { builder.block(builder.addHostFirst(untrusted)); continue; }
      if (!members.length) {
        if (!request.sources) continue;
        // A new key and account are a set-up: with set-ups switched off, so is this (UPSTREAMS_WRITE_KINDS).
        if (context.setupAllowed === false) {
          builder.block(`${where} has no account in ${group.group.name} yet: set it up first (Use in my groups is not switched on on this server).`);
          continue;
        }
        if (role === 'on') builder.priceWarnings(group, row, option);
        const made = builder.newAccount(group, option, [model]);
        if (made && role === 'on') listed.push(made);
        continue;
      }
      if (request.sources && role === 'on') builder.priceWarnings(group, row, option);
      for (const account of members) {
        if (accountServes(account, model)) { if (role === 'on') listed.push(account.id); continue; }
        if (!builder.onlyHere(account, groupId)) {
          builder.warn(`${account.name} leaves ${model} out of its model list and also serves ${builder.othersOf(account, groupId)}, so its list is left alone. Give ${group.group.name} its own account at ${option.upstreamName} to serve ${model} from there.`);
          builder.cannotServe(model, `${where} is ${role}, but ${account.name} also serves ${builder.othersOf(account, groupId)} and leaves ${model} out of its model list`);
          continue;
        }
        const putBack = builder.removedHere(account.id, model);
        if (!putBack) builder.confirm('add_models', ADD_MODELS_TEXT, `Add ${model} to ${account.name}’s model list (it leaves it out today)`, account.id);
        if (putBack || request.allowAddModels) {
          builder.addModels(account, groupId, [model], putBack ? 'put_back' : 'confirmed');
          if (role === 'on') listed.push(account.id);
          continue;
        }
        builder.warn(`${account.name} leaves ${model} out of its model list, so it is left alone. Tick “Add” to put ${model} in it.`);
        builder.cannotServe(model, `${where} is ${role}, but ${account.name} leaves ${model} out of its model list`);
      }
    } else {
      for (const account of all) {
        if (!accountServes(account, model)) continue;
        if (!builder.trusted(account)) { builder.block(builder.addHostFirst(account)); continue; }
        builder.removeModel(account, group, option, model, request.allowExplicitList === true);
      }
    }
  }

  const describe = (role: ProviderRole) => row.options.filter(option => wanted.get(sourceKey(option)) === role).map(option => names.get(sourceKey(option))!);
  const on = describe('on'), backup = describe('backup');
  if (routable) {
    const exact = builder.raw(groupId)?.modelRouting?.[model];
    const before = exact === undefined ? null : [...exact];
    // An empty list is never written: no account on means the rule goes.
    const kept = listed.filter((id, index) => isRef(id) || listed.indexOf(id) === index);
    const after = request.sources && kept.length ? kept : null;
    const text = after
      ? `In ${group.group.name}, send ${model} to ${list(on)} first${backup.length ? `, and to ${list(backup)} when ${on.length === 1 ? 'that one is' : 'those are all'} full or unavailable` : ''}`
      : `Remove the routing rule for ${model} in ${group.group.name}, so Sub2API picks among every account that serves it`;
    builder.routing(group, { [model]: { before, after } }, text);
  } else builder.ruleWarnings(group, model, false);
  builder.guard(group, [model]);

  for (const source of request.sources ?? []) builder.upstreamIds.add(source.upstreamId);
  return builder.finish({
    kind: 'model_routing', title: `${model} in ${group.group.name}`,
    detail: request.sources ? `On: ${list(on)}.${backup.length ? ` Backup: ${list(backup)}.` : ''}` : 'Sub2API decides again.',
    request, affected: [{ groupId, model }], groupIds: [groupId],
  });
}

/** Start buying some of one group's models from a provider group: key, account, group and routing in one go (5.3). */
function planSetup(context: PlanContext, request: Extract<ChangeRequest, { kind: 'setup' }>): BuiltPlan {
  const builder = new Builder(context);
  const group = builder.group(request.groupId);
  const groupId = group.group.id;
  const provider = builder.provider(request.upstreamId);
  const source = { upstreamId: request.upstreamId, group: request.group };
  const where = `${provider.upstreamName} · ${request.group}`;
  const rows = [...new Set(request.models)].map(model => builder.row(group, model));
  const options = rows.map(row => builder.option(row, source));
  const routable = supportsModelRouting(group.group.platform);
  if (!routable && request.start !== 'shared') throw new UpstreamsError(400, 'START_UNSUPPORTED', `First choice and backup need Sub2API’s Model Routing, which Sub2API 0.2.26 keeps in Claude groups only. In a ${group.group.platform} group a new provider shares the traffic.`);
  if (builder.simple(groupId)) builder.block(SIMPLE_MODE_MESSAGE);
  const models = rows.map(row => row.model);
  builder.upstreamIds.add(provider.upstreamId);
  for (const row of rows) builder.guardComposite(builder.route(groupId, row.model), group, row.model);
  rows.forEach((row, index) => { if (request.start !== 'backup') builder.priceWarnings(group, row, options[index]!); });

  const all = builder.members(groupId, source);
  const untrusted = all.find(account => !builder.trusted(account));
  if (untrusted) builder.block(builder.addHostFirst(untrusted));
  const members = all.filter(account => builder.trusted(account));
  /** Per model, the accounts of this provider group that serve it once the change is made. */
  const ours = new Map<string, IdOrRef[]>(models.map(model => [model, []]));
  if (!members.length) {
    const made = builder.newAccount(group, source, models);
    if (made) for (const model of models) ours.get(model)!.push(made);
  } else for (const account of members) {
    const missing = models.filter(model => !accountServes(account, model));
    for (const model of models.filter(name => !missing.includes(name))) ours.get(model)!.push(account.id);
    if (!missing.length) continue;
    if (!builder.onlyHere(account, groupId)) {
      builder.warn(`${account.name} leaves ${list(missing)} out of its model list and also serves ${builder.othersOf(account, groupId)}, so its list is left alone.`);
      continue;
    }
    // Put back without asking only what this dashboard took out; anything else needs the "Add" tick (R22).
    const putBack = missing.filter(model => builder.removedHere(account.id, model));
    const ask = missing.filter(model => !putBack.includes(model));
    for (const model of ask) builder.confirm('add_models', ADD_MODELS_TEXT, `Add ${model} to ${account.name}’s model list (it leaves it out today)`, account.id);
    const adding = [...putBack, ...(request.allowAddModels ? ask : [])];
    if (adding.length) builder.addModels(account, groupId, adding, ask.length && request.allowAddModels ? 'confirmed' : 'put_back');
    if (ask.length && !request.allowAddModels) builder.warn(`${account.name} leaves ${list(ask)} out of its model list, so it is left alone. Tick “Add” to put ${ask.length === 1 ? 'it' : 'them'} in.`);
    for (const model of adding) ours.get(model)!.push(account.id);
  }

  if (routable) {
    const raw = builder.raw(groupId);
    const keys: Record<string, RoutingKeyChange> = {};
    for (const row of rows) {
      const exact = raw?.modelRouting?.[row.model];
      const before = exact === undefined ? null : [...exact];
      const mine = ours.get(row.model) ?? [];
      // What serves the model today besides this provider group: the rule's accounts, or the accounts Sub2API tries first.
      const others = (builder.route(groupId, row.model)?.on ?? []).filter(id => !mine.includes(id));
      if (request.start === 'backup' && !others.length) builder.block(`Nothing else serves ${row.model} in ${group.group.name}, so ${where} cannot start as its backup. Start it as shared or as the first choice.`);
      const next: IdOrRef[] = request.start === 'main' ? mine
        : request.start === 'backup' ? others
        : before?.length ? [...before, ...mine] : [];
      const after = next.length ? next.filter((id, index) => isRef(id) || next.indexOf(id) === index) : null;
      // Shared with no rule today: the new account simply joins. An exact key with an empty list is deleted, never written.
      if (after === null && !(before && before.length === 0)) continue;
      keys[row.model] = { before, after };
    }
    if (Object.keys(keys).length) {
      const routed = Object.keys(keys);
      const what = routed.length === 1 ? routed[0]! : `${routed.length} models`;
      const it = routed.length === 1 ? 'it' : 'them';
      builder.routing(group, keys,
        request.start === 'main' ? `In ${group.group.name}, send ${what} to ${where} first while it has room; the providers serving ${it} today take the overflow and outages`
          : request.start === 'backup' ? `In ${group.group.name}, keep ${what} on the providers serving ${it} today, and use ${where} when they are all full or unavailable`
          : `In ${group.group.name}, add ${where} to the providers chosen for ${what}`);
    }
  }
  builder.guard(group, models);
  if (!builder.hasOps && members.length) builder.warn(`${list(members.map(account => account.name))} already buy${members.length === 1 ? 's' : ''} from ${where} in ${group.group.name}, and ${models.length === 1 ? 'this model is' : 'these models are'} already set this way.`);
  return builder.finish({
    kind: 'setup', title: `Set up ${where} in ${group.group.name}`,
    detail: `${list(models)}. Starts ${request.start === 'main' ? 'as the first choice' : request.start === 'backup' ? 'as a backup' : 'alongside the providers serving them today'}.`,
    request, affected: models.map(model => ({ groupId, model })), groupIds: [groupId],
  });
}

/**
 * Points accounts at another of their provider's listed API addresses,
 * keeping each account's path (5.1): one op per account, through Sub2API's
 * merge update of `credentials.base_url`. Allowed in simple mode.
 */
function planAccountsRoute(context: PlanContext, request: Extract<ChangeRequest, { kind: 'accounts_route' }>): BuiltPlan {
  const builder = new Builder(context);
  const target = hostOf(request.url);
  if (!target) throw new UpstreamsError(400, 'ROUTE_UNKNOWN', 'This is not an address.');
  const already: string[] = [];
  const moves: Array<{ account: OwnAccount; url: string }> = [];
  for (const accountId of unique(request.accountIds)) {
    const account = context.accounts.find(item => item.id === accountId);
    if (!account) throw new UpstreamsError(404, 'ACCOUNT_NOT_FOUND', 'This account no longer exists on your Sub2API.');
    const provider = context.providers.find(item => item.upstreamId === account.match.upstreamId);
    if (!provider) throw new UpstreamsError(400, 'ACCOUNT_UNMATCHED', `${account.name} is not matched to a provider in this dashboard.`);
    if (!builder.trusted(account)) { builder.block(builder.addHostFirst(account)); continue; }
    const route = (provider.addresses ?? [provider.address]).find(address => hostOf(address) === target);
    if (!route) throw new UpstreamsError(400, 'ROUTE_UNKNOWN', `${target} is not one of ${provider.upstreamName}’s addresses. Add it to the provider first.`);
    let path = '';
    try { path = account.baseUrl ? new URL(account.baseUrl).pathname.replace(/\/+$/, '') : ''; } catch { path = ''; }
    const url = `${originOf(route)}${path}`;
    builder.upstreamIds.add(provider.upstreamId);
    if (url === account.baseUrl) { already.push(account.name); continue; }
    moves.push({ account, url });
    builder.push(ADD, {
      op: { kind: 'own.updateAccount', accountId: account.id, accountName: account.name, groupIds: [...account.groupIds], field: 'base_url', before: account.baseUrl, after: url },
      step: builder.own(`Point ${account.name} at ${target}`, 'Only credentials.base_url changes, through Sub2API’s merge update with this one account, so its key, model list and other settings stay.'),
    });
  }
  if (already.length) builder.warn(`Already at ${target}: ${list(already)}.`);
  if (moves.length) builder.warn('Sub2API forgets the provider group it last read for these accounts’ keys until its next billing check (any change to an account’s credentials clears it). The dashboard keeps showing the last one it knew meanwhile.');
  return builder.finish({
    kind: 'accounts_route', title: `${moves.length === 1 ? moves[0]!.account.name : `${moves.length} accounts`} moved to ${target}`,
    detail: moves.length ? `${moves.map(move => `${move.account.name}: ${hostOf(move.account.baseUrl) ?? 'no address'} → ${target}`).join('. ')}.` : 'Nothing to move.',
    request, affected: [], groupIds: unique(moves.flatMap(move => move.account.groupIds)),
  });
}

/**
 * Deletes paused accounts you pick (asked for on 12 Dec 2026): each taken out
 * of every Model Routing rule naming it, deleted, then the key this
 * dashboard made for it deleted from its provider's panel. Only paused
 * accounts: they serve nothing, so no model is left without one.
 */
function planRemoveAccounts(context: PlanContext, request: Extract<ChangeRequest, { kind: 'remove_accounts' }>): BuiltPlan {
  const builder = new Builder(context);
  const chosen: OwnAccount[] = [];
  for (const accountId of unique(request.accountIds)) {
    const account = context.accounts.find(item => item.id === accountId);
    if (!account) throw new UpstreamsError(404, 'ACCOUNT_NOT_FOUND', 'This account no longer exists on your Sub2API.');
    if (account.schedulable !== false) { builder.block(`${account.name} is not paused, so it may still serve customers. Switch its models off first, or pause it in Sub2API.`); continue; }
    chosen.push(account);
    builder.retire(account);
  }
  return builder.finish({
    kind: 'remove_accounts', title: chosen.length === 1 ? `Delete ${chosen[0]!.name}` : `Delete ${chosen.length} paused accounts`,
    detail: chosen.length ? `${list(chosen.map(account => account.name))}.` : 'Nothing to delete.',
    request, affected: [], groupIds: unique(chosen.flatMap(account => account.groupIds)),
  });
}

export function buildPlan(context: PlanContext, request: ChangeRequest): BuiltPlan {
  switch (request.kind) {
    case 'setup': return planSetup(context, request);
    case 'model_routing': return planModelRouting(context, request);
    case 'accounts_route': return planAccountsRoute(context, request);
    case 'remove_accounts': return planRemoveAccounts(context, request);
  }
}

export const platformName = (platform: Platform) => platformLabels[platform];

/** An op of one kind, for narrowing in callers. */
export const isOp = <K extends Op['kind']>(op: Op, kind: K): op is OpOf<K> => op.kind === kind;

// ---------------------------------------------------------------- Undo and clean-up (design 5.1-5.3, 7.8)

const reversible: StepState[] = ['done', 'unknown', 'interrupted'];

/**
 * The ops that take a change back, newest first (which is additive first),
 * from its stored steps with their real ids:
 * - only steps `done`, `unknown` or `interrupted` are reversed, so a clean-up
 *   of a stopped change reverses only what was made;
 * - a model list or an address: `before` and `after` swapped; a pause or a
 *   resume of an existing account: swapped;
 * - routing: each key's `after` written back to its `before` (an empty list
 *   is never written back: the key is deleted). The executor applies 7.8's
 *   rule for `model_routing_enabled` on the fresh read;
 * - an account this change made: paused where it was switched on (before the
 *   routing that names it is reversed), else just before its delete; deleted
 *   after that routing; its expiry and its own guards are not reversed;
 * - a key this change made: deleted after its account;
 * - an account this change deleted (and its key) stays deleted: its pause is
 *   not reversed, and the rules put back leave it out.
 * `skipped` lists steps that cannot be reversed here, with why. The executor
 * checks each op against a fresh read (refused when the value moved).
 * Names are the real ones: an account or key this change made goes by the
 * name its create read back, else its planned name with `changeId` put in.
 */
export function inverseOps(steps: StepRecord[], changeId?: string): { ops: Op[]; skipped: Array<{ position: number; reason: string }> } {
  const ops: Op[] = [];
  const skipped: Array<{ position: number; reason: string }> = [];
  const known = steps.map(step => ({ position: step.position, result: step.result?.id ? step.result : step.foundId ? { id: step.foundId } : undefined }));
  const resolve = (id: IdOrRef) => resolveRef(id, known);
  const named = (name: string) => changeId ? resolveSymbols(name, { changeId }) : name;
  /** Accounts this change made, by id, with their real names. */
  const created = new Map(steps.filter(step => step.op.kind === 'own.createAccount' && reversible.includes(step.state))
    .flatMap(step => { const id = resolve(refTo(step.position)); return id ? [[id, step.result?.name ?? named((step.op as OpOf<'own.createAccount'>).name)] as const] : []; }));
  /** Accounts this change deleted (or may have: its outcome not known): rules put back leave them out, since Sub2API keeps a deleted account's id. */
  const deleted = new Set(steps.filter(step => step.op.kind === 'own.deleteAccount' && reversible.includes(step.state))
    .flatMap(step => { const id = resolve((step.op as OpOf<'own.deleteAccount'>).accountId); return id ? [id] : []; }));
  const paused = new Set<string>();
  const pause = (id: string, name: string, groupIds: string[]) => {
    if (paused.has(id)) return;
    paused.add(id);
    ops.push({ kind: 'own.setSchedulable', accountId: id, accountName: created.get(id) ?? named(name), before: true, after: false, groupIds });
  };
  for (const step of [...steps].sort((left, right) => right.position - left.position)) {
    if (!reversible.includes(step.state)) continue;
    const op = step.op;
    switch (op.kind) {
      case 'own.setSchedulable': {
        const id = resolve(op.accountId);
        if (!id) { skipped.push({ position: step.position, reason: 'The account it paused or switched on is not known.' }); break; }
        if (deleted.has(id)) break;
        if (created.has(id)) { if (op.after) pause(id, op.accountName, op.groupIds); break; }
        ops.push({ kind: 'own.setSchedulable', accountId: id, accountName: op.accountName, before: op.after, after: op.before, groupIds: op.groupIds, ...(op.before ? {} : { subtractive: true }) });
        break;
      }
      case 'own.updateAccount': {
        const id = resolve(op.accountId);
        if (!id) { skipped.push({ position: step.position, reason: 'The account it changed is not known.' }); break; }
        if (created.has(id) || deleted.has(id) || op.field === 'expires_at') break;
        if (op.field === 'base_url') {
          if (op.before === null) { skipped.push({ position: step.position, reason: `${op.accountName} had no address before.` }); break; }
          ops.push({ kind: 'own.updateAccount', accountId: id, accountName: op.accountName, groupIds: op.groupIds, field: 'base_url', before: op.after, after: op.before });
          break;
        }
        // An explicit list goes back to the empty one (every model): restoreAll lets that one write through (own-writer.ts).
        ops.push({
          kind: 'own.updateAccount', accountId: id, accountName: op.accountName, groupIds: op.groupIds, field: 'model_mapping', before: op.after, after: op.before, models: op.models, change: op.change === 'add' ? 'remove' : 'add',
          ...(op.change === 'add' ? { subtractive: true } : {}), ...(op.explicit && !Object.keys(op.before).length ? { restoreAll: true } : {}),
        });
        break;
      }
      case 'own.setGroupRouting': {
        const keys: Record<string, RoutingKeyChange> = {};
        for (const [key, change] of Object.entries(op.keys)) {
          const after = change.after === null ? null : change.after.map(id => resolve(id));
          if (after?.some(id => !id)) { skipped.push({ position: step.position, reason: `The rule for ${key} names an account that is not known.` }); continue; }
          const back = change.before?.filter(id => !deleted.has(id)) ?? null;
          const restored = back?.length ? [...back] : null;
          // Nothing to put back once the deleted account is left out.
          if (deleted.size && sameIds(after as string[] | null, restored)) continue;
          keys[key] = { before: after as string[] | null, after: restored };
        }
        if (Object.keys(keys).length) ops.push({ kind: 'own.setGroupRouting', groupId: op.groupId, groupName: op.groupName, keys, enabled: { before: op.enabled.after, after: op.enabled.before }, updatedAt: null });
        break;
      }
      case 'own.createAccount': {
        const id = resolve(refTo(step.position));
        if (!id) { skipped.push({ position: step.position, reason: 'The account was not made, or its id is not known: Check again first.' }); break; }
        const name = step.result?.name ?? null;
        pause(id, name ?? op.name, [op.groupId]);
        ops.push({ kind: 'own.deleteAccount', accountId: id, accountName: name ?? named(op.name), identity: { platform: op.platform, host: hostOf(op.baseUrl), groupIds: [op.groupId], name } });
        break;
      }
      case 'provider.createKey': {
        const id = resolve(refTo(step.position));
        if (!id) { skipped.push({ position: step.position, reason: 'The key was not made, or its id is not known: Check again first.' }); break; }
        ops.push({ kind: 'provider.deleteKey', upstreamId: op.upstreamId, upstreamName: op.upstreamName, platform: op.platform, keyId: id, name: step.result?.name ?? named(op.name) });
        break;
      }
      case 'own.deleteAccount':
        skipped.push({ position: step.position, reason: `${named(op.accountName)} was deleted, and a delete cannot be undone.` });
        break;
      case 'provider.deleteKey':
        skipped.push({ position: step.position, reason: `The key ${named(op.name)} on ${op.upstreamName} was deleted, and a delete cannot be undone.` });
        break;
      default: break;
    }
  }
  return { ops, skipped };
}

/** The (group, key) pairs whose Model Routing lists `accountId` although this change did not write them (C13): undo refuses while any is left. */
export function foreignRoutingRefs(groups: OwnGroupRaw[], accountId: string, written: Array<{ groupId: string; key: string }>): Array<{ groupId: string; groupName: string; key: string }> {
  const ours = new Set(written.map(item => `${item.groupId}\u0000${item.key}`));
  return groups.flatMap(group => Object.entries(group.modelRouting ?? {})
    .filter(([key, ids]) => ids.includes(accountId) && !ours.has(`${group.id}\u0000${key}`))
    .map(([key]) => ({ groupId: group.id, groupName: group.name, key })));
}

/** An account as this dashboard made it, to compare with Sub2API now (5.3 undo step 1). */
export type AsCreated = { modelMapping: Record<string, string>; priority: number; concurrency: number; loadFactor: number | null; schedulable?: boolean };

/** What was changed in Sub2API since the account was made: an undo then asks for the tuned_account tick. */
export function tunedSince(asCreated: AsCreated, now: OwnAccountRaw): Difference[] {
  const differences: Difference[] = [];
  const text = (value: unknown) => value === null || value === undefined ? 'not set' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const mapping = (value: Record<string, string>) => JSON.stringify(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  if (mapping(asCreated.modelMapping) !== mapping(now.modelMapping ?? {})) differences.push({ object: now.name, field: 'model_mapping', expected: Object.keys(asCreated.modelMapping).join(', ') || 'every model', now: Object.keys(now.modelMapping ?? {}).join(', ') || 'every model' });
  if (asCreated.priority !== (now.priority ?? null)) differences.push({ object: now.name, field: 'priority', expected: text(asCreated.priority), now: text(now.priority) });
  if (asCreated.concurrency !== (now.concurrency ?? null)) differences.push({ object: now.name, field: 'concurrency', expected: text(asCreated.concurrency), now: text(now.concurrency) });
  if ((asCreated.loadFactor ?? null) !== (now.loadFactor ?? null)) differences.push({ object: now.name, field: 'load_factor', expected: text(asCreated.loadFactor), now: text(now.loadFactor) });
  if (asCreated.schedulable !== undefined && asCreated.schedulable !== (now.schedulable !== false)) differences.push({ object: now.name, field: 'schedulable', expected: text(asCreated.schedulable), now: text(now.schedulable !== false) });
  return differences;
}

/**
 * The models this dashboard took out of accounts' model lists and has not
 * put back (PlanContext.removed), from changes oldest first: a done
 * model_mapping step that removed it, with no later done step adding it.
 * Undone and failed changes do not count.
 */
export function modelsRemovedHere(changes: Array<{ state: string; steps: StepRecord[] }>): Array<{ accountId: string; model: string }> {
  const removed = new Map<string, { accountId: string; model: string }>();
  for (const change of changes) {
    if (change.state === 'undone' || change.state === 'failed') continue;
    for (const step of [...change.steps].sort((left, right) => left.position - right.position)) {
      const op = step.op;
      if (step.state !== 'done' || op.kind !== 'own.updateAccount' || op.field !== 'model_mapping' || isRef(op.accountId)) continue;
      for (const model of op.models) {
        const key = `${op.accountId}\u0000${model}`;
        if (op.change === 'remove') removed.set(key, { accountId: op.accountId, model }); else removed.delete(key);
      }
    }
  }
  return [...removed.values()];
}

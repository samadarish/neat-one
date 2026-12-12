import type { GroupModelPrice, Platform, TestFormat, UpstreamGroup, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { guessVendor, SUB2API_MIXED_TYPE, type NormalizedSync } from '@kineticrouter/upstream-client';
import type { TestApi } from './probe-live.js';
import type { TestFormatChoice } from './store.js';

/**
 * Which API a price or speed test request goes to (design 4.5), or why a
 * model is not tested this way.
 *
 * - **New API and One API:** chat completions, whatever the model.
 * - **Sub2API:** by the provider group's own type as the panel reports it
 *   (`UpstreamGroup.apiType`, its `platform` in `groups/available`). Sub2API
 *   picks the gateway by the type of the key's group, never by the model's
 *   name (server/routes/gateway.go:216-248, 540-557, 620-634, the same back
 *   to v0.1.136; read in the v0.2.26 and v0.2.28 source, 9 Dec 2026):
 *   - anthropic, gemini, antigravity: `/v1/messages`. Gemini and Antigravity
 *     groups turn it into Gemini's format and answer in Anthropic's, usage
 *     included (handler/gateway_handler.go:351, 525, 1088-1089). Chat
 *     completions in an Anthropic group would raise a small `max_tokens` to
 *     128 and add prompt caching (service/gateway_forward_as_chat_completions.go,
 *     service/chat_completions_cache_control.go).
 *   - openai and the types Sub2API serves through its OpenAI gateway (grok,
 *     kimi, zhipu, deepseek, minimax, opencode_go, command_code, cline,
 *     ollama_cloud; domain/platforms.go:37-53): `/v1/chat/completions`. An
 *     OpenAI group refuses `/v1/messages` unless it allows it
 *     (handler/openai_gateway_handler.go:322-359).
 *   - typesafe: answers only its own `/v1/systemone`
 *     (handler/gateway_systemone.go:19-36), so it is refused here.
 *   - composite (a mixed group): by the types the price list (`model-plaza`)
 *     gives the model there. It can list one model under several types (one
 *     per channel price), and Sub2API sends it where the group's own routes
 *     say, which a customer cannot read. So one type, or several that lead to
 *     the same API, decide as above; types that lead to different APIs
 *     (TypeSafe or an unknown one among them) give `/v1/chat/completions`,
 *     which every type but TypeSafe takes (Anthropic, Gemini and Antigravity
 *     convert it). A model listed only as TypeSafe is refused; one listed
 *     only under types this list does not know goes by the format of that
 *     type (TestFormat, below), else by its name.
 *   - A type this list does not know (a newer Sub2API, or a panel's own type
 *     such as "raccoon") or no type (an older panel, or a last sync from
 *     before the type was read): the format (TestFormat, the owner's ask of
 *     10 Dec 2026) is picked, in this order, by
 *     1. your choice in Test prices, for every group of that type on the
 *        provider (for the one group when it has no type);
 *     2. the panel's own logs: the newest billed request in that group, else
 *        in another group of the same type, that came in through
 *        `/v1/messages` or `/v1/chat/completions` (`inbound_endpoint`; a
 *        billed request was answered, so the group takes that format; test
 *        requests count too);
 *     3. the model's name: Claude models `/v1/messages`, OpenAI models chat
 *        completions;
 *     4. else it is not tested, and the dialog asks which format to use.
 *     Without what picks it (`format` left out: callers other than the
 *     service), the model's name decides alone, as before.
 *
 *   Refused whatever the type: a group that takes only Claude Code (a test
 *   would be refused, or served and charged in its fallback group at that
 *   group's price: service/gateway_scheduling.go:966-996), and a model the
 *   panel bills per image, video or call. That last one is known from the
 *   price list, from the panel's own usage rows (their `billing_mode`, or
 *   billed rows that count no tokens), or from a name that marks an image or
 *   video model, for when neither says (the price list switched off, or a
 *   model it lists with no price).
 *
 * Every format keeps today's request: streamed, `max_tokens` set, the test
 * tag and the self-limiting prompt (probe-live.ts testBody), so no new
 * format is needed.
 */

/** The API, or null with why in plain words; `format`: for a group of a type the dashboard does not know, or of none, how its format was picked. */
export type TestApiChoice = { api: TestApi | null; why?: string; format?: TestFormat };

/** The format an API path takes: `/v1/messages` Claude's, `/v1/chat/completions` OpenAI's. Any other (Responses, Gemini's own, …) says nothing a test can use. */
export function apiOfEndpoint(path: string | undefined): TestApi | undefined {
  const clean = (path ?? '').split(/[?#]/)[0]!.replace(/\/+$/, '').toLowerCase();
  if (clean.endsWith('/v1/messages')) return 'messages';
  if (clean.endsWith('/v1/chat/completions')) return 'chat_completions';
  return undefined;
}

/**
 * What picks the format of a group whose type the dashboard does not know
 * (see the top of this file): what a choice covers (every group of its
 * type, or the group alone when the panel gives it none), your choice for
 * that, and the newest billed request whose format the logs show, in the
 * group itself, else in another group of the same type. In a mixed group,
 * a model the price list gives a type the dashboard does not know goes by
 * that type (aicoder's "Premium domestic model": its models are "cn_pool"),
 * and its own requests there show its format.
 */
export type FormatHint = { scope: { type: string } | { group: string }; chosen?: TestApi; seen?: { api: TestApi; group: string; at: string } };

/**
 * Each group's FormatHint, from the groups as the last sync read them, the
 * provider's logs and your choices; for a model of a mixed group, by the
 * types its price list gives it there (`types`), none when it lists no type
 * the dashboard does not know.
 */
export function formatHintsOf(input: {
  groups: ReadonlyArray<Pick<UpstreamGroup, 'name' | 'apiType'>>; logs: readonly UsageLog[] | undefined; choices: readonly TestFormatChoice[] | undefined;
}): (group: string, model?: { name: string; types?: readonly string[] | undefined }) => FormatHint | undefined {
  const typeOf = new Map(input.groups.map(group => [group.name, group.apiType]));
  const newest = new Map<string, { api: TestApi; at: string }>();
  const newestOfModel = new Map<string, { api: TestApi; at: string }>();
  const keep = (into: Map<string, { api: TestApi; at: string }>, key: string, api: TestApi, at: string) => {
    const found = into.get(key);
    if (!found || at > found.at) into.set(key, { api, at });
  };
  for (const log of input.logs ?? []) {
    if (!(log.chargedQuotaUsd > 0)) continue;
    const api = apiOfEndpoint(log.endpoint);
    if (!api) continue;
    keep(newest, log.group, api, log.at);
    keep(newestOfModel, `${log.group}\u0000${log.model}`, api, log.at);
  }
  return (group, model) => {
    let type = typeOf.get(group);
    let own = newest.get(group);
    if (type === SUB2API_MIXED_TYPE) {
      // A mixed group mixes types: only the model's own type, and its own requests there, say anything.
      const unknown = model?.types?.find(item => item !== SUB2API_MIXED_TYPE && !SUB2API_TYPES.has(item));
      if (!unknown || !model) return undefined;
      type = unknown;
      own = newestOfModel.get(`${group}\u0000${model.name}`);
    }
    const chosen = input.choices?.find(choice => type ? choice.type === type : choice.group === group)?.api;
    let seen = own ? { ...own, group } : undefined;
    if (!seen && type) {
      for (const [name, found] of newest) if (typeOf.get(name) === type && (!seen || found.at > seen.at)) seen = { ...found, group: name };
    }
    return { scope: type ? { type } : { group }, ...(chosen ? { chosen } : {}), ...(seen ? { seen } : {}) };
  };
}

/** A group of a type the dashboard does not know, or of none: your choice, else the logs, else the model's name, else asked with `ask` (see the top of this file). */
function pickFormat(hint: FormatHint, named: TestApi | null, ask: string): TestApiChoice {
  const { scope } = hint;
  if (hint.chosen) return { api: hint.chosen, format: { ...scope, api: hint.chosen, picked: 'yours' } };
  if (hint.seen) return { api: hint.seen.api, format: { ...scope, api: hint.seen.api, picked: 'logs', seenIn: hint.seen.group } };
  if (named) return { api: named, format: { ...scope, api: named, picked: 'name' } };
  return { api: null, why: ask, format: { ...scope, api: null, picked: null } };
}
const CHOOSE = 'Choose its format in Test prices to test it.';

/**
 * What the last sync says of one model in one Sub2API group besides its
 * price (testFactsOf). `apiTypes`: in a mixed group, every type the price
 * list gives it. `billingMode`: how the panel bills it when not per token,
 * from its price list or its own usage rows. `tokenless`: the panel billed
 * it and counted no tokens on any of those rows.
 */
export type TestFacts = { apiTypes?: readonly string[]; billingMode?: string; tokenless?: true };

/** Sub2API's group types, each with its name in plain words and the API a test request goes to (null: not tested this way, and why). */
type TypeEntry = { label: string; api: TestApi | null; why?: string };
const SUB2API_TYPES: ReadonlyMap<string, TypeEntry> = new Map(Object.entries<TypeEntry>({
  anthropic: { label: 'Anthropic', api: 'messages' },
  gemini: { label: 'Gemini', api: 'messages' },
  antigravity: { label: 'Antigravity', api: 'messages' },
  openai: { label: 'OpenAI', api: 'chat_completions' },
  grok: { label: 'Grok', api: 'chat_completions' },
  kimi: { label: 'Kimi', api: 'chat_completions' },
  zhipu: { label: 'Zhipu GLM', api: 'chat_completions' },
  deepseek: { label: 'DeepSeek', api: 'chat_completions' },
  minimax: { label: 'MiniMax', api: 'chat_completions' },
  opencode_go: { label: 'OpenCode', api: 'chat_completions' },
  command_code: { label: 'Command Code', api: 'chat_completions' },
  cline: { label: 'Cline', api: 'chat_completions' },
  ollama_cloud: { label: 'Ollama Cloud', api: 'chat_completions' },
  typesafe: { label: 'TypeSafe / Jev', api: null, why: 'TypeSafe / Jev groups answer only their own format, so they can’t be tested this way.' },
}));

/** A Sub2API group or model type in plain words: its name for a known type, else the panel's own word. */
export function sub2apiTypeLabel(type: string): string {
  if (type === SUB2API_MIXED_TYPE) return 'mixed';
  return SUB2API_TYPES.get(type)?.label ?? type.replace(/[^\w.-]/g, '').slice(0, 40);
}

/** How the panel bills a model that is not billed per token, in plain words. */
function billedPer(mode: string): string {
  if (mode === 'image') return 'per image';
  if (mode === 'video') return 'per video';
  if (mode === 'per_request') return 'per call';
  return `by “${sub2apiTypeLabel(mode)}”`;
}

/** The API a model's name points to: Claude models `/v1/messages`, OpenAI models chat completions, else null. */
function byModelName(model: string): TestApi | null {
  const vendor = guessVendor(model);
  return vendor === 'anthropic' ? 'messages' : vendor === 'openai' ? 'chat_completions' : null;
}

/**
 * A word that marks an image or video model in its name: grok-imagine-video,
 * doubao-seedance-…, seedream-…, kling-…, veo3, sora-2, imagen-4,
 * gpt-image-1, gemini-…-image, dall-e-3, flux-…, MiniMax-Hailuo-…, vidu-…,
 * cogvideox-…, wan2.2-t2v-…, nano-banana and the like. Matched against each
 * word of the name, so a chat model whose name only contains one (say,
 * "vision") is not caught.
 */
const MEDIA_WORD = /^(?:images?|imagine|imagen\d*|videos?|seedance|seedream|kling|veo\d*|sora\d*|dall|midjourney|mj|flux|hailuo|vidu|cogvideox?|cogview\d*|t2v|i2v|t2i|i2i|wanx\d*|jimeng|kolors|recraft|ideogram|banana|diffusion|sdxl)$/;

/** The model's name marks it as an image or video model (MEDIA_WORD). */
export function looksLikeMediaModel(model: string): boolean {
  return model.toLowerCase().replace(/^.*\//, '').split(/[^a-z0-9]+/).some(word => MEDIA_WORD.test(word));
}

const refused = (why: string): TestApiChoice => ({ api: null, why });

/**
 * What the last sync says of each model in each group, besides its price
 * (TestFacts): the types and billing mode its price list gives (a model can
 * be listed more than once in a mixed group), the billing mode its usage rows
 * show, and whether every billed row counted no tokens. Keyed by group and
 * model as the prices are (the logs as labelled for their group).
 */
export function testFactsOf(sync: Pick<NormalizedSync, 'listed' | 'unpricedModels' | 'logs'> | undefined): (group: string, model: string) => TestFacts | undefined {
  type Gathered = { apiTypes: string[]; billingMode?: string; billed: number; tokened: number };
  const facts = new Map<string, Gathered>();
  const keyOf = (group: string, model: string) => `${group}\u0000${model}`;
  const entry = (group: string, model: string) => {
    const key = keyOf(group, model);
    let found = facts.get(key);
    if (!found) facts.set(key, found = { apiTypes: [], billed: 0, tokened: 0 });
    return found;
  };
  for (const item of [...sync?.listed ?? [], ...sync?.unpricedModels ?? []]) {
    if (!item.apiType && !item.billingMode) continue;
    const found = entry(item.group, item.model);
    if (item.apiType && !found.apiTypes.includes(item.apiType)) found.apiTypes.push(item.apiType);
    if (item.billingMode) found.billingMode ??= item.billingMode;
  }
  for (const log of sync?.logs ?? []) {
    if (!log.billingMode && !(log.chargedQuotaUsd > 0)) continue;
    const found = entry(log.group, log.model);
    if (log.billingMode) found.billingMode ??= log.billingMode;
    if (log.chargedQuotaUsd > 0) {
      found.billed += 1;
      if (log.inputTokens + log.outputTokens + log.cacheReadTokens + log.cacheWriteTokens > 0) found.tokened += 1;
    }
  }
  return (group, model) => {
    const found = facts.get(keyOf(group, model));
    if (!found) return undefined;
    const result: TestFacts = {
      ...(found.apiTypes.length ? { apiTypes: found.apiTypes } : {}),
      ...(found.billingMode ? { billingMode: found.billingMode } : {}),
      ...(found.billed > 0 && found.tokened === 0 ? { tokenless: true as const } : {}),
    };
    return Object.keys(result).length ? result : undefined;
  };
}

/** A model in a mixed group, by the types its price list gives it there (see the top of this file). */
function mixedApi(model: string, types: readonly string[], format?: FormatHint): TestApiChoice {
  const known = types.map(type => SUB2API_TYPES.get(type));
  // undefined: a type this list does not know; null: TypeSafe.
  const apis = new Set(known.map(entry => entry?.api));
  const usable = [...apis].filter((api): api is TestApi => Boolean(api));
  if (!usable.length) {
    if (types.length && known.every(entry => entry && !entry.api)) {
      return refused(`In this mixed group the panel lists ${model} only as a TypeSafe / Jev model, which answers only its own format, so it can’t be tested this way.`);
    }
    const named = byModelName(model);
    // A type the dashboard does not know: the format of that type (TestFormat).
    if (format && 'type' in format.scope) return pickFormat(format, named, `The panel says ${model} is a “${sub2apiTypeLabel(format.scope.type)}” model, a type the dashboard doesn’t know. ${CHOOSE}`);
    if (named) return { api: named };
    if (!types.length) return refused(`This is a mixed group, and the panel’s price list doesn’t say which type ${model} is, so it can’t be tested yet.`);
    const labels = types.map(type => `“${sub2apiTypeLabel(type)}”`).join(' and ');
    return refused(`The panel says ${model} is a ${labels} model, a type the dashboard can’t test yet.`);
  }
  if (apis.size === 1) return { api: usable[0]! };
  // Types that lead to different APIs, and the group's own routes pick one: the API every type but TypeSafe takes.
  return { api: 'chat_completions' };
}

/**
 * The API a test request for `model` goes to on a panel of type `platform`,
 * or why it is not tested this way. `group`: the provider group as the last
 * sync read it (left out when the sync does not list it); `facts`: what the
 * last sync says of the model there besides its price (testFactsOf);
 * `format`: what picks the format when the group's type is not known
 * (formatHintsOf).
 */
export function testApiOf(input: {
  platform: Platform; model: string; billing: GroupModelPrice['billing'];
  group?: Pick<UpstreamGroup, 'apiType' | 'claudeCodeOnly'> | undefined; facts?: TestFacts | undefined; format?: FormatHint | undefined;
}): TestApiChoice {
  const { platform, model, billing, group, facts, format } = input;
  if (billing === 'per_request') return refused('Per-call models (images and the like) are not tested this way yet.');
  if (platform !== 'sub2api') return { api: 'chat_completions' };
  if (facts?.billingMode) return refused(`The panel bills this model ${billedPer(facts.billingMode)}, not per token, so it is not tested this way.`);
  if (facts?.tokenless) return refused('The panel’s logs bill this model without counting any tokens (per image, video or call), so it is not tested this way.');
  if (looksLikeMediaModel(model)) return refused('Its name says it is an image or video model, which panels bill per image or video, not per token, so it is not tested this way.');
  if (group?.claudeCodeOnly) return refused('This group takes only Claude Code, so a test request would be refused, or charged in another group at its price.');
  if (group?.apiType === SUB2API_MIXED_TYPE) return mixedApi(model, facts?.apiTypes ?? [], format);
  const type = group?.apiType;
  const known = type ? SUB2API_TYPES.get(type) : undefined;
  if (known) return known.api ? { api: known.api } : refused(known.why ?? `${known.label} groups can’t be tested this way.`);
  const named = byModelName(model);
  if (format) {
    return pickFormat(format, named, type
      ? `The panel says this group’s type is “${sub2apiTypeLabel(type)}”, which the dashboard doesn’t know. ${CHOOSE}`
      : `The panel hasn’t said what type this group is (a sync reads it when the panel gives it). ${CHOOSE}`);
  }
  if (named) return { api: named };
  if (type) return refused(`The panel says this group’s type is “${sub2apiTypeLabel(type)}”, which the dashboard can’t test yet.`);
  return refused('The panel hasn’t said what type this group is, so only Claude and OpenAI models are tested in it. A sync reads the type when the panel gives it.');
}

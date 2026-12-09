// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompareReport, CompareSource, GroupModelPrice, PriceChange, ProbeResult, UnmatchedModel } from '@kineticrouter/portal-contract/upstreams';
import { compareView } from '@kineticrouter/upstream-client';
import { SourceBadge, compareSourceWords } from './components/ProviderUi';
import { ProbeResults, chargeSentence } from './components/ProbeModal';
import { changeItems, chargedItems } from './lib/attention';
import { dateTime } from './lib/format';

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const listedPrice = (diffPct: number | null): Pick<GroupModelPrice, 'source' | 'derivation' | 'logCheck' | 'charged'> => ({
  source: 'pricing_api',
  logCheck: { samples: 9, diffPct: diffPct ?? 0.4 },
  ...(diffPct === null ? {} : { charged: { prices: { input: 3 * (1 + diffPct / 100), output: 15 * (1 + diffPct / 100) }, diffPct, method: 'log_ratios' as const, scaled: [], samples: 9, maxErrorPct: 0, logIds: [] } }),
});

async function badge(price: ReturnType<typeof listedPrice> & Pick<GroupModelPrice, 'window'>, onOpen?: () => void) {
  await act(async () => root.render(<SourceBadge price={price} onOpen={onOpen} />));
  return host.querySelector<HTMLElement>('.pd-source')!;
}

describe('a listed price its logs disagree with', () => {
  it('says what the logs charge on the badge: an over-charge in danger, an under-charge quieter', async () => {
    const opened = vi.fn();
    const over = await badge(listedPrice(12), opened);
    expect(over.textContent).toBe(' Charged +12.0% vs list');
    expect(over.className).toContain('pd-source-danger');
    expect(over.title).toBe("The panel's logs charge 12.0% more than its price list, across 9 requests. Costs and margins use what the logs charge.");
    // It opens the price detail: the listed price, what the logs charge, and the requests.
    await act(async () => host.querySelector<HTMLButtonElement>('.pd-source-button')!.click());
    expect(opened).toHaveBeenCalledTimes(1);

    const under = await badge(listedPrice(-5));
    expect(under.textContent).toBe(' Charged −5.0% vs list');
    expect(under.className).toContain('pd-source-warning');
    expect(under.className).not.toContain('danger');
    expect(under.title).toBe("The panel's logs charge 5.0% less than its price list, across 9 requests. Costs and margins use what the logs charge.");

    const agreed = await badge(listedPrice(null), opened);
    expect(agreed.textContent).toBe(' Listed · confirmed by 9 requests');
    expect(agreed.className).toContain('pd-source-neutral');
    expect(host.querySelector('.pd-source-button')).toBeNull();
  });

  it('lists an over-charge as to fix now and an under-charge as to check, each saying costs use what it really charges', () => {
    const source = (group: string, logCheckPct?: number): CompareSource => ({
      upstreamId: 'cobalt', upstreamName: 'Cobalt Hub', platform: 'newapi', group, multiplier: 1, model: 'claude-opus-5-5', source: 'pricing_api', billing: 'token',
      real: { input: 3.6, output: 18 }, realBlended: 7.2, marginPct: 10, ...(logCheckPct === undefined ? {} : { logCheckPct }),
    });
    // As the page's reply carries it (CompareView.charged), whichever provider groups it shows.
    const report = compareView({ rows: [{ catalogModelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', vendor: 'anthropic', lifecycle: 'active', sell: null, sellBlended: null, cheapest: 0, sources: [source('enterprise', 6), source('default', -5), source('vip')] }], unmatched: [] } as unknown as CompareReport);
    const [over, under, ...rest] = chargedItems(report);
    expect(rest).toEqual([]);
    expect(over).toMatchObject({ tone: 'danger', kind: 'prices', title: 'Cobalt Hub · enterprise: claude-opus-5-5 is charged 6.0% more than its listed price', to: '/admin/providers/cobalt?tab=logs' });
    expect(over!.detail).toContain('Costs and margins now use what it really charges.');
    expect(under).toMatchObject({ tone: 'warning', title: 'Cobalt Hub · default: claude-opus-5-5 is charged 5.0% less than its listed price' });
    expect(under!.detail).toContain('Costs and margins now use what it really charges');
    expect(`${under!.title} ${under!.detail}`).not.toMatch(/\bover\b/i);
  });

  it('calls a price that changed to its listed price inside the 4 hours no disagreement, and says costs use the average', async () => {
    const changed = listedPrice(-24.6);
    const window = { from: new Date(Date.now() - 4 * 3_600_000).toISOString(), to: new Date(Date.now() - 300_000).toISOString(), requests: 24, stale: false, method: 'average' as const };
    const listedSince = new Date(Date.now() - 3_600_000).toISOString();
    const element = await badge({ ...changed, charged: { ...changed.charged!, listedSince }, window });
    expect(element.textContent).toBe(' From your logs · last 4h');
    expect(element.className).toContain('pd-source-info');
    expect(element.title).toMatch(/^The price changed on .+, and the requests since then pay the listed price\. Costs use the average of what the last 4 hours paid/);
  });

  it('says a price listed as free but charged for is danger, and names its unknown parts', async () => {
    const free = { source: 'pricing_api' as const, charged: { prices: {}, diffPct: null, method: 'scaled' as const, scaled: [], unknown: ['input' as const, 'output' as const], samples: 3, maxErrorPct: 0, logIds: [] } };
    const element = await badge(free);
    expect(element.textContent).toBe(' Charged, listed free');
    expect(element.className).toContain('pd-source-danger');
    expect(element.title).toBe("The panel's logs charge for it although its price list shows it as free, across 3 requests. Costs and margins use what the logs charge. The logs cannot show the input and output price yet, so they are unknown.");
  });
});

describe('Needs attention for charged prices and silent changes', () => {
  const source = (group: string, logCheckPct?: number | null): CompareSource => ({
    upstreamId: 'cobalt', upstreamName: 'Cobalt Hub', platform: 'newapi', group, multiplier: 1, model: 'claude-opus-5-5', source: 'pricing_api', billing: 'token',
    real: { input: 3.6, output: 18 }, realBlended: 7.2, marginPct: 10, ...(logCheckPct === undefined ? {} : { logCheckPct }),
  });
  const unmatched = (logCheckPct?: number | null): UnmatchedModel => ({ upstreamId: 'cobalt', upstreamName: 'Cobalt Hub', group: 'default', model: 'house-model-9', vendor: 'unknown', ...(logCheckPct === undefined ? {} : { logCheckPct }) });
  const report = (sources: CompareSource[], others: UnmatchedModel[] = []) => compareView({ rows: [{ catalogModelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', vendor: 'anthropic', lifecycle: 'active', sell: null, sellBlended: null, cheapest: 0, sources }], unmatched: others } as unknown as CompareReport);
  const change = (group: string, model: string | null, changePct: number, silent = true): PriceChange => ({
    id: `${group}-${model}-${changePct}`, upstreamId: 'cobalt', upstreamName: 'Cobalt Hub', at: new Date().toISOString(), group, model,
    change: model ? { kind: 'price', from: { input: 4 }, to: { input: 4 * (1 + changePct / 100) }, unit: 'USD' } : { kind: 'multiplier', from: 1, to: 1 + changePct / 100 },
    changePct, evidence: ['logs'], silent, affects: [],
  });

  it('lists a charged model outside the catalog, and a price listed as free but charged for', () => {
    const items = chargedItems(report([source('vip', null)], [unmatched(20), unmatched()]));
    expect(items.map(item => [item.tone, item.title])).toEqual([
      ['danger', 'Cobalt Hub · vip: claude-opus-5-5 is charged for, but its price list shows it as free'],
      ['danger', 'Cobalt Hub · default: house-model-9 is charged 20.0% more than its listed price'],
    ]);
    expect(items[0]!.detail).toContain('Costs and margins now use what it really charges');
  });

  it('shows a silent change the logs still charge once, as its charged item, whichever way it went', () => {
    const charged = report([source('enterprise', 6), source('default', -5)]);
    expect(changeItems([change('enterprise', 'claude-opus-5-5', 6), change('default', 'claude-opus-5-5', -5)], charged)).toEqual([]);
    const items = chargedItems(charged);
    expect(items.map(item => item.tone)).toEqual(['danger', 'warning']);
    expect(items[1]!.title).toBe('Cobalt Hub · default: claude-opus-5-5 is charged 5.0% less than its listed price');
  });

  it('words any other silent change by its sign: a cut is “less”, to check, not danger', () => {
    const [cut, rise, ...rest] = changeItems([change('vip', null, -10), change('svip', null, 8)], report([]));
    expect(rest).toEqual([]);
    expect(cut).toMatchObject({ tone: 'warning', title: 'Cobalt Hub charges 10.0% less for the vip group multiplier than its price list says' });
    expect(`${cut!.title} ${cut!.detail}`).not.toMatch(/\bmore\b/);
    expect(rise).toMatchObject({ tone: 'danger', title: 'Cobalt Hub charges 8.0% more for the svip group multiplier than its price list says' });
  });
});

describe('price test results', () => {
  it('shows the price now used, with the price list on hover and a warning when the logs charge more', async () => {
    const result: ProbeResult = {
      items: [
        { group: 'vip', model: 'claude-opus-5-5', ok: true, message: 'Charged +6% against the listed price, so costs now use what it charges', requests: 1, listed: { input: 4, output: 20 }, charged: { input: 4.24, output: 21.2 }, real: { input: 4.24, output: 21.2 } },
        { group: 'default', model: 'claude-haiku-5', ok: true, message: 'Charged as listed', requests: 1, listed: { input: 1, output: 5 }, real: { input: 1, output: 5 } },
      ],
      requests: 2, spentRaw: 0.01, spentUsd: 0.01, keys: { created: [], deleted: true },
    };
    await act(async () => root.render(<ProbeResults result={result} unit="USD" scale={1} />));
    expect([...host.querySelectorAll('thead th')].map(cell => cell.textContent)).toContain('Price used (per 1M)');
    const [charged, listed] = [...host.querySelectorAll('tbody tr')];
    expect(charged!.querySelector('.pd-result')!.className).toBe('pd-result warning');
    const price = charged!.querySelectorAll('td')[3]!;
    expect(price.textContent).toBe('$4.24 · $21.20');
    expect(price.title).toBe('Listed at $4.00 · $20.00');
    expect(listed!.querySelector('.pd-result')!.className).toBe('pd-result ok');
    expect(listed!.querySelectorAll('td')[3]!.title).toBe('');
  });

  it('shows a charge the panel does not show yet as not known, with why, never the key’s cap as the cost', async () => {
    const result: ProbeResult = {
      items: [{ group: 'Claude Kiro', model: 'claude-haiku-5-5', ok: false, message: 'No reply within 20 s. Its price is not known yet.', requests: 1 }],
      requests: 1, spentRaw: 0, spentUsd: 0, keys: { created: ['kr-pt-x-1'], deleted: true },
      spend: { state: 'pending', usd: 0, raw: 0, from: [], why: 'A reply did not finish; the charge shows once apikl’s logs list it.', capUsd: 0.0741 },
    };
    await act(async () => root.render(<ProbeResults result={result} unit="USD" scale={1} />));
    const boxes = [...host.querySelectorAll('.pd-probe-summary > div')].map(box => box.textContent);
    expect(boxes[1]).toBe('Panel chargedNot known yet');
    // The key's cap is shown as the limit it was, never as the cost.
    expect(boxes[2]).toBe('Real costNot known yetA reply did not finish; the charge shows once apikl’s logs list it. Up to $0.0741, the spending limit set on the panel.');
    expect(host.textContent).not.toMatch(/Real cost\$/);
    // Once the panel's logs show it: the real figure, and where it was read.
    await act(async () => root.render(<ProbeResults result={{ ...result, spentRaw: 0.0004, spentUsd: 0.0004, spend: { state: 'known', usd: 0.0004, raw: 0.0004, from: ['logs'] } }} unit="USD" scale={1} />));
    const known = [...host.querySelectorAll('.pd-probe-summary > div')].map(box => box.textContent);
    expect(known[1]).toContain('from the panel’s logs');
    expect(known[2]).toContain('under $0.01');
    expect(host.textContent).not.toContain('Not known yet');
    // Nothing charged reads $0, never "under $0.01 ($0)".
    await act(async () => root.render(<ProbeResults result={{ ...result, spend: { state: 'known', usd: 0, raw: 0, from: ['logs'] } }} unit="USD" scale={1} />));
    expect([...host.querySelectorAll('.pd-probe-summary > div')].map(box => box.textContent)[2]).toBe('Real cost$0');
    expect(chargeSentence({ state: 'known', usd: 0, raw: 0, from: [] }, 0, 'apikl')).toBe('Charged nothing.');
    expect(chargeSentence({ state: 'known', usd: 0.0004, raw: 0.0004, from: ['logs'] }, 0.0004, 'apikl')).toBe('Charged under $0.01 ($0.0004).');
  });

  it('says under a model’s result when the panel billed far more tokens than the request had (a6api, 6 Dec 2026)', async () => {
    const note = 'Seller 2110 (Channel ID 7367) billed 16,044 input tokens for a request of about 1,200, and 6,916 output tokens where the request allowed 60. It did not stop at the length limit.';
    const result: ProbeResult = {
      items: [
        { group: 'default', model: 'claude-fable-5', ok: true, message: 'Price found', requests: 1, billed: { group: 'default', model: 'claude-fable-5', note, requests: [{ input: { billed: 16_044, sized: 1200 }, output: { billed: 6916, maxTokens: 60 }, seller: '2110', channel: 'Channel ID 7367' }] } },
        { group: 'default', model: 'claude-haiku-5', ok: true, message: 'Charged as listed', requests: 1 },
      ],
      requests: 2, spentRaw: 0.01, spentUsd: 0.01, keys: { created: [], deleted: true },
    };
    await act(async () => root.render(<ProbeResults result={result} unit="USD" scale={1} />));
    const [padded, plain] = [...host.querySelectorAll('tbody tr')];
    const line = padded!.querySelectorAll('td')[2]!.querySelector('.pd-billed-note')!;
    expect(line.textContent).toBe(note);
    expect(line.className).toContain('pd-text-warning');
    expect(plain!.querySelector('.pd-billed-note')).toBeNull();
    // The table keeps its five columns.
    expect(host.querySelectorAll('thead th')).toHaveLength(5);
  });
});

describe('a listed price confirmed by requests made at it', () => {
  const newestAt = '2026-12-05T16:40:00.000Z';
  async function shown(price: Parameters<typeof SourceBadge>[0]['price'], upstreamName?: string) {
    await act(async () => root.render(<SourceBadge price={price} upstreamName={upstreamName} />));
    return host.querySelector<HTMLElement>('.pd-source')!;
  }

  it('says how many requests confirmed it, and on hover whose logs and when the newest was', async () => {
    const three = await shown({ source: 'pricing_api', logCheck: { samples: 3, diffPct: 0.4, newestAt } }, 'apikl');
    expect(three.textContent).toBe(' Listed · confirmed by 3 requests');
    expect(three.title).toBe(`apikl's logs charged this listed price on 3 requests, the newest on ${dateTime(newestAt)}.`);
    const one = await shown({ source: 'pricing_api', logCheck: { samples: 1, diffPct: 0, newestAt } });
    expect(one.textContent).toBe(' Listed · confirmed by 1 request');
    expect(one.title).toBe(`The panel's logs charged this listed price on 1 request, the newest on ${dateTime(newestAt)}.`);
    // A server from before `newestAt` still says how many, dated by the window it sends.
    const window = { from: '2026-12-05T12:00:00.000Z', to: '2026-12-05T15:00:00.000Z', requests: 4, stale: false, method: 'average' as const };
    const older = await shown({ source: 'pricing_api', logCheck: { samples: 4, diffPct: 0 }, window }, 'apikl');
    expect(older.title).toBe(`apikl's logs charged this listed price on 4 requests, the newest on ${dateTime(window.to)}.`);
  });

  it('says “confirmed by test” when one of them was a price test', async () => {
    const tested = await shown({ source: 'pricing_api', logCheck: { samples: 2, diffPct: 0, tests: 1, newestAt } }, 'apikl');
    expect(tested.textContent).toBe(' Listed · confirmed by test');
    expect(tested.className).toContain('pd-source-neutral');
    expect(tested.title).toBe(`apikl's logs charged this listed price on 2 requests, including a price test, the newest on ${dateTime(newestAt)}.`);
    const twice = await shown({ source: 'pricing_api', logCheck: { samples: 4, diffPct: 0, tests: 2, newestAt } }, 'apikl');
    expect(twice.textContent).toBe(' Listed · confirmed by test');
    expect(twice.title).toBe(`apikl's logs charged this listed price on 4 requests, including 2 price tests, the newest on ${dateTime(newestAt)}.`);
  });

  it('is “Listed only, not confirmed” again after the listed price changed, and says when a sync first saw it', async () => {
    const changedAt = '2026-12-05T18:02:00.000Z';
    const reset = await shown({ source: 'pricing_api', listedOnly: true, listedChangedAt: changedAt, real: { input: 3, output: 15 } }, 'apikl');
    expect(reset.textContent).toBe(' Listed only, not confirmed');
    expect(reset.title).toBe(`The listed price changed: a sync first saw the new one on ${dateTime(changedAt)}. Too few requests since (3 are needed, or a price test) to confirm it. Costs use it as listed.`);
    const never = await shown({ source: 'pricing_api', listedOnly: true, real: { input: 3, output: 15 } });
    expect(never.title).toBe('No billed request has confirmed this listed price yet: fewer than 3 in the last 4 hours, and no price test. Costs use it as listed.');
  });
});

describe('what a Compare prices cell says it is, on hover', () => {
  const cell = (more: Partial<CompareSource>) => compareSourceWords({ source: 'pricing_api', ...more });
  it('says “confirmed” only for a listed price requests made at it agreed with', () => {
    expect(cell({ confirmed: true })).toBe('listed, confirmed by its logs');
    expect(cell({ listedOnly: true })).toBe('listed only, not confirmed');
    expect(cell({ source: 'usage_logs' })).toBe('worked out from usage logs');
  });

  it('says a marketplace cell, or one whose price changed to the list in the last 4 hours, is what requests paid', () => {
    expect(cell({ marketplace: true })).toBe('average of what your requests paid in the last 4 hours (its price list is a placeholder)');
    const changedAt = '2026-12-05T15:00:00.000Z';
    expect(cell({ listedSince: changedAt })).toBe(`average of what your requests paid in the last 4 hours (the price changed to the listed one on ${dateTime(changedAt)})`);
    // Nothing says it was confirmed: no claim either way.
    expect(cell({})).toBe('listed');
  });
});

describe('a price the panel said it does not serve', () => {
  it('says so on the badge with the panel’s words and the date, instead of a missing price', async () => {
    const notServed = { at: '2026-12-05T09:00:00.000Z', message: 'Model "claude-haiku-5-5" is not supported by any configured account in this group' };
    await act(async () => root.render(<SourceBadge price={{ source: 'missing', notServed }} />));
    const shown = host.querySelector<HTMLElement>('.pd-source')!;
    expect(shown.textContent).toBe(' Not served there');
    expect(shown.className).toContain('pd-source-warning');
    expect(shown.title).toBe('Not served there: Model "claude-haiku-5-5" is not supported by any configured account in this group, 5 Dec. Not offered for tests or as a source until a sync shows it served, or for 7 days.');
    expect(host.textContent).not.toContain('Missing');
  });
});

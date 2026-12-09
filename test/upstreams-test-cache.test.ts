import { describe, expect, it } from 'vitest';
import type { UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { deriveFromLogs, newApiAdapter, oneApiAdapter } from '@kineticrouter/upstream-client';
import { demoSeeds, payloadsFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { testBody, testPrompt, testTag } from '../apps/bff/src/upstreams/probe-live';
import { missingPriceText } from '../apps/bff/src/upstreams/service';

/*
 * Seen live on maticai (7 Dec 2026), a New API panel with no price list and
 * no pricing factors in its logs: every price test sent the same prompt, the
 * provider's prefix cache billed the repeated one partly at a cache price, and
 * two request shapes could not separate three prices. Charges are whole steps
 * of $0.000002 (quota_per_unit 500,000), so a fit over a few steps wobbles.
 */

const STEP = 1 / 500_000;
let next = 0;
function row(partial: Partial<UsageLog>): UsageLog {
  next += 1;
  return {
    id: `maticai:${next}`, upstreamId: 'maticai', at: new Date(Date.UTC(2026, 11, 7, 9, 0, next * 25)).toISOString(), group: 'default', model: 'deepseek-v4-flash',
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0, ...partial,
  };
}
/** The two rows every maticai run stored for deepseek-v4-flash. */
const cachedRun = (test = true) => [
  row({ inputTokens: 197, outputTokens: 60, cacheReadTokens: 1152, chargedQuotaUsd: 0.000006, ...(test ? { test: true } : {}) }),
  row({ inputTokens: 136, outputTokens: 600, cacheReadTokens: 0, chargedQuotaUsd: 0.000038, ...(test ? { test: true } : {}) }),
];

describe('a test billed partly from the provider’s cache', () => {
  it('says cached text kept the maticai rows alike, not that they are too alike', () => {
    const logs = [...cachedRun(), ...cachedRun(), ...cachedRun(), ...cachedRun()];
    const derived = deriveFromLogs(logs, { chargeStep: STEP });
    expect(derived.listed).toBeNull();
    expect(derived.derivation).toMatchObject({ method: 'insufficient', samples: 8, cause: 'cache', fromTest: true });
    expect(derived.derivation.note).toBe('The provider reused cached text from an earlier test, so these requests cannot separate its prices. The next test sends fresh text.');
    expect(derived.derivation.note).not.toMatch(/too alike/);
  });

  it('says so in other words when the rows are the provider’s own traffic', () => {
    const derived = deriveFromLogs([...cachedRun(false), ...cachedRun(false), ...cachedRun(false)]);
    expect(derived.derivation).toMatchObject({ method: 'insufficient', cause: 'cache' });
    expect(derived.derivation.note).toBe('Some of these requests reused cached text, so they cannot separate the cache price from the others yet. Requests of other shapes will.');
  });

  it('keeps the old words when requests of one shape used no cache', () => {
    const logs = [1, 2, 3, 4, 5].map(scale => row({ inputTokens: 1000 * scale, outputTokens: 250 * scale, chargedQuotaUsd: (1000 * scale * 2 + 250 * scale * 8) / 1e6 }));
    const derived = deriveFromLogs(logs, { chargeStep: STEP });
    expect(derived.derivation.method).toBe('insufficient');
    expect(derived.derivation).not.toHaveProperty('cause');
    expect(derived.derivation.note).toMatch(/too alike to tell the input price from the output price/);
  });

  it('separates input, output and cache read once a run sends fresh text', () => {
    const fresh = [
      row({ inputTokens: 1349, outputTokens: 60, chargedQuotaUsd: 0.000018, test: true }),
      row({ inputTokens: 136, outputTokens: 600, chargedQuotaUsd: 0.000038, test: true }),
    ];
    const derived = deriveFromLogs([...cachedRun(), ...cachedRun(), ...fresh], { chargeStep: STEP });
    expect(derived.derivation.method).toBe('least_squares');
    expect(derived.listed).toEqual({ input: expect.any(Number), output: expect.any(Number), cacheRead: expect.any(Number) });
    expect(derived.listed!.cacheRead).toBeGreaterThan(0);
  });

  it('the price test names the provider', () => {
    const derived = deriveFromLogs([...cachedRun(), ...cachedRun(), ...cachedRun()]);
    expect(missingPriceText(derived.derivation, 'maticai')).toBe('maticai reused cached text from an earlier test, so these requests cannot separate its prices. The next test sends fresh text.');
    const alike = deriveFromLogs([1, 2, 3, 4].map(scale => row({ inputTokens: 1000 * scale, outputTokens: 250 * scale, chargedQuotaUsd: scale * 4e-3 })));
    expect(missingPriceText(alike.derivation, 'maticai')).toBe(alike.derivation.note);
    expect(missingPriceText(undefined, 'maticai')).toBe('Not enough to work out the price yet.');
  });

  it('does not blame a test when only the provider’s own traffic used the cache', () => {
    // Traffic rows read and write the cache in a fixed ratio, so the cache parts cannot be told apart; the fresh test rows add no cache shape.
    const traffic = () => [
      row({ inputTokens: 300, outputTokens: 120, cacheReadTokens: 2_000, cacheWriteTokens: 400, chargedQuotaUsd: 0.00004 }),
      row({ inputTokens: 900, outputTokens: 40, cacheReadTokens: 5_000, cacheWriteTokens: 1_000, chargedQuotaUsd: 0.00009 }),
      row({ inputTokens: 150, outputTokens: 500, cacheReadTokens: 1_000, cacheWriteTokens: 200, chargedQuotaUsd: 0.00005 }),
    ];
    const fresh = [
      row({ inputTokens: 1_349, outputTokens: 60, chargedQuotaUsd: 0.000024, test: true }),
      row({ inputTokens: 136, outputTokens: 600, chargedQuotaUsd: 0.000038, test: true }),
    ];
    const derived = deriveFromLogs([...traffic(), ...traffic(), ...fresh], { chargeStep: STEP });
    expect(derived.derivation).toMatchObject({ method: 'insufficient', cause: 'cache', fromTest: true });
    expect(derived.derivation.note).toBe('Some of these requests reused cached text, so they cannot separate the cache price from the others yet. Requests of other shapes will.');
    expect(missingPriceText(derived.derivation, 'maticai')).toBe(derived.derivation.note);
  });
});

describe('charges rounded to the panel’s smallest step', () => {
  const truth = { input: 0.014, output: 0.059 };
  /** deepseek-v4.1-flash as tests sent it: the two shapes (the tag moves the input by a token or two) and a short reply, each charge rounded to $0.000002. */
  const sizes: Array<[number, number]> = [[1197, 60], [80, 600], [1199, 60], [79, 600], [1201, 60], [81, 600], [140, 60], [138, 60]];
  const rounded = (prices: { input: number; output: number }, list = sizes) => list.map(([input, output]) => row({
    model: 'deepseek-v4.1-flash', inputTokens: input, outputTokens: output, test: true,
    chargedQuotaUsd: Math.round((input * prices.input + output * prices.output) / 1e6 / STEP) * STEP,
  }));

  it('puts a wobble of a few steps down to rounding, with how accurate the price is, worked out from the rows', () => {
    const logs = rounded(truth);
    // 3 to 18 steps a charge.
    expect(Math.min(...logs.map(log => Math.round(log.chargedQuotaUsd / STEP)))).toBeLessThanOrEqual(4);
    const derived = deriveFromLogs(logs, { chargeStep: STEP });
    expect(derived.derivation.method).toBe('least_squares');
    if (derived.derivation.method !== 'least_squares') return;
    expect(derived.derivation.maxErrorPct).toBeGreaterThan(3);
    const note = derived.derivation.note ?? '';
    expect(note).not.toMatch(/may have changed/);
    // Only the misfit seen in the rows, put down to rounding: no worst-case figure.
    expect(note).toBe(`Some requests differ from this fit by up to ${derived.derivation.maxErrorPct}%. Each charge is only a few of the panel's smallest steps and is rounded to them, which explains this.`);
  });

  it('puts the live maticai deepseek-v4.1-flash wobble down to rounding, though the cache part came out at 0', () => {
    // Four runs billed partly from the cache, then one with fresh text: the rows behind "up to 6.56%" seen live.
    const fresh = [
      row({ model: 'deepseek-v4.1-flash', inputTokens: 1_349, outputTokens: 60, chargedQuotaUsd: 0.000024, test: true }),
      row({ model: 'deepseek-v4.1-flash', inputTokens: 136, outputTokens: 600, chargedQuotaUsd: 0.000038, test: true }),
    ];
    const logs = [...cachedRun(), ...cachedRun(), ...cachedRun(), ...cachedRun()].map(log => ({ ...log, model: 'deepseek-v4.1-flash' }));
    const derived = deriveFromLogs([...logs, ...fresh], { chargeStep: STEP });
    expect(derived.derivation).toMatchObject({ method: 'least_squares', maxErrorPct: 6.56 });
    expect(derived.listed).toEqual({ input: 0.014, output: 0.059, cacheRead: 0 });
    const note = derived.derivation.note ?? '';
    expect(note).not.toMatch(/may have changed/);
    expect(note).toBe("Some requests differ from this fit by up to 6.56%. Each charge is only a few of the panel's smallest steps and is rounded to them, which explains this.");
    // Every charge is within one step of the shown price.
    for (const log of [...logs, ...fresh]) expect(Math.abs((log.inputTokens * 0.014 + log.outputTokens * 0.059) / 1e6 - log.chargedQuotaUsd)).toBeLessThan(STEP);
    // Without the step it stays the old note, with the live figure.
    expect(deriveFromLogs([...logs, ...fresh]).derivation.note).toBe('Some requests differ from this fit by up to 6.56%; the price may have changed in this period.');
  });

  it('keeps the old note when the step is not known', () => {
    const derived = deriveFromLogs(rounded(truth));
    expect(derived.derivation.note).toMatch(/^Some requests differ from this fit by up to [\d.]+%; the price may have changed in this period\.$/);
  });

  it('keeps the old note when rounding cannot cover the misfit: the price really changed', () => {
    const before = rounded(truth, sizes.slice(0, 4));
    const after = rounded({ input: truth.input * 2, output: truth.output * 2 }, sizes.slice(4)).map(log => ({ ...log, at: new Date(Date.parse(log.at) + 3_600_000).toISOString() }));
    const derived = deriveFromLogs([...before, ...after], { chargeStep: STEP });
    expect(derived.derivation.note).toMatch(/the price may have changed in this period/);
  });

  it('New API and One API syncs say their step', () => {
    for (const id of ['lumen-api', 'orbit-gate']) {
      const seed = demoSeeds.find(item => item.id === id)!;
      const adapter = seed.kind.platform === 'newapi' ? newApiAdapter : oneApiAdapter;
      expect(adapter.normalize(payloadsFor(seed.kind, Date.UTC(2026, 10, 29)), seed.id).chargeStep).toBe(STEP);
    }
  });
});

describe('every test prompt starts with text of its own', () => {
  const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

  it('puts a tag from the change, the key and the request first', () => {
    expect(testTag('aB3dE6gH9k', 2, 0)).toBe('Test aB3dE6gH9k-2-1.');
    const prompt = testPrompt(1_200, 60, testTag('aB3dE6gH9k', 2, 0));
    expect(prompt.startsWith('Test aB3dE6gH9k-2-1.\nWrite exactly 8 numbered lines')).toBe(true);
    // Deterministic, and different for each request and each run.
    expect(testPrompt(1_200, 60, testTag('aB3dE6gH9k', 2, 0))).toBe(prompt);
    const tags = ['aB3dE6gH9k', 'zZ0yY1xX2w'].flatMap(changeId => [0, 3].flatMap(step => [0, 1].map(index => testTag(changeId, step, index))));
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('keeps the prompt about the same size: the tag is counted in the padding', () => {
    const tag = testTag('aB3dE6gH9k', 12, 9);
    const plain = testPrompt(1_200, 60), tagged = testPrompt(1_200, 60, tag);
    expect(tagged.length).toBeLessThanOrEqual(plain.length + 2);
    expect(Math.abs(words(tagged) - words(plain))).toBeLessThanOrEqual(8);
    expect(words(tagged)).toBeGreaterThan(1_150);
    expect(words(tagged)).toBeLessThan(1_250);
    // A speed test's prompt has no padding to take it from; it is still tagged.
    expect(testPrompt(20, 1, tag)).toBe(`${tag}\nReply with the single word: ok.`);
  });

  it('goes into the request body', () => {
    const body = testBody({ group: 'default', model: 'deepseek-v4-flash', api: 'chat_completions', maxTokens: 60, stream: true, estimateUsd: 0.0001, inputTokens: 1_200 }, testTag('aB3dE6gH9k', 0, 1));
    expect((body.messages as Array<{ content: string }>)[0]!.content.startsWith('Test aB3dE6gH9k-0-2.\n')).toBe(true);
  });
});

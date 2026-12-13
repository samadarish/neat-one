import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { MAX_PARALLEL_TEST_REQUESTS, MAX_QUICK_TEST_REQUESTS, MAX_TEST_SPEND_USD, quickTestRequestsOf, spendLimitsOf, testRequestsAtOnceOf, type Currency, type DashboardSettings, type SpendLimits } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { errorCode, useCatalog, useSaveSettings, useSettings } from '../lib/upstreams';
import { usd } from '../lib/format';

type SpendText = Record<keyof SpendLimits, string>;
const spendText = (limits: SpendLimits): SpendText => ({ perTestUsd: limits.perTestUsd.toFixed(2), perProviderDayUsd: limits.perProviderDayUsd.toFixed(2), globalDayUsd: limits.globalDayUsd.toFixed(2) });

/** What is wrong with the number of requests per quick test typed, or undefined. */
export function quickProblem(text: string): string | undefined {
  const value = Number(text);
  return text && Number.isInteger(value) && value >= 1 && value <= MAX_QUICK_TEST_REQUESTS ? undefined : `A quick test sends 1 to ${MAX_QUICK_TEST_REQUESTS} requests.`;
}

/** What is wrong with the number of test requests at once typed, or undefined. */
export function atOnceProblem(text: string): string | undefined {
  const value = Number(text);
  return text && Number.isInteger(value) && value >= 1 && value <= MAX_PARALLEL_TEST_REQUESTS ? undefined : `Tests send 1 to ${MAX_PARALLEL_TEST_REQUESTS} requests at a time.`;
}

/** What is wrong with the spend limits typed, checked as the server checks them, or undefined. */
export function spendProblem(text: SpendText): string | undefined {
  const [test, provider, all] = [Number(text.perTestUsd), Number(text.perProviderDayUsd), Number(text.globalDayUsd)];
  if (![test, provider, all].every(value => value > 0)) return 'Enter each price-test limit above $0.';
  if (test > MAX_TEST_SPEND_USD) return `A price test may spend at most $${MAX_TEST_SPEND_USD}.`;
  if (test > provider || provider > all) return 'A test cannot be above the daily budget per provider, nor that above the daily budget in all.';
  return undefined;
}

/** Dashboard settings. `focus="credit"` opens it as the credit-price editor from My groups. */
export function SettingsModal({ open, onClose, focus }: { open: boolean; onClose(): void; focus?: 'credit' }) {
  const settings = useSettings();
  const catalog = useCatalog();
  const save = useSaveSettings();
  const [rate, setRate] = useState('7.1');
  const [blend, setBlend] = useState({ input: '3', output: '1' });
  const [sell, setSell] = useState<{ amount: string; currency: Currency; credits: string }>({ amount: '15', currency: 'USD', credits: '200' });
  const [mappings, setMappings] = useState<Record<string, string>>({});
  const [spend, setSpend] = useState<SpendText>(spendText(spendLimitsOf({})));
  const [quick, setQuick] = useState(String(quickTestRequestsOf({})));
  const [atOnce, setAtOnce] = useState(String(testRequestsAtOnceOf({})));
  // The revision the fields were loaded from, which may be older than the settings read since.
  const [revision, setRevision] = useState<number>();
  const [error, setError] = useState<string>();

  const load = (values: DashboardSettings) => {
    setRevision(values.revision);
    setRate(String(values.usdPerCny));
    setBlend({ input: String(values.blend.input), output: String(values.blend.output) });
    setSell({ amount: String(values.sell.paid.amount), currency: values.sell.paid.currency, credits: String(values.sell.credits) });
    setMappings(values.mappings);
    setSpend(spendText(spendLimitsOf(values)));
    setQuick(String(quickTestRequestsOf(values)));
    setAtOnce(String(testRequestsAtOnceOf(values)));
  };
  useEffect(() => {
    if (!open || !settings.data) return;
    load(settings.data);
    setError(undefined);
    // Loaded when the dialog opens (or its settings arrive), not on every later read, so a reload after a clash keeps its message.
  }, [open, Boolean(settings.data)]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    if (!settings.data || revision === undefined) return;
    const problem = spendProblem(spend) ?? quickProblem(quick) ?? atOnceProblem(atOnce);
    if (problem) { setError(problem); return; }
    try {
      await save.mutateAsync({
        // The revision the fields were loaded from: a save made elsewhere since then answers 409, even when the settings were read again meanwhile.
        revision,
        usdPerCny: Number(rate), blend: { input: Number(blend.input), output: Number(blend.output) },
        sell: { paid: { amount: Number(sell.amount), currency: sell.currency }, credits: Number(sell.credits) }, mappings,
        spend: { perTestUsd: Number(spend.perTestUsd), perProviderDayUsd: Number(spend.perProviderDayUsd), globalDayUsd: Number(spend.globalDayUsd) },
        quickTestRequests: Number(quick),
        testRequestsAtOnce: Number(atOnce),
      });
      onClose();
    } catch (failure) {
      if (errorCode(failure) === 'SETTINGS_CHANGED') {
        const fresh = await settings.refetch();
        if (fresh.data) load(fresh.data);
        setError('The settings were saved elsewhere while this was open. They now show what was saved: make your change again, then save.');
        return;
      }
      setError(failure instanceof Error ? failure.message : 'Settings could not be saved.');
    }
  };
  const names = new Map(catalog.data?.map(model => [model.id, model.name]) ?? []);
  const paid = Number(sell.amount), credits = Number(sell.credits), fx = Number(rate) || 7.1;
  const perCredit = paid > 0 && credits > 0 ? (sell.currency === 'CNY' ? paid / fx : paid) / credits : null;

  return <Modal open={open} title={focus === 'credit' ? 'Your credit price' : 'Settings'} description="These change how revenue, real costs and margins are worked out on every page." onClose={onClose}
    footer={<><button className="button button-secondary" onClick={onClose}>Cancel</button><button className="button button-primary" onClick={submit} disabled={save.isPending || !settings.data}>{save.isPending ? 'Saving…' : 'Save'}</button></>}>
    <div className="pd-form">
      <div className="field"><span>What customers pay on your Sub2API</span>
        <div className="pd-sell">
          <span>Customers pay</span>
          <select className="field-select" value={sell.currency} onChange={event => setSell(current => ({ ...current, currency: event.target.value as Currency }))} aria-label="Currency"><option value="USD">$</option><option value="CNY">¥</option></select>
          <input className="field-input" value={sell.amount} onChange={event => setSell(current => ({ ...current, amount: event.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" aria-label="Amount customers pay" />
          <span>for</span>
          <input className="field-input" value={sell.credits} onChange={event => setSell(current => ({ ...current, credits: event.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" aria-label="Credits they get" />
          <span>credits</span>
        </div>
        <small className="pd-hint">1 credit is $1 of balance. {perCredit === null ? '' : <>Each balance dollar a customer spends earns you <strong>{usd(perCredit)}</strong>.</>}</small>
      </div>
      {focus !== 'credit' && <>
        <label className="field"><span>¥ per US dollar</span><input className="field-input" value={rate} onChange={event => setRate(event.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" /><small className="pd-hint">Converts every ¥ amount: top-ups paid in ¥, and ¥ credit prices.</small></label>
        <div className="field"><span>Blended price mix</span>
          <div className="pd-blend">
            <input className="field-input" value={blend.input} onChange={event => setBlend(current => ({ ...current, input: event.target.value.replace(/\D/g, '') }))} inputMode="numeric" aria-label="Input parts" />
            <span>input :</span>
            <input className="field-input" value={blend.output} onChange={event => setBlend(current => ({ ...current, output: event.target.value.replace(/\D/g, '') }))} inputMode="numeric" aria-label="Output parts" />
            <span>output</span>
          </div>
          <small className="pd-hint">The single “blended” margin uses this mix. Input, output and cache margins are always shown too.</small>
        </div>
        <div className="field"><span>Price tests and model speed tests</span>
          <div className="pd-spend">
            <span>At most</span>
            <span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={spend.perTestUsd} onChange={event => setSpend(current => ({ ...current, perTestUsd: event.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" aria-label="Most one test may spend" /></span>
            <span>per test (at most ${MAX_TEST_SPEND_USD}),</span>
            <span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={spend.perProviderDayUsd} onChange={event => setSpend(current => ({ ...current, perProviderDayUsd: event.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" aria-label="Daily budget per provider" /></span>
            <span>per provider per day,</span>
            <span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={spend.globalDayUsd} onChange={event => setSpend(current => ({ ...current, globalDayUsd: event.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" aria-label="Daily budget in all" /></span>
            <span>in all per day</span>
          </div>
          <small className="pd-hint">Each test key gets a spending cap: the limit, or less when today’s budgets have less left (UTC days). A test that cannot afford its first request is not started.</small>
          <div className="pd-spend">
            <span>Quick tests send</span>
            <input className="field-input pd-quick-count" value={quick} onChange={event => setQuick(event.target.value.replace(/\D/g, '').slice(0, 2))} inputMode="numeric" aria-label="Requests per quick test" />
            <span>requests (1 to {MAX_QUICK_TEST_REQUESTS})</span>
          </div>
          <small className="pd-hint">The Test button on a model’s price row sends this many streamed requests of the same long prompt and times each one. The first writes the provider’s cache and the rest read it, so 2 or more also test the cache; 3 gives a steadier middle figure.</small>
          <div className="pd-spend">
            <span>Tests send up to</span>
            <input className="field-input pd-quick-count" value={atOnce} onChange={event => setAtOnce(event.target.value.replace(/\D/g, '').slice(0, 2))} inputMode="numeric" aria-label="Test requests at once" />
            <span>requests at a time (1 to {MAX_PARALLEL_TEST_REQUESTS})</span>
          </div>
          <small className="pd-hint">Test prices and the Test button send this many requests at once, over all the models and groups of a run. A provider that refuses that many gets fewer, and its next tests start at what it took, for a day.</small>
        </div>
        <div className="field"><span>Model mappings</span>
          {Object.keys(mappings).length === 0 ? <small className="pd-hint">None yet. Match a provider’s model name to a catalog model in Prices → Compare prices → Models to match.</small>
            : <ul className="pd-mappings">{Object.entries(mappings).map(([model, target]) => <li key={model}><code>{model}</code><span>→</span><strong>{names.get(target) ?? target}</strong><button className="icon-button" aria-label={`Remove mapping for ${model}`} onClick={() => setMappings(current => { const next = { ...current }; delete next[model]; return next; })}><Trash2 size={15} /></button></li>)}</ul>}
        </div>
      </>}
      {error && <p className="pd-form-error" role="alert">{error}</p>}
    </div>
  </Modal>;
}

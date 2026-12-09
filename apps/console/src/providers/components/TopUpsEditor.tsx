import { Plus, Trash2 } from 'lucide-react';
import type { Currency, Funding, Platform } from '@kineticrouter/portal-contract/upstreams';
import { usdPerRawUnit, usdPerUnit } from '@kineticrouter/upstream-client';
import { Segmented } from './ProviderUi';
import { symbol, usd } from '../lib/format';

export type PurchaseDraft = { paidAmount: string; paidCurrency: Currency; received: string; at: string; note: string };
export type FundingDraft = { unit: Currency; unitsPerRawUnit: string; basis: Funding['basis']; purchases: PurchaseDraft[] };

export const blankPurchase = (unit: Currency): PurchaseDraft => ({ paidAmount: '', paidCurrency: unit, received: '', at: new Date().toISOString().slice(0, 10), note: '' });

export function draftFromFunding(funding: Funding): FundingDraft {
  return {
    unit: funding.unit, unitsPerRawUnit: String(funding.unitsPerRawUnit), basis: funding.basis,
    purchases: funding.purchases.map(purchase => ({ paidAmount: String(purchase.paid.amount), paidCurrency: purchase.paid.currency, received: String(purchase.received), at: purchase.at ?? '', note: purchase.note ?? '' })),
  };
}

/** The draft as the API takes it; rows left completely empty are skipped. */
export function fundingFromDraft(draft: FundingDraft, platform: Platform): unknown {
  return {
    unit: draft.unit,
    // Only a New API panel shown in ¥ has a rate between shown and internal units.
    unitsPerRawUnit: platform === 'newapi' && draft.unit === 'CNY' ? Number(draft.unitsPerRawUnit) || 7.3 : 1,
    basis: draft.basis,
    purchases: draft.purchases.filter(row => row.paidAmount || row.received).map(row => ({
      paid: { amount: Number(row.paidAmount), currency: row.paidCurrency }, received: Number(row.received),
      ...(row.at ? { at: row.at } : {}), ...(row.note.trim() ? { note: row.note.trim() } : {}),
    })),
  };
}

/** Every way of paying a provider: ¥ for $ balance, $ for ¥ balance, $5 for $33, and so on. */
export function TopUpsEditor({ value, onChange, platform, usdPerCny, panelRate, invalid }: { value: FundingDraft; onChange(value: FundingDraft): void; platform: Platform; usdPerCny: number; panelRate?: number; invalid?: boolean }) {
  const set = (patch: Partial<FundingDraft>) => onChange({ ...value, ...patch });
  const setRow = (index: number, patch: Partial<PurchaseDraft>) => set({ purchases: value.purchases.map((row, at) => at === index ? { ...row, ...patch } : row) });
  const unit = symbol(value.unit);
  const newApiYuan = platform === 'newapi' && value.unit === 'CNY';
  const rowRate = (row: PurchaseDraft) => {
    const paid = Number(row.paidAmount), received = Number(row.received);
    if (!(paid > 0 && received > 0)) return null;
    return (row.paidCurrency === 'CNY' ? paid / usdPerCny : paid) / received;
  };
  const funding = fundingFromDraft(value, platform) as Funding;
  const complete = funding.purchases.every(purchase => purchase.paid.amount > 0 && purchase.received > 0) && funding.purchases.length > 0;
  const perUnit = complete ? usdPerUnit(funding, usdPerCny) : null;
  const perRaw = complete && newApiYuan ? usdPerRawUnit(funding, usdPerCny) : null;

  return <div className={`pd-topups${invalid ? ' pd-invalid-box' : ''}`}>
    <div className="pd-topups-head">
      <label className="pd-inline-field"><span>The panel shows balance and prices in</span>
        <Segmented label="Panel currency" value={value.unit} onChange={unitValue => set({ unit: unitValue })} options={[{ id: 'USD', label: '$ USD' }, { id: 'CNY', label: '¥ CNY' }]} />
      </label>
      {newApiYuan && <label className="pd-inline-field"><span>¥ shown per internal $1</span>
        <input className="field-input pd-narrow" value={value.unitsPerRawUnit} onChange={event => set({ unitsPerRawUnit: event.target.value.replace(/[^\d.]/g, '') })} inputMode="decimal" aria-label="Yuan shown per internal dollar" />
        {panelRate !== undefined && <small className="pd-muted">The panel says {panelRate}</small>}
      </label>}
    </div>
    <table className="pd-topups-table">
      <thead><tr><th>You paid</th><th aria-hidden="true" /><th>Balance you got</th><th>Date</th><th>Note</th><th className="align-right">Cost per {unit}1</th><th aria-label="Remove" /></tr></thead>
      <tbody>{value.purchases.map((row, index) => {
        const rate = rowRate(row);
        return <tr key={index}>
          <td><div className="pd-amount">
            <select className="field-select" value={row.paidCurrency} onChange={event => setRow(index, { paidCurrency: event.target.value as Currency })} aria-label="Paid in"><option value="USD">$</option><option value="CNY">¥</option></select>
            <input className="field-input" value={row.paidAmount} onChange={event => setRow(index, { paidAmount: event.target.value.replace(/[^\d.]/g, '') })} inputMode="decimal" placeholder="5" aria-label="Amount paid" />
          </div></td>
          <td className="pd-arrow">→</td>
          <td><div className="pd-amount"><span className="pd-amount-unit">{unit}</span><input className="field-input" value={row.received} onChange={event => setRow(index, { received: event.target.value.replace(/[^\d.]/g, '') })} inputMode="decimal" placeholder="33" aria-label="Balance received" /></div></td>
          <td><input className="field-input" type="date" value={row.at} onChange={event => setRow(index, { at: event.target.value })} aria-label="Date" /></td>
          <td><input className="field-input" value={row.note} onChange={event => setRow(index, { note: event.target.value })} maxLength={120} placeholder="Optional" aria-label="Note" /></td>
          <td className="align-right mono">{rate === null ? '—' : usd(rate)}</td>
          <td><button type="button" className="icon-button" aria-label="Remove this top-up" disabled={value.purchases.length === 1} onClick={() => set({ purchases: value.purchases.filter((_, at) => at !== index) })}><Trash2 size={15} /></button></td>
        </tr>;
      })}</tbody>
    </table>
    <div className="pd-topups-foot">
      <button type="button" className="button button-secondary" onClick={() => set({ purchases: [...value.purchases, blankPurchase(value.unit)] })}><Plus size={14} /> Add a top-up</button>
      {value.purchases.length > 1 && <Segmented label="Which top-ups count" value={value.basis} onChange={basis => set({ basis })} options={[{ id: 'average', label: 'Average of all' }, { id: 'latest', label: 'Latest only' }]} />}
      <span className="pd-topup-result">{perUnit === null ? 'Real cost: —' : <>Real cost <strong>{usd(perUnit)}</strong> per {unit}1 of balance{perRaw !== null && <small> = {usd(perRaw)} per internal $1</small>}</>}</span>
    </div>
    {value.unit === 'CNY' || value.purchases.some(row => row.paidCurrency === 'CNY') ? <p className="pd-hint">¥ is converted at ¥{usdPerCny} per $1 (Settings).</p> : null}
  </div>;
}

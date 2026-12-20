'use client';
import { componentNames, priceComponents, rateUnit } from '@kineticrouter/portal-contract';
import type { ListedModel } from '@/data/live-models';
import { NewBadge, RateAmount } from './model-card';

export function PricingComparison({ models }: { models: ListedModel[] }) {
  const rows = models.flatMap(item => item.offers.flatMap(({ group, model }) =>
    (model.tiers.length ? model.tiers : [undefined]).map(tier => ({ item, group, model, tier }))));
  const columns = priceComponents.filter(key => rows.some(row => row.tier?.rates[key] !== undefined));
  return <div className="surface overflow-x-auto rounded-xl border border-border" tabIndex={0}>
    <table className="w-full text-left text-sm tabular-nums">
      <caption className="sr-only">Balance charges by model, group and pricing tier</caption>
      <thead className="whitespace-nowrap bg-muted/40 text-xs text-muted-foreground"><tr>
        <th scope="col" className="px-5 py-4">Model</th>
        <th scope="col" className="px-5 py-4">Group</th>
        <th scope="col" className="px-5 py-4">Unit and tier</th>
        {columns.map(key => <th key={key} scope="col" className="px-5 py-4 text-right">{componentNames[key]}</th>)}
      </tr></thead>
      <tbody>{rows.map(({ item, group, model, tier }, index) =>
        <tr key={index} className="border-t border-border align-top hover:bg-muted/20">
          <th scope="row" className="whitespace-nowrap px-5 py-4 font-medium"><span translate="no">{item.id}</span>{item.newUntil && <> <NewBadge /></>}</th>
          <td className="whitespace-nowrap px-5 py-4 font-medium">{group.name} {model.appliedMultiplier !== undefined && <span className="mc-factor">{model.appliedMultiplier}×</span>}<span className="mt-1 block text-xs text-muted-foreground">{model.platform}</span></td>
          <td className="min-w-48 px-5 py-4 text-xs leading-5">
            {tier ? rateUnit(model.mode) : 'Price unavailable'}
            {tier?.label && <strong className="block">{tier.label}</strong>}
            {model.conditions.map((text, i) => <p className="text-muted-foreground" key={i}>{text}</p>)}
          </td>
          {columns.map(key => <td className="whitespace-nowrap px-5 py-4 text-right" key={key}><RateAmount value={tier?.rates[key]} /></td>)}
        </tr>)}</tbody>
    </table>
  </div>;
}

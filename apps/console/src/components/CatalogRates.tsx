import { componentNames, priceComponents, rateUnit, type CatalogOffer } from '@kineticrouter/portal-contract';

export function CatalogRates({ offer }: { offer: CatalogOffer }) {
  return <>
    <p>{offer.tiers.length ? rateUnit(offer.mode) : 'Price unavailable'}</p>
    {offer.tiers.map(({ label, rates }, index) => <div key={index}>
      {label && <strong>{label}</strong>}
      <dl>{priceComponents.map(key => rates[key] !== undefined && <div key={key}><dt>{componentNames[key]}</dt><dd>{rates[key]}</dd></div>)}</dl>
    </div>)}
    {offer.conditions.map((condition, i) => <p key={i}>{condition}</p>)}
  </>;
}

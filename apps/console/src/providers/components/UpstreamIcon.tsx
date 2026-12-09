import { useState, type CSSProperties } from 'react';
import type { Upstream } from '@kineticrouter/portal-contract/upstreams';
import { useUpstreams } from '../lib/upstreams';

function initials(name: string): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

function hue(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 360;
}

/**
 * The provider's favicon from its main website, fetched by the server and kept
 * as a data: URL, so the browser never contacts the provider's site. Without
 * one, a letter badge in a colour picked from the name.
 */
export function UpstreamIcon({ upstream, size = 28 }: { upstream: Pick<Upstream, 'name' | 'icon'>; size?: number }) {
  const [broken, setBroken] = useState(false);
  const box: CSSProperties = { width: size, height: size };
  if (upstream.icon && !broken) {
    return <span className="pd-provider-icon" style={box} title={`Icon from ${upstream.icon.from}`}>
      <img src={upstream.icon.url} alt="" width={size} height={size} onError={() => setBroken(true)} />
    </span>;
  }
  return <span className="pd-provider-icon pd-provider-letter" style={{ ...box, '--hue': hue(upstream.name), fontSize: Math.round(size * 0.38) } as CSSProperties} aria-hidden="true">
    {initials(upstream.name)}
  </span>;
}

/** The same, where only the provider's id and name are at hand (changes, routing, compare). */
export function UpstreamIconById({ id, name, size = 16 }: { id: string; name: string; size?: number }) {
  const upstreams = useUpstreams();
  const upstream = upstreams.data?.find(item => item.id === id);
  return <UpstreamIcon upstream={upstream ?? { name, icon: null }} size={size} />;
}

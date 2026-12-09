/** A small seeded generator, so the demo's sample logs are the same on every start. */
export function seeded(seed: string): () => number {
  let state = 0;
  for (const character of seed) state = (Math.imul(state ^ character.charCodeAt(0), 2654435761) + 1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export type TokenShape = 'chat' | 'agent' | 'short' | 'image';
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Plausible request sizes: agents send big, mostly cached prompts; chats are smaller. */
export function tokens(random: () => number, shape: TokenShape, cache: boolean): Tokens {
  const between = (low: number, high: number) => Math.round(low + random() * (high - low));
  switch (shape) {
    case 'agent': return { input: between(800, 9_000), output: between(200, 4_000), cacheRead: cache ? between(10_000, 120_000) : 0, cacheWrite: cache && random() < 0.4 ? between(1_000, 12_000) : 0 };
    case 'chat': return { input: between(300, 6_000), output: between(80, 2_500), cacheRead: cache && random() < 0.5 ? between(1_000, 20_000) : 0, cacheWrite: 0 };
    case 'short': return { input: between(40, 900), output: between(10, 400), cacheRead: 0, cacheWrite: 0 };
    case 'image': return { input: between(20, 200), output: between(1_200, 1_400), cacheRead: 0, cacheWrite: 0 };
  }
}

/** `count` times within the last `days`, newest first. */
export function times(random: () => number, count: number, now: number, days = 6): number[] {
  return Array.from({ length: count }, () => now - Math.floor(random() * days * 86_400_000) - 60_000).sort((left, right) => right - left);
}

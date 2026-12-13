/**
 * The Providers list as it was last shown: its address (search, filters,
 * order, cards or table) and the providers in that order. A provider's page
 * goes back to it as it was left, and steps to the previous or next provider
 * in it (asked for on 12 Dec 2026). Kept in this browser, so a provider opened
 * in a new tab steps through the same list.
 */
const KEY = 'kineticrouter-providers-list';
export type ListMemory = { search: string; ids: string[] };

export function rememberList(memory: ListMemory): void {
  try { window.localStorage.setItem(KEY, JSON.stringify(memory)); } catch { /* Storage can be disabled or full. */ }
}

export function listMemory(): ListMemory | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<ListMemory> | null;
    if (!value || typeof value.search !== 'string' || !Array.isArray(value.ids) || !value.ids.every(id => typeof id === 'string')) return null;
    // Only a query string goes after the list's own address.
    return { search: value.search.startsWith('?') ? value.search : '', ids: value.ids };
  } catch { return null; }
}

/** Where a provider sits in the list last shown, and the providers before and after it; null when it is not in it. */
export function placeInList(id: string): { index: number; total: number; previous?: string; next?: string } | null {
  const ids = listMemory()?.ids ?? [];
  const index = ids.indexOf(id);
  return index < 0 ? null : { index, total: ids.length, previous: ids[index - 1], next: ids[index + 1] };
}

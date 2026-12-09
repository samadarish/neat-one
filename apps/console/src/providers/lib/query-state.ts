import { useSearchParams } from 'react-router-dom';

/**
 * A filter kept in the address bar, so it survives moving between two views of
 * the same thing (Health and Errors share ?window= and ?provider=) and a link
 * to the page carries it.
 */
export function useQueryState<T extends string>(key: string, fallback: T, allowed?: readonly T[]): [T, (value: T) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get(key);
  const value = (raw !== null && (!allowed || allowed.includes(raw as T)) ? raw : fallback) as T;
  const set = (next: T) => setParams(current => {
    const copy = new URLSearchParams(current);
    if (next === fallback) copy.delete(key); else copy.set(key, next);
    return copy;
  }, { replace: true });
  return [value, set];
}

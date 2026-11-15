/**
 * Holds one stored value for a few seconds, so a setting that is read on almost
 * every request is not fetched every time. Failures are never cached and nothing
 * stale is served after one: a caller that cannot read the setting is told so.
 */
export class ReadCache<T> {
  private value?: { data: T; until: number };
  private pending?: Promise<T>;
  private generation = 0;

  constructor(private readonly ttlMs: number, private readonly now: () => number = Date.now) {}

  async read(load: () => Promise<T>): Promise<T> {
    if (this.value && this.value.until > this.now()) return structuredClone(this.value.data);
    if (!this.pending) {
      const generation = this.generation;
      const pending: Promise<T> = load().then(data => {
        // A save that completed while this read was in flight is newer than its result.
        if (generation === this.generation) this.value = { data, until: this.now() + this.ttlMs };
        return data;
      }).finally(() => { if (this.pending === pending) this.pending = undefined; });
      this.pending = pending;
    }
    return structuredClone(await this.pending);
  }

  /** Called after a successful save, so the next read sees it at once. */
  set(data: T): void {
    this.generation += 1;
    this.pending = undefined;
    this.value = { data: structuredClone(data), until: this.now() + this.ttlMs };
  }

  /** Called when a save may or may not have been applied. */
  clear(): void {
    this.generation += 1;
    this.pending = undefined;
    this.value = undefined;
  }
}

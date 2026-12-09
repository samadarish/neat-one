import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import { templateFor, type FixtureKind } from './demo.js';

/**
 * Demo mode only: which sample panel answers for each provider. Kept here, in
 * memory, never in the store: a sample panel holds functions (its dated
 * price changes), and live mode has none. FixtureTransport reads it; the
 * services fill it when they seed or add a provider.
 */
export class DemoPanels {
  private readonly kinds = new Map<string, FixtureKind>();

  /** Sets the sample panel that answers for a provider. */
  register(id: string, kind: FixtureKind): void {
    this.kinds.set(id, kind);
  }

  /** The provider's sample panel: a plausible one of its platform when none was set. */
  kindFor(id: string, platform: Platform): FixtureKind {
    let kind = this.kinds.get(id);
    if (!kind) this.kinds.set(id, kind = templateFor(platform, id));
    return kind;
  }

  forget(id: string): void {
    this.kinds.delete(id);
  }
}

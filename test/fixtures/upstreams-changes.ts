import { expect } from 'vitest';
import type { AppliedChange, ChangeRequest } from '@kineticrouter/portal-contract/upstreams';
import { createChangeService, type ChangeScope, type ChangeServiceOptions } from '../../apps/bff/src/upstreams/changes';
import { createExecutor } from '../../apps/bff/src/upstreams/executor';
import { FakePanels } from '../../apps/bff/src/upstreams/fixtures/fake-panels';
import { FakeSub2Api } from '../../apps/bff/src/upstreams/fixtures/fake-sub2api';
import { FixtureRouteProber } from '../../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../../apps/bff/src/upstreams/fixtures/sites';
import type { HandlerRegistry, OwnWire } from '../../apps/bff/src/upstreams/ops';
import { OwnService } from '../../apps/bff/src/upstreams/own';
import { DemoOwnGateway } from '../../apps/bff/src/upstreams/own-gateway';
import { createOwnHandlers } from '../../apps/bff/src/upstreams/own-writer';
import { createKeyBox } from '../../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamStore } from '../../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../../apps/bff/src/upstreams/transport';

/**
 * The demo's parts with changes made the Stage 3 way, without HTTP: the
 * sample providers and their sample panels (the service's FakePanels), your
 * sample Sub2API as FakeSub2Api (the reads show what was written to it), the
 * real own.* and provider.* handlers, the executor and the change service.
 * Nothing here reaches a network, and nothing waits in real time.
 */
export async function changesWorld(now = Date.UTC(2026, 10, 30, 18), options: {
  runMode?: 'standard' | 'simple'; store?: UpstreamStore;
  /** Switches besides demo mode (UPSTREAMS_WRITE_KINDS, …). */
  settings?: Partial<ChangeServiceOptions['settings']>;
  holdProviders?: ChangeServiceOptions['holdProviders'];
  /** Your Sub2API's wire as the change service sees it (the fake itself when left out). */
  wrapOwn?: (fake: FakeSub2Api) => OwnWire;
} = {}) {
  let clock = now;
  const store = options.store ?? new MemoryUpstreamStore();
  const transport = new FixtureTransport(() => 0);
  // The sample panels on the world's clock (keys' expiries, log rows), answering at once.
  const panels = new FakePanels({ demo: transport.panels, now: () => clock, firstByteMs: () => 0, wait: async () => undefined });
  const service = new UpstreamService(store, transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { panels });
  await service.seed(now);
  const fake = new FakeSub2Api({ now: () => clock, ...(options.runMode ? { runMode: options.runMode } : {}) });
  const gateway = new DemoOwnGateway(fake);
  const own = new OwnService(service, () => 0, { gateway: () => gateway, demo: true, now: () => clock });
  await own.refresh(now, true);
  const handlers: HandlerRegistry = { ...createOwnHandlers(), ...service.providerHandlers({ wait: async () => undefined, now: () => clock, clock: () => clock }) };
  const executor = createExecutor({ store, handlers, keys: createKeyBox({ mode: 'demo' }), now: () => clock, wait: async () => undefined, setKeyChoice: (id, value) => own.setMadeKeyChoice(id, value) });
  const changes = createChangeService({
    store, executor, settings: { mode: 'demo', writes: false, writeAllow: [], ...options.settings }, providers: () => store.listProviders(), now: () => clock, tests: service.testHooks(),
    ...(options.holdProviders ? { holdProviders: options.holdProviders } : {}),
  });
  const ownWire = options.wrapOwn ? options.wrapOwn(fake) : fake;
  const scope: ChangeScope = { adminId: '1', adminName: 'Admin', own, wires: () => ({ own: ownWire, panel: id => service.panelWire(id) }) };
  let clicks = 0;
  const token = () => `click-${String(++clicks).padStart(12, '0')}`;
  const at = () => new Date(clock);

  /** Previews a change and applies exactly what was shown. */
  const apply = async (request: ChangeRequest): Promise<AppliedChange> => {
    const plan = await changes.plan(scope, request);
    expect(plan.blocked).toBeNull();
    return changes.apply(scope, { request, planHash: plan.hash!, clientToken: token() });
  };
  /** Previews an undo (or clean-up) and sends exactly what was shown. */
  const undo = async (id: string, confirm?: boolean): Promise<AppliedChange> => {
    const plan = await changes.undoPlan(scope, id);
    return changes.undo(scope, id, { planHash: plan.hash, clientToken: token(), ...(confirm ? { confirm } : {}) });
  };
  const platform = () => own.platform();
  const group = async (name: string) => (await own.margins(at())).groups.find(item => item.group.name === name)!;
  const row = async (name: string, model: string) => (await group(name)).rows.find(item => item.model === model)!;
  const account = async (name: string) => (await own.platform()).accounts.find(item => item.name === name);
  return {
    store, service, fake, panels, own, executor, changes, scope, apply, undo, token, platform, group, row, account,
    now: () => clock, tick: (ms: number) => { clock += ms; },
  };
}

export type ChangesWorld = Awaited<ReturnType<typeof changesWorld>>;

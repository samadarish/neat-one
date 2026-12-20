import type { Group, GroupModelCatalog, CatalogSnapshot } from '@kineticrouter/portal-contract';
import { resolveGroupProvider } from '@kineticrouter/platform-config/provider-resolution';

export function groupModelCatalog(groups: readonly Group[], snapshot: CatalogSnapshot): GroupModelCatalog {
  const byId = new Map(snapshot.groups.map(group => [group.id, group.models]));
  return {
    revision: snapshot.revision,
    groups: groups.map(group => ({
      groupId: group.id, provider: resolveGroupProvider(group),
      models: [...new Set(byId.get(group.id)?.filter(model => model.ready).map(model => model.id) ?? [])].sort(),
    })),
  };
}

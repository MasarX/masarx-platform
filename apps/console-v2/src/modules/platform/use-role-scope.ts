import { useIdentity } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { useCompleteResourceList } from '@/lib/queries';
import { isRoleUuid } from '@/lib/role-scope';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import type { HierarchyNodeRow } from '@/shell/TenantPicker';

// The picker includes the root node ID even for organization-wide selections.
// Only the server's canonical key distinguishes that root from a scoped request.
export function useRoleScope(organizationId: string | null | undefined) {
  const identity = useIdentity();
  const { t, locale } = useI18n();
  const source = useUrlSource();
  const tenant = identity.scope.tenant;
  const nodeId = tenant?.nodeId;
  const key = identity.currentScopeKey();
  const registry = useCompleteResourceList<HierarchyNodeRow>(
    'hierarchy_nodes',
    { sort: { key: 'label_en', dir: 'asc' } },
    { enabled: nodeId !== undefined },
  );
  const node = registry.data?.rows.find((row) => row.id === nodeId);
  const root = key === 'organization:' + organizationId;
  const valid =
    !!organizationId &&
    !identity.isPortalUser() &&
    !readUrlParam('scope_node_id', source) &&
    (!tenant ||
      (tenant.id === organizationId && (tenant.scopeKey === undefined || tenant.scopeKey === key))) &&
    (nodeId === undefined
      ? root
      : !registry.isError &&
        node?.is_active === true &&
        node.organization_id === organizationId &&
        (root
          ? node.node_type === 'org' && tenant?.scopeKey === key
          : isRoleUuid(nodeId) &&
            key === 'hierarchy:' + nodeId &&
            !!node.node_type &&
            !['platform', 'org'].includes(node.node_type)));
  const name = node ? (locale === 'ar' ? node.label_ar : node.label_en) : tenant?.label;
  const label = valid
    ? [
        t(root ? 'platformUsers.rolesTab.organizationScope' : 'platformUsers.rolesTab.nodeScope'),
        name || organizationId,
      ].join(' · ')
    : t('platformUsers.rolesTab.invalidScope');
  return {
    // Keyed surfaces discard captured dialog callbacks and evidence on scope changes.
    owner: JSON.stringify([identity.user.id, organizationId, key, nodeId, valid]),
    loading: registry.isLoading,
    valid,
    label,
    nodeId: valid && !root ? nodeId : undefined,
  };
}

export type RoleScope = ReturnType<typeof useRoleScope>;

import type { WorkflowScopeRef } from '@/lib/data-source/workflow-gaps';
import { useIdentity } from '@/lib/identity';

/** The level whose workflows are shown: the person's own, or the organization platform staff are working in. */
export function useWorkflowScope(): WorkflowScopeRef & { name: string | null } {
  const { currentScopeType, currentScopeId, scope } = useIdentity();
  const type = currentScopeType();
  const tenant = scope.tenant;
  if (type === 'client' || type === 'sender') {
    return { scopeType: type, scopeId: currentScopeId(), name: scope[type]?.label ?? null };
  }
  if (tenant?.id) return { scopeType: 'tenant', scopeId: tenant.id, name: tenant.label ?? null };
  return type === 'platform'
    ? { scopeType: 'global', scopeId: null, name: null }
    : { scopeType: 'tenant', scopeId: currentScopeId(), name: null };
}

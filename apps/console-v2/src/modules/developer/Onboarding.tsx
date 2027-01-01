import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { getSupabaseClient } from '@/lib/supabase';
import { startSignIn } from '@/lib/data-source/automation-marketplace';
import { DeveloperSetup } from '../../../../shared/developer-onboarding/Setup';
import { messages } from '../../../../shared/developer-onboarding/messages';
import type { Rpc } from '../../../../shared/developer-onboarding/contract';

const rpc: Rpc = async (name, args) => {
  const client = getSupabaseClient();
  if (!client) throw new Error('backend_unavailable');
  const { data, error } = await client.rpc(name, args);
  if (error) throw error;
  return data;
};

export function Onboarding() {
  const { locale } = useI18n();
  const identity = useIdentity();
  const allowed = useCapability(CAP.INTEGRATIONS_READ);
  const marketplace = useCapability(CAP.AUTOMATION_MARKETPLACE_READ);
  const actor = identity.user.id;
  const org = identity.currentTenantId();
  const type = identity.currentScopeType();
  const client = type === 'client' ? identity.currentScopeId() : null;
  if (!allowed || !actor || !org || !(type === 'tenant' || (type === 'client' && client)))
    return <StateView kind="denied" capability={CAP.INTEGRATIONS_READ} />;
  return (
    <div className="page">
      <PageHeader titlePlain={messages(locale).title} />
      <DeveloperSetup
        key={[actor, org, client].join('/')}
        actor={actor}
        scope={{ p_org: org, p_client: client }}
        rpc={rpc}
        locale={locale}
        authorize={startSignIn}
        studio="/integrations/plugin-studio"
        manage={marketplace ? '/integrations/automation?view=connections' : undefined}
      />
    </div>
  );
}

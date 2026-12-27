// support-tabs.tsx: switches Support cases between the cases and the customer change requests waiting in them.
import { CAP } from '@/lib/capabilities';
import { useT } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { QueueTabs } from '@/modules/operate/queue-ui';

export type SupportView = 'cases' | 'changes';

export const CHANGE_SOURCE = 'public_tracking';

export function useSupportView(): SupportView {
  return readUrlParam('view', useUrlSource()) === 'changes' ? 'changes' : 'cases';
}

function openView(view: SupportView): void {
  // A focused record or a result filter belongs to the view being left.
  window.history.pushState(
    null,
    '',
    `${window.location.pathname}${view === 'changes' ? '?view=changes' : ''}`,
  );
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function SupportTabs({ active }: { active: SupportView }) {
  const t = useT();
  const canReadChanges = useCapability(CAP.SHIPMENTS_READ);
  const waiting = useResourceList(
    'customer_shipment_changes',
    { filter: { request_source: CHANGE_SOURCE, request_outcome: 'pending_review' }, page_size: 1 },
    { enabled: canReadChanges },
  );
  if (!canReadChanges && active === 'cases') return null;
  return (
    <QueueTabs<SupportView>
      label={t('changeRequests.views')}
      active={active}
      onChange={openView}
      tabs={[
        { id: 'cases', label: t('changeRequests.casesTab') },
        { id: 'changes', label: t('changeRequests.tab'), count: waiting.data?.total },
      ]}
    />
  );
}

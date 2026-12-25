// How ready one organization is, shown on its record. The full list stays on Onboarding readiness.
import { Chip } from '@/components/Chip';
import { CAP } from '@/lib/capabilities';
import { useCapability } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { useOnboardingReadiness } from '@/lib/queries';
import { ReadinessAreaStates, ReadinessSummary } from './readiness-checklist';

export function OrganizationReadiness({ organizationId }: { organizationId: string }) {
  const { t } = useI18n();
  // The same permission as the Onboarding readiness screen.
  const canReadReadiness = useCapability(CAP.SETTINGS_READ);
  const query = useOnboardingReadiness('tenant', organizationId, canReadReadiness);
  if (!canReadReadiness) return null;
  return (
    <section
      aria-label={t('platformOrganizations.record.howReady')}
      data-testid="org-profile-readiness"
      style={{ padding: '0 4px 14px', display: 'grid', gap: 8 }}
    >
      <div className="section-eyebrow" style={{ margin: 0 }}>
        {t('platformOrganizations.record.howReady')}
      </div>
      {query.data ? (
        <>
          <div style={{ fontSize: 13, fontWeight: 600 }}>
            <ReadinessSummary data={query.data} />
          </div>
          <ReadinessAreaStates data={query.data} />
        </>
      ) : query.isError ? (
        <div role="alert">
          <Chip kind="warn" size="xs" label={t('platformOrganizations.record.readinessFailed')} />
        </div>
      ) : (
        <div className="state__hint" role="status">
          {t('platformOrganizations.record.readinessLoading')}
        </div>
      )}
    </section>
  );
}

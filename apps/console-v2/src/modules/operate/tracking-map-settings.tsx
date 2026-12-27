// tracking-map-settings.tsx: the "Map settings" panel. It shows which settings
// the map uses and where they come from, and turns pin grouping on or off by
// proposing a tenant change to `map_policy.clustering.enabled`.
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { LadderViz } from '@/components/LadderViz';
import { ScopePill } from '@/components/ScopePill';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { englishT, englishTCount, useI18n, type Translate } from '@/lib/i18n';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';
import { useProposeSettingsChange, useResolveSettings } from '@/lib/queries';
import type { Viewport } from './tracking-map-view';

export interface MapPolicyValue {
  clustering?: {
    enabled?: boolean;
    // Cloud key, then the older workspace seed key.
    grid_px?: number;
    grid?: number;
    min_count?: number;
    show_legend?: boolean;
  };
  tile_provider?: {
    url_template?: string;
    allowed_hosts?: string[];
    usage_tier?: string;
    cache_required?: boolean;
    same_origin_proxy_allowed?: boolean;
    attribution_label?: string;
    attribution_url?: string;
  };
  show_legend?: boolean;
  default_viewport?: Viewport;
  zoom_padding?: { lat?: number; lng?: number };
}

function settingRows(
  value: unknown,
  t: Translate,
  tCount: TranslateCount,
): Array<{ key: string; value: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .slice(0, 8)
    .map(([key, raw]) => ({ key, value: settingValue(raw, t, tCount) }));
}

export function operatorLabel(value: unknown, fallback: string, t: Translate = englishT): string {
  if (value == null || value === '') return fallback;
  if (String(value).trim().toLowerCase() === 'rto') return t('trackingMap.serviceReturn');
  return String(value)
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function settingValue(
  value: unknown,
  t: Translate = englishT,
  tCount: TranslateCount = englishTCount,
): string {
  if (value == null || value === '') return t('trackingMap.notSet');
  if (typeof value === 'boolean') return value ? t('trackingMap.enabled') : t('trackingMap.disabled');
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return operatorLabel(value, t('trackingMap.notSet'), t);
  if (typeof value === 'object') return formatPayloadCount(value, tCount);
  return String(value);
}

export function MapSettingsPanel({ tenantId }: { tenantId: string | null }) {
  const { t, tCount } = useI18n();
  const { data: policy } = useResolveSettings(
    'map_policy',
    tenantId ? { organization_id: tenantId } : undefined,
  );
  const proposeSettings = useProposeSettingsChange();
  const value = (policy?.value as MapPolicyValue | undefined) ?? {};
  const clustering = value.clustering ?? {};
  const enabled = clustering.enabled !== false;

  async function toggleClustering() {
    if (!tenantId) {
      pushToast(t('trackingMap.toast.selectTenant'), 'warn');
      return;
    }
    const nextEnabled = !enabled;
    try {
      await proposeSettings.mutateAsync({
        category: 'map_policy',
        scope: { tenant_id: tenantId },
        value: {
          ...value,
          clustering: {
            ...clustering,
            enabled: nextEnabled,
            grid_px: clustering.grid_px ?? clustering.grid ?? 0,
            min_count: clustering.min_count ?? 0,
          },
        },
        dryRun: false,
        justification: `Operator toggled clustering ${nextEnabled ? 'on' : 'off'} from /operate/tracking-map`,
      });
      pushToast(
        t(nextEnabled ? 'trackingMap.toast.clusteringEnabled' : 'trackingMap.toast.clusteringDisabled'),
        'good',
      );
    } catch {
      pushToast(t('trackingMap.toast.clusteringFailed'), 'danger');
    }
  }

  return (
    <div className="tracking-map-settings">
      <p className="state__hint">{t('trackingMap.policy.hint')}</p>
      <div className="tracking-map-settings__group">
        <div>
          <strong>{t('trackingMap.pills.category')}</strong>{' '}
          <Chip
            size="xs"
            kind={enabled ? 'good' : 'warn'}
            label={t(enabled ? 'trackingMap.enabled' : 'trackingMap.disabled')}
          />
          <p className="state__hint">{t('trackingMap.pills.hint')}</p>
        </div>
        <Button
          label={t(
            enabled ? 'trackingMap.actions.disableClustering' : 'trackingMap.actions.enableClustering',
          )}
          anyCapabilities={[CAP.SETTINGS_WRITE, CAP.SYSTEM_WRITE]}
          disabled={proposeSettings.isPending}
          onClick={() => void toggleClustering()}
        />
      </div>
      {policy ? (
        <div className="tracking-map-settings__source">
          <ScopePill
            scopeType={policy.resolved_from}
            scopeId={policy.resolved_from === 'tenant' ? (tenantId ?? '') : 'global'}
          />
          <Chip size="xs" kind="info" label={t('trackingMap.policy.applied')} />
        </div>
      ) : null}
      <LadderViz resolution={policy} />
      <h4 className="eyebrow">{t('trackingMap.policy.resolved')}</h4>
      <dl className="card tracking-map-settings__values">
        {settingRows(value, t, tCount).map((row) => (
          <div key={row.key}>
            <dt>
              <bdi>{operatorLabel(row.key, t('trackingMap.notSet'), t)}</bdi>
            </dt>
            <dd>
              <bdi>{row.value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

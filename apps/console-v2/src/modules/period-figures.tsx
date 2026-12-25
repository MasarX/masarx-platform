// period-figures.tsx — the operations figures of a period, shared by Home and Dispatch.
import { KPICard } from '@/components/KPICard';
import type { PeriodFigure } from '@/lib/api';
import { fill, useI18n } from '@/lib/i18n';

/** Display order. A figure this build does not know is left out. */
const FIGURES = [
  'shipments_created',
  'shipments_delivered',
  'delivery_problems',
  'runs_completed',
  'out_for_delivery_now',
  'runs_on_the_road_now',
];

export function PeriodFigureCards({ figures, range }: { figures: PeriodFigure[]; range?: string }) {
  const { t, fmtNumber } = useI18n();
  return FIGURES.flatMap((key) => {
    const figure = figures.find((row) => row.key === key);
    if (!figure) return [];
    const before =
      figure.previous == null
        ? t('dashboard.figure.now')
        : fill(t('dashboard.figure.before'), { count: fmtNumber(figure.previous) });
    return [
      <KPICard
        key={key}
        label={t(`dashboard.figure.${key}`)}
        value={fmtNumber(figure.value)}
        tone={key === 'delivery_problems' && figure.value > 0 ? 'warn' : 'neutral'}
        delta={range && figure.previous != null ? `${range} · ${before}` : before}
      />,
    ];
  });
}

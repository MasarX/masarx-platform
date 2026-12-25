import type { CSSProperties } from 'react';
import { Button } from '@/components/Button';
import { lookupRow } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useWorkflowWord } from '../_shared/words';
import { FLOW_ZOOM_MAX, FLOW_ZOOM_MIN, stepZoom, type FlowEdge, type FlowPoint } from './flow-layout';

const ARROW = 5;

function arrowHead(points: FlowPoint[]): string {
  const tip = points[points.length - 1]!;
  const before = points[points.length - 2] ?? tip;
  if (before.x === tip.x) {
    return `${tip.x - ARROW},${tip.y - ARROW} ${tip.x + ARROW},${tip.y - ARROW} ${tip.x},${tip.y}`;
  }
  const back = before.x < tip.x ? -ARROW : ARROW;
  return `${tip.x + back},${tip.y - ARROW} ${tip.x + back},${tip.y + ARROW} ${tip.x},${tip.y}`;
}

export function FlowEdges({ edges, width, height }: { edges: FlowEdge[]; width: number; height: number }) {
  const { locale } = useI18n();
  const word = useWorkflowWord();
  const branchName = (kind: string) =>
    (locale === 'en'
      ? (lookupRow('workflow_branch_kind', kind)?.metadata?.label as string | undefined)
      : null) ??
    word('workflow_branch_kind', kind) ??
    kind;
  return (
    <svg className="wf-edges" style={{ top: 0, left: 0 }} width={width} height={height} aria-hidden="true">
      {edges.map(({ id, kind, points, label }) => (
        <g key={id}>
          <polyline
            points={points.map((point) => `${point.x},${point.y}`).join(' ')}
            className={`wf-edge wf-edge--${kind}`}
            fill="none"
          />
          <polygon points={arrowHead(points)} className={`wf-edge-arrow wf-edge-arrow--${kind}`} />
          {kind === 'main' ? null : (
            <>
              <rect
                x={label.x - 24}
                y={label.y - 7}
                width={48}
                height={14}
                rx={7}
                className={`wf-edge-label-bg wf-edge-label-bg--${kind}`}
              />
              <text
                x={label.x}
                y={label.y + 3}
                className={`wf-edge-label wf-edge-label--${kind}`}
                textAnchor="middle"
              >
                {branchName(kind)}
              </text>
            </>
          )}
        </g>
      ))}
    </svg>
  );
}

const ZOOM_BAR: CSSProperties = {
  position: 'sticky',
  bottom: '12px',
  marginTop: '-48px',
  insetInlineStart: '12px',
  marginInlineStart: '12px',
  width: 'max-content',
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  padding: '4px',
  background: 'var(--paper)',
  border: '1px solid var(--line)',
  borderRadius: 'var(--r-3)',
  zIndex: 3,
};

export function FlowZoom({
  zoom,
  onZoom,
  onFit,
}: {
  zoom: number;
  onZoom: (zoom: number) => void;
  onFit: () => void;
}) {
  const { t, fmtNumber } = useI18n();
  return (
    <div role="group" aria-label={t('workflowTemplates.zoom.label')} style={ZOOM_BAR}>
      <Button
        label="−"
        ariaLabel={t('workflowTemplates.zoom.out')}
        kind="ghost"
        disabled={zoom <= FLOW_ZOOM_MIN}
        onClick={() => onZoom(stepZoom(zoom, -1))}
      />
      <bdi role="status" style={{ minWidth: '44px', textAlign: 'center' }}>
        {fmtNumber(zoom, { style: 'percent' })}
      </bdi>
      <Button
        label="+"
        ariaLabel={t('workflowTemplates.zoom.in')}
        kind="ghost"
        disabled={zoom >= FLOW_ZOOM_MAX}
        onClick={() => onZoom(stepZoom(zoom, 1))}
      />
      <Button label={t('workflowTemplates.zoom.fit')} kind="ghost" onClick={onFit} />
    </div>
  );
}

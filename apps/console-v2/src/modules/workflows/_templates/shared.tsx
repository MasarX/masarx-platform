// Row shapes and small labels shared by the Template studio and the panels it loads on demand.
import { useCallback, type ReactNode } from 'react';
import { useI18n, type Translate } from '@/lib/i18n';
import type { WorkflowWord } from '../_shared/words';

// Scope the catalog area once: repeating the full key path on every call pushed this chunk past its bundle budget.
export function useTemplatesT(): Translate {
  const { t } = useI18n();
  return useCallback<Translate>((key, fallback) => t(`workflowTemplates.${key}`, fallback), [t]);
}

// Cycle E (Workflows P2 #7) — canvas layout budget shape used by Canvas
// + InspectorTab consumers. Resolved canonically through
// `useResolveSettings('ui_presentation_policy').workflow_canvas_layout`.
// Strict no-fallback: when the canonical row is absent the consumer
// renders a danger StateView (no silent FE-literal default).
export interface WorkflowCanvasLayout {
  node_w: number;
  node_h: number;
  col_gap: number;
  row_gap: number;
  test_trace_max_width: number;
  test_trace_divisor: number;
  test_trace_default_height_px: number;
  // W70 (Workflows Cycle F-R-10 P2-2) — canvas SVG bbox budget. Replaces
  // the inline `+ 60` (right-edge gutter on the rightmost node) and
  // `: 400` (zero-state canvas width) literals in `Canvas#maxX`.
  workflow_canvas_node_right_gutter_px: number;
  workflow_canvas_empty_width_px: number;
}

// Wave 10 schema-drift close-out (W10-6) + W16-3 verification + W19-3 cascade
// closure — see __audit__/SCHEMA-DRIFT/WORKFLOWS.md (§§ 1, 2, 3, 6 + W10-6 /
// W16-3 / W19-3 closure notes).
//
// W19-3 cascade closure status (2026-04-27): all 5 W10-6-deferred cascade
// items in templates.tsx scope have been re-verified against canonical
// SSOT and explicitly annotated either as `// SSOT: projection` (joined or
// computed at the BE) or `// SSOT: display alias` (FE-fabricated for UX),
// with the production-swap path documented inline. The drops and renames
// remain deferred until the RPC contract switch lands; the row shapes here
// are stable production-target projections, not fictional drift.
//
// W19-3 cascade items closed (templates.tsx scope):
//   1. WorkflowTemplate.template_id   — display alias (FE-fabricated TPL-* code)
//   2. WorkflowTemplate.trigger       — projection (workflow_bindings_registry.entrypoint_type)
//   3. WorkflowTemplate.versions      — projection (workflow_templates version history)
//   4. WorkflowTemplateStep.{icon,sub,label,error_path,manual_path}
//                                     — projection (metadata.* + condition_jsonlogic branches)
//   5. RecentEvent.matched_template   — projection (webhook_rules → workflow_templates join)
//
// Drops applied (W10-6, kept):
//   - WorkflowTemplate.author       — never displayed; resolve via users join when needed
//   - WorkflowTemplate.updated_at   — never displayed; canonical has published_at
// Drops deferred (consumer cascade > W10/W19 scope; promotion to canonical
// column names lands with the RPC-contract switch):
//   - WorkflowTemplate.template_id  — used as display label across studio UI
//   - WorkflowTemplate.trigger      — used in studio search/filter + composer
//   - WorkflowTemplate.versions     — used by version menu + diff modal
//   - WorkflowTemplateStep.icon/sub/label/error_path/manual_path — display-only
//   - WorkflowRun.run_id            — used as primary display + tested
//   - WorkflowRun.duration_ms       — used in Gantt + history rows
//   - RecentEvent.matched_template  — used by trigger composer match indicator
// Renames deferred (consumer cascade + seed update > W10/W19 scope):
//   - WorkflowRun.status            -> workflow_status (RPC contract switch only)
//   - WorkflowRun.template_id       -> workflow_template_id (RPC contract switch)
//   - WorkflowTemplateStep.op       -> operation_name
//   - RecentEvent.event             -> event_type
//   - RecentEvent.received_at       -> occurred_at
export interface WorkflowTemplateStep extends Record<string, unknown> {
  id: string; // SSOT: workflow_template_steps.id
  workflow_template_id?: string; // SSOT: workflow_template_steps.workflow_template_id
  sequence_order?: number; // SSOT: workflow_template_steps.sequence_order
  kind: string; // SSOT: projection — metadata.kind
  label: string; // SSOT: projection — metadata.label
  sub?: string; // SSOT: projection — metadata.sub
  op?: string; // SSOT: workflow_template_steps.operation_name (RENAME deferred — heavy consumer cascade)
  icon?: string; // SSOT: projection — metadata.icon (display-only)
  branch?: string; // SSOT: projection — derived from condition_jsonlogic + next_operation_name
  error_path?: string; // SSOT: projection — computed via condition_jsonlogic error branch
  manual_path?: string; // SSOT: workflow_template_steps.manual_action_required (RENAME deferred — semantics differ)
  condition_jsonlogic?: Record<string, unknown> | null; // SSOT: workflow_template_steps.condition_jsonlogic
  metadata?: Record<string, unknown> | null; // SSOT: workflow_template_steps.metadata
}

export interface WorkflowTemplate extends Record<string, unknown> {
  id: string; // SSOT: workflow_templates.id
  template_id: string; // SSOT: display alias (FE-fabricated TPL-* code; not on canonical schema)
  name: string; // SSOT: workflow_templates.name
  version: string; // SSOT: workflow_templates.version (canonical: integer)
  status: string; // SSOT: workflow_templates.status
  trigger: string; // SSOT: projection — workflow_bindings_registry.entrypoint_type or webhook_rules
  // W10-6: dropped `author` and `updated_at` — never displayed in studio UI.
  versions?: string[]; // SSOT: projection — historical version list
  steps?: WorkflowTemplateStep[]; // SSOT: projection — workflow_template_steps[] joined separately
}

export interface RecentEvent extends Record<string, unknown> {
  id: string; // SSOT: domain_events.id
  event: string; // SSOT: domain_events.event_type (RENAME deferred — RPC contract switch)
  received_at: string; // SSOT: domain_events.occurred_at (RENAME deferred — RPC contract switch)
  payload: Record<string, unknown>; // SSOT: domain_events.payload
  matched_template?: string; // SSOT: projection — computed via webhook_rules -> workflow_templates join
}

export function compactReferenceText(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value) return '—';
  return value.length > 14 ? `${value.slice(0, 8)}...${value.slice(-4)}` : value;
}

export function compactReference(raw: unknown): ReactNode {
  const value = String(raw ?? '').trim();
  if (!value) return '—';
  return (
    <span className="mono" title={value}>
      {compactReferenceText(value)}
    </span>
  );
}

export function displayWorkflowEventLabel(value: unknown, word: WorkflowWord): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  return word('workflow_binding_event', raw) ?? titleFromToken(raw) ?? compactReferenceText(raw);
}

export function missingSetupLabel(label: string, raw: unknown): string {
  const value = compactReferenceText(raw);
  return value === '—' ? label : `${label} (${value})`;
}

export function titleFromToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const words = value
    .replace(/[_./:-]+/g, ' ')
    .replace(/\bv\d+\b/gi, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return undefined;
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}

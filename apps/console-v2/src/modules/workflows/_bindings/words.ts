import { humanizeToken } from '@/lib/display-text';
import type { Translate } from '@/lib/i18n';
import { NULLARY_OPS, fromLegacyFlat, type ConditionNode } from './condition-model';

const AREA_BY_ROOT: Record<string, 'orders' | 'delivery' | 'planning'> = {
  webhook: 'orders',
  order: 'orders',
  orders: 'orders',
  shipment: 'orders',
  shipments: 'orders',
  dispatch: 'delivery',
  task: 'delivery',
  route_run: 'delivery',
  driver: 'delivery',
  shift: 'delivery',
  route_plan: 'planning',
  route_plans: 'planning',
  warehouse: 'planning',
};
const AREAS = ['orders', 'delivery', 'planning', 'other'] as const;
export type BindingArea = (typeof AREAS)[number];

/** The part of the business an event belongs to. */
export function bindingArea(event: string): BindingArea {
  return AREA_BY_ROOT[event.split('.')[0] ?? ''] ?? 'other';
}

export function byArea(
  a: { event: string; priority: number },
  b: { event: string; priority: number },
): number {
  return (
    AREAS.indexOf(bindingArea(a.event)) - AREAS.indexOf(bindingArea(b.event)) ||
    a.event.localeCompare(b.event) ||
    b.priority - a.priority
  );
}

function nodeWords(node: ConditionNode, t: Translate): string {
  if (node.kind === 'leaf') {
    const field = humanizeToken(node.field.replace(/^payload\./, ''));
    const operator = t(`workflowBindings.operators.${node.op}`);
    return NULLARY_OPS.includes(node.op) ? `${field} ${operator}` : `${field} ${operator} ${node.value}`;
  }
  if (!node.children.length) return t('workflowBindings.rules.always');
  if (node.combinator === 'not') {
    return `${t('workflowBindings.rules.not')} (${nodeWords(node.children[0]!, t)})`;
  }
  const join = ` ${t(`workflowBindings.rules.${node.combinator}`)} `;
  return node.children
    .map((child) => (child.kind === 'leaf' ? nodeWords(child, t) : `(${nodeWords(child, t)})`))
    .join(join);
}

/** A saved condition in words, such as "Sender is acme and Weight is under 30". */
export function conditionWords(condition: Record<string, unknown> | null | undefined, t: Translate): string {
  if (!condition || !Object.keys(condition).length) return t('workflowBindings.rules.always');
  if ('jsonlogic' in condition) return t('workflowBindings.rules.custom');
  return nodeWords(fromLegacyFlat(condition), t);
}

export { nodeWords };

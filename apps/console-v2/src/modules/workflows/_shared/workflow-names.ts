import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { fill, type Translate } from '@/lib/i18n';

const CODE = /^[a-z0-9]+([_.-]+[a-z0-9]+)+$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function titleWords(value: string): string {
  return humanizeToken(value).replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function known(t: Translate, group: string, value: string): string | null {
  return catalogLabel(t, `workflowGaps.${group}`, value);
}

/** A business action, such as "Recipient changes a shipment". */
export function businessActionName(
  key: unknown,
  t: Translate,
  locale: string,
  label?: string | null,
): string {
  const raw = String(key ?? '').trim();
  return (
    known(t, 'eventName', raw) ??
    (locale === 'en' ? label || humanizeToken(raw) : t('workflowGaps.otherEvent'))
  );
}

/** A step of a business action, such as "review requested". */
export function businessStageName(key: unknown, t: Translate, locale: string, label?: string | null): string {
  const raw = String(key ?? '').trim();
  return (
    known(t, 'stageName', raw) ??
    (locale === 'en' ? label || humanizeToken(raw) : t('workflowGaps.otherStage'))
  );
}

/** A workflow's name. Names people typed stay as typed; saved codes become words. Copies made for one
 *  organization carry its id and built-in workflows carry a version: the id never belongs in the name. */
export function workflowName(value: unknown, t: Translate, locale: string): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  if (UUID.test(raw)) return t('workflowGaps.unnamed');
  const base = raw.replace(/__(tenant|client|sender)__[0-9a-f]+$/, '');
  const [root, event, stage] = base.split('.');
  if (root === 'workflow_binding' && event) {
    if (locale === 'en') return stage ? `${titleWords(event)} - ${titleWords(stage)}` : titleWords(event);
    const name = businessActionName(event, t, locale);
    return stage
      ? fill(t('workflowGaps.eventStage'), { event: name, stage: businessStageName(stage, t, locale) })
      : name;
  }
  if (!CODE.test(base)) return base;
  const versioned = /^(.+)_v(\d+)$/.exec(base);
  const name = known(t, 'workflowName', versioned?.[1] ?? base) ?? humanizeToken(versioned?.[1] ?? base);
  return versioned && Number(versioned[2]) > 1
    ? fill(t('workflowGaps.version'), { name, version: versioned[2]! })
    : name;
}

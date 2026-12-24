// _names.ts: plain words for the codes stored in events, audit rows and traces.
//
// Known codes come from the `insightsNames` catalog. An unknown code reads as
// words in English and as a generic Arabic label in Arabic; callers show the
// stored code next to the label, so nothing is hidden.
import {
  catalogLabel,
  decisionCategoryLabel,
  decisionResourceLabel,
} from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { fill, type Translate } from '@/lib/i18n';

const ROOT = 'insightsNames';

function known(t: Translate, group: string, value: unknown): string | null {
  return catalogLabel(t, `${ROOT}.${group}`, value);
}

function unknownLabel(value: unknown, fallback: string, locale: string): string {
  return locale === 'en' ? humanizeToken(value, fallback) : fallback;
}

/** "route_run" or "route_runs" becomes "Route run"; null when the catalog has no name. */
function knownResource(value: string, t: Translate): string | null {
  const singular = value.endsWith('ies')
    ? `${value.slice(0, -3)}y`
    : value.endsWith('ches')
      ? value.slice(0, -2)
      : value.replace(/s$/, '');
  for (const candidate of [value, singular]) {
    const label = decisionResourceLabel(candidate, t) ?? known(t, 'resource', candidate);
    if (label) return label;
  }
  return null;
}

export function resourceName(value: unknown, t: Translate, locale: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return t(`${ROOT}.otherRecord`);
  return knownResource(raw, t) ?? unknownLabel(raw, t(`${ROOT}.otherRecord`), locale);
}

/** "shipment.created" becomes "Shipment created". */
export function eventName(value: unknown, t: Translate, locale: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const other = t(`${ROOT}.otherEvent`);
  if (!raw) return other;
  const whole = known(t, 'event', raw);
  if (whole) return whole;
  const dot = raw.lastIndexOf('.');
  if (dot > 0) {
    const resource = knownResource(raw.slice(0, dot), t);
    const action = known(t, 'action', raw.slice(dot + 1));
    if (resource && action) return fill(t(`${ROOT}.eventPattern`), { resource, action });
  }
  return unknownLabel(raw, other, locale);
}

/** A step in an activity: an event name, or the decision category it came from. */
export function stepName(value: unknown, t: Translate, locale: string): string {
  return known(t, 'event', value) ?? decisionCategoryLabel(value, t) ?? eventName(value, t, locale);
}

export function uiEventName(value: unknown, t: Translate, locale: string): string {
  return known(t, 'uiEvent', value) ?? eventName(value, t, locale);
}

/** The app's name, or the stored code when the catalog has none. */
export function appName(value: unknown, t: Translate): string {
  return known(t, 'app', value) ?? String(value ?? '');
}

export function sourceName(value: unknown, t: Translate, locale: string): string {
  return known(t, 'source', value) ?? unknownLabel(value, t(`${ROOT}.source.other`), locale);
}

export function statusName(value: unknown, t: Translate, locale: string): string {
  return known(t, 'status', value) ?? unknownLabel(value, t(`${ROOT}.status.other`), locale);
}

/** A stored column's name. Arabic keeps an unknown column's code, so wrap the result in `<bdi>`. */
export function fieldName(value: string, t: Translate, locale: string): string {
  return known(t, 'field', value) ?? (locale === 'en' ? humanizeToken(value, value) : value);
}

/** A setting's name. Arabic keeps an unknown setting's code, so wrap the result in `<bdi>`. */
export function settingName(value: unknown, t: Translate, locale: string): string {
  const raw = String(value ?? '');
  return known(t, 'setting', raw) ?? (locale === 'en' ? humanizeToken(raw, raw) : raw);
}

/** An outcome or action code in words. Arabic keeps an unknown code as stored. */
export function actionName(value: unknown, t: Translate, locale: string): string {
  const raw = String(value ?? '');
  return locale === 'en' ? humanizeToken(raw, raw) : (known(t, 'action', raw) ?? raw);
}

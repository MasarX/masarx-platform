// event-rule-policy.ts: which workflow starts for a recorded event, from `domain_event_policy`.
import { asRecord, type RuleRecord } from './integration-rules';
import { workflowRef } from './intake-policy';

export interface EventRule extends Record<string, unknown> {
  id: string;
  event_type: string;
  workflow: string;
}

/** Event names are matched in lower case: letters, digits, dots, dashes and underscores. */
export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)*$/;

function eventMap(value: RuleRecord): RuleRecord {
  if ('events' in value) return asRecord(value.events);
  // Older settings hold the map without the `events` wrapper.
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'version'));
}

function entryRef(entry: unknown): string {
  const id = asRecord(entry).workflow_template_id;
  return typeof id === 'string' && id.trim() ? id.trim() : workflowRef(entry);
}

export function readEventRules(value: RuleRecord): EventRule[] {
  return Object.entries(eventMap(value))
    .map(([event_type, entry]) => ({ id: event_type, event_type, workflow: entryRef(entry) }))
    .sort((a, b) => a.event_type.localeCompare(b.event_type));
}

function withMap(value: RuleRecord, map: RuleRecord): RuleRecord {
  if ('events' in value) return { ...value, events: map };
  return { ...(value.version == null ? {} : { version: value.version }), events: map };
}

/** Keeps everything else on the entry, such as the extra details passed to the workflow. */
export function setEventRule(value: RuleRecord, eventType: string, workflowId: string): RuleRecord {
  const map = eventMap(value);
  return withMap(value, {
    ...map,
    [eventType]: { ...asRecord(map[eventType]), workflow_template_id: workflowId },
  });
}

export function removeEventRule(value: RuleRecord, eventType: string): RuleRecord {
  const map = { ...eventMap(value) };
  delete map[eventType];
  return withMap(value, map);
}

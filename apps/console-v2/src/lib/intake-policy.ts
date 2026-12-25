// intake-policy.ts: the parts of `webhook_ingest_policy` that `workflow_intake_webhook_core_v1` acts on.
import { asRecord, asText, HiddenValueError, type RuleRecord } from './integration-rules';

export const ACK_MODES = ['accepted_async', 'synchronous_success'] as const;
export type AckMode = (typeof ACK_MODES)[number];

/** The server always runs its own workflow for these, so they are shown and not offered as a choice. */
export const FIXED_INTENTS = ['shipment.delete', 'shipment.reschedule'];
export const CREATE_INTENT = 'shipment.create';

// The request header that names a repeated delivery when the policy names none.
const DEFAULT_ID_HEADER = 'Idempotency-Key';

export interface IntakePolicyForm {
  ackMode: AckMode;
  idHeader: string;
  idPath: string;
  /** Workflow for requests without one of their own. */
  defaultWorkflow: string;
  workflows: Record<string, string>;
}

/** The workflow a policy entry points to: its id, or its name on older entries. */
export function workflowRef(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  const record = asRecord(entry);
  return asText(record.template_id) || asText(record.template_name);
}

export function readIntakePolicy(value: RuleRecord): IntakePolicyForm {
  const idempotency = asRecord(asRecord(value.validation).idempotency);
  const workflow = asRecord(value.workflow);
  const intents = asRecord(workflow.templates_by_intent);
  return {
    ackMode: asRecord(value.ack).mode === 'synchronous_success' ? 'synchronous_success' : 'accepted_async',
    // What intake uses when the policy leaves these out.
    idHeader: asText(idempotency.header) || DEFAULT_ID_HEADER,
    idPath: asText(idempotency.body_path) || 'event.id',
    defaultWorkflow: workflowRef(workflow),
    workflows: {
      [CREATE_INTENT]: '',
      ...Object.fromEntries(Object.entries(intents).map(([intent, entry]) => [intent, workflowRef(entry)])),
    },
  };
}

export type WorkflowTarget = { id: string; name?: string | null };

/** Puts only the edited answers into the stored policy, so everything else stays as it was. */
export function writeIntakePolicy(
  current: RuleRecord,
  initial: IntakePolicyForm,
  next: IntakePolicyForm,
  find: (ref: string) => WorkflowTarget | undefined,
): RuleRecord {
  const value: RuleRecord = { ...current };
  const target = (ref: string) => {
    const row = find(ref);
    if (!row) throw new Error('The chosen workflow is no longer available.');
    return { template_id: row.id, ...(row.name ? { template_name: row.name } : {}) };
  };
  if (value.version == null) value.version = 1;
  const ack = asRecord(current.ack);
  if (next.ackMode !== initial.ackMode || !ack.mode) {
    // A fixed status code belongs to the old answer.
    const rest = { ...ack };
    delete rest.status_code;
    value.ack = { ...rest, mode: next.ackMode };
  }
  if (next.idHeader !== initial.idHeader || next.idPath !== initial.idPath) {
    const validation = asRecord(current.validation);
    value.validation = {
      ...validation,
      idempotency: { ...asRecord(validation.idempotency), header: next.idHeader, body_path: next.idPath },
    };
  }
  let workflow: RuleRecord | null = null;
  const editable = () => (workflow ??= { ...asRecord(current.workflow) });
  if (next.defaultWorkflow !== initial.defaultWorkflow && next.defaultWorkflow) {
    Object.assign(editable(), target(next.defaultWorkflow));
  }
  for (const [intent, ref] of Object.entries(next.workflows)) {
    if (!ref || ref === (initial.workflows[intent] ?? '')) continue;
    const entry = editable();
    entry.templates_by_intent = { ...asRecord(entry.templates_by_intent), [intent]: target(ref) };
  }
  if (workflow) value.workflow = workflow;
  return value;
}

export function hidesSignatureCheck(value: RuleRecord): boolean {
  return asRecord(value.validation).hmac === 'REDACTED';
}

export interface SignatureState {
  hmac_enabled?: boolean | null;
  hmac_auth_config_id?: string | null;
  hmac_header?: string | null;
  hmac_algorithm?: string | null;
  hmac_signature_encoding?: string | null;
}

/**
 * The read hides the whole signature block. The source directory returns the same block field by
 * field, so it is put back from there; a save must never switch signature checks off by accident.
 * The directory knows only the source's own block, so an inherited hidden one cannot be put back.
 */
export function restoreSignatureCheck(
  value: RuleRecord,
  source: SignatureState | null,
  isOwn: boolean,
): RuleRecord {
  if (!hidesSignatureCheck(value)) return value;
  const validation = asRecord(value.validation);
  if (!isOwn || !source || typeof source.hmac_enabled !== 'boolean') throw new HiddenValueError();
  if (source.hmac_enabled && !source.hmac_auth_config_id) throw new HiddenValueError();
  const hmac: RuleRecord = { enabled: source.hmac_enabled };
  if (source.hmac_auth_config_id) hmac.auth_config_id = source.hmac_auth_config_id;
  if (source.hmac_header) hmac.header = source.hmac_header;
  if (source.hmac_algorithm) hmac.algorithm = source.hmac_algorithm;
  if (source.hmac_signature_encoding) hmac.signature_encoding = source.hmac_signature_encoding;
  return { ...value, validation: { ...validation, hmac } };
}

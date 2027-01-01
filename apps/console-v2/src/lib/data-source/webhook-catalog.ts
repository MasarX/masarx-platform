import { normalizeWebhookCatalogSearch, type WebhookCircuitState } from '@masarx/api/webhook-catalog';
import { redactJsonForOperator, redactSensitiveText } from '../operator-redaction';
import { rpc } from '../supabase';

type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new Error('Invalid webhook catalog response');
}

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : invalid();
}

function version(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}

export const schemaLimit = 200;
export const destinationPageSize = 50;

export async function searchWebhookSchemas(query: string) {
  const rows = await rpc('search_webhook_event_schemas_v1', {
    p_query: normalizeWebhookCatalogSearch(query),
    p_limit: schemaLimit,
  });
  if (!Array.isArray(rows)) invalid();
  return rows.map((row: unknown) => {
    if (!object(row) || !object(row.sample_payload) || !object(row.schema)) invalid();
    const sample = redactJsonForOperator(row.sample_payload);
    return {
      id: text(row.id),
      event: text(row.event_key),
      version: version(row.version),
      title: { en: text(row.title_en), ar: text(row.title_ar) },
      schema: redactJsonForOperator(row.schema),
      sample,
      // Never send secrets or silently submit a modified example.
      safe: JSON.stringify(sample) === JSON.stringify(row.sample_payload),
    };
  });
}

export type WebhookSchema = Awaited<ReturnType<typeof searchWebhookSchemas>>[number];

export async function listWebhookDestinations(
  organization: string,
  client: string | null,
  event: string,
  after: string | null,
) {
  const rows = await rpc('list_webhook_catalog_destinations_v1', {
    p_organization_id: organization,
    p_client_id: client,
    p_event_key: event,
    p_after: after,
    p_limit: destinationPageSize + 1,
  });
  if (!Array.isArray(rows)) invalid();
  return rows.map((row: unknown) => {
    if (!object(row) || typeof row.enabled !== 'boolean' || (client !== null && row.client_id !== client))
      invalid();
    const circuit: WebhookCircuitState | null =
      row.circuit_state === 'closed' || row.circuit_state === 'half_open' || row.circuit_state === 'disabled'
        ? row.circuit_state
        : null;
    const subscribed = row.subscription_enabled;
    if (subscribed !== null && typeof subscribed !== 'boolean') invalid();
    return {
      id: text(row.destination_id),
      client: text(row.client_id),
      name: redactSensitiveText(text(row.name)),
      enabled: row.enabled,
      circuit,
      subscribed,
      version: subscribed === null ? null : version(row.schema_version),
    };
  });
}

export async function submitWebhookSample(destination: string, schema: WebhookSchema, key: string) {
  if (!schema.safe) invalid();
  const result = await rpc('send_webhook_test_event_v1', {
    p_destination_id: destination,
    p_event_key: schema.event,
    p_expected_schema_version: schema.version,
    p_payload: schema.sample,
    p_idempotency_key: key,
  });
  if (!object(result) || typeof result.deduplicated !== 'boolean') invalid();
  return { id: text(result.id), call: text(result.outbound_call_id), duplicate: result.deduplicated };
}

// The fields of a request type come from its own schema on the server, so a new type needs no new screen.
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { parseNumber, rec, splitList, str, type Rec } from './records';

export type FieldKind =
  'text' | 'long' | 'number' | 'integer' | 'date' | 'datetime' | 'choice' | 'check' | 'list';
export interface SchemaField {
  key: string;
  schema: Rec;
  kind: FieldKind;
  required: boolean;
}
export type FieldError =
  'required' | 'number' | 'integer' | 'min' | 'max' | 'short' | 'pattern' | 'date' | 'order';

const typeOf = (schema: Rec) =>
  Array.isArray(schema.type) ? str(schema.type.find((entry) => entry !== 'null')) : str(schema.type);

export function choicesOf(schema: Rec): { value: string; raw: unknown; label: string }[] {
  const labels = rec(rec(schema['x-ui']).enum_labels);
  const options = [schema.oneOf, schema.anyOf]
    .flatMap((entry) => (Array.isArray(entry) ? entry.map(rec) : []))
    .filter((entry) => entry.const !== undefined);
  const values = Array.isArray(schema.enum) ? schema.enum : options.map((entry) => entry.const);
  return values
    .filter((raw) => raw !== null && raw !== '')
    .map((raw) => ({
      value: String(raw),
      raw,
      label: str(labels[String(raw)]) || str(options.find((entry) => entry.const === raw)?.title),
    }));
}

function kindOf(key: string, schema: Rec): FieldKind | null {
  if (choicesOf(schema).length) return 'choice';
  switch (typeOf(schema)) {
    case 'boolean':
      return 'check';
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'array':
      return typeOf(rec(schema.items)) === 'string' ? 'list' : null;
    case 'object':
      return null;
    default:
      if (schema.format === 'date') return 'date';
      if (schema.format === 'date-time') return 'datetime';
      return key === 'notes' || Number(schema.maxLength) > 200 ? 'long' : 'text';
  }
}

/** Required fields first in the order the type lists them, long text last. */
export function schemaFields(input: unknown): SchemaField[] {
  const schema = rec(input);
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const rank = (field: SchemaField) =>
    field.kind === 'long' ? 1000 : field.required ? required.indexOf(field.key) : 500;
  return Object.entries(rec(schema.properties))
    .flatMap(([key, value]) => {
      const kind = kindOf(key, rec(value));
      return kind ? [{ key, schema: rec(value), kind, required: required.includes(key) }] : [];
    })
    .sort((a, b) => rank(a) - rank(b));
}

export function startValues(fields: SchemaField[]): Record<string, string | boolean> {
  return Object.fromEntries(
    fields
      .filter(({ schema }) => schema.default !== undefined)
      .map(({ key, kind, schema }) => [
        key,
        kind === 'check'
          ? Boolean(schema.default)
          : Array.isArray(schema.default)
            ? schema.default.join(', ')
            : String(schema.default),
      ]),
  );
}

function read(field: SchemaField, input: unknown, timeZone: string): { value?: unknown; error?: FieldError } {
  const { kind, schema, required } = field;
  if (kind === 'check') return { value: input === undefined && !required ? undefined : Boolean(input) };
  const text = str(input);
  if (!text) return required ? { error: 'required' } : {};
  switch (kind) {
    case 'number':
    case 'integer': {
      const value = parseNumber(text);
      if (value === null) return { error: 'number' };
      if (kind === 'integer' && !Number.isInteger(value)) return { error: 'integer' };
      if (typeof schema.minimum === 'number' && value < schema.minimum) return { error: 'min' };
      if (typeof schema.maximum === 'number' && value > schema.maximum) return { error: 'max' };
      return { value };
    }
    case 'datetime': {
      const value = zonedDateTimeInputToUtc(text, timeZone);
      return value ? { value } : { error: 'date' };
    }
    case 'date':
      return Number.isNaN(Date.parse(text)) ? { error: 'date' } : { value: text };
    case 'choice':
      return { value: choicesOf(schema).find((choice) => choice.value === text)?.raw ?? text };
    case 'list': {
      const value = splitList(text);
      return value.length || !required ? { value } : { error: 'required' };
    }
    default:
      if (typeof schema.minLength === 'number' && text.length < schema.minLength) return { error: 'short' };
      if (typeof schema.pattern === 'string') {
        try {
          if (!new RegExp(schema.pattern, 'u').test(text)) return { error: 'pattern' };
        } catch {
          // A pattern this browser cannot read is left to the server.
        }
      }
      return { value: text };
  }
}

/** What was typed, as the request type expects it, or the first problem of each field. */
export function readDetails(
  fields: SchemaField[],
  values: Record<string, unknown>,
  timeZone: string,
): { details: Rec; errors: Record<string, FieldError> } {
  const details: Rec = {};
  const errors: Record<string, FieldError> = {};
  for (const field of fields) {
    const { value, error } = read(field, values[field.key], timeZone);
    if (error) errors[field.key] = error;
    else if (value !== undefined) details[field.key] = value;
  }
  const { starts_at: start, ends_at: end } = details;
  if (typeof start === 'string' && typeof end === 'string' && Date.parse(end) <= Date.parse(start)) {
    errors.ends_at = 'order';
  }
  return { details, errors };
}

// record-edit.tsx: the edit form of a record's side panel. Sends only the fields that changed.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { isTechnicalOperatorMessage } from '@/components/operatorMessages';
import { pushToast } from '@/components/toastStore';
import { getLookups, getReadRegistry } from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import {
  calendarDateInstant,
  dateInputValueInZone,
  dateTimeInputValueInZone,
  zonedDateTimeInputToUtc,
} from '@/lib/date-input';
import { useI18n, type Translate } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useFilterValues, useRecords, useSaveRecord, type RecordFilter } from '@/lib/records-queries';
import { rowName, type FieldText } from './field-text';
import { readResource, type NameSource, type RecordField, type RecordResource } from './model';

type Row = Record<string, unknown>;

/** The server's refusal in words. A technical message says only that the change was not made. */
export function refusalText(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/not available|could not find/i.test(message)) return t('platformRecords.refused.gone');
  if (/capability|permission denied|not authori[sz]ed|require platform|row-level security/i.test(message))
    return t('platformRecords.refused.permission');
  if (/not editable|relation not allowed|unknown column|missing column metadata/i.test(message))
    return t('platformRecords.refused.readOnly');
  if (/duplicate key|already exists/i.test(message)) return t('platformRecords.refused.duplicate');
  if (/violates|invalid input|out of range|malformed/i.test(message))
    return t('platformRecords.refused.invalid');
  if (/full group|all ids/i.test(message)) return t('platformRecords.refused.orderChanged');
  return !message || /_v\d|\b[a-z]+_[a-z_]+\b/.test(message) || isTechnicalOperatorMessage(message)
    ? t('platformRecords.refused.other')
    : message;
}

function startValue(field: RecordField, row: Row, timeZone: string): string {
  const value = row[field.key];
  if (value === null || value === undefined) return '';
  if (field.edit?.type === 'datetime') return dateTimeInputValueInZone(new Date(String(value)), timeZone);
  if (field.edit?.type === 'date')
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value))
      ? String(value)
      : dateInputValueInZone(new Date(calendarDateInstant(String(value))), timeZone);
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

/** The typed value the server stores, or the reason it cannot be read. */
function parseValue(
  field: RecordField,
  value: string,
  timeZone: string,
): { value: unknown } | { error: string } {
  if (!value.trim()) return { value: null };
  switch (field.edit?.type) {
    case 'number':
      return Number.isFinite(Number(value)) ? { value: Number(value) } : { error: 'number' };
    case 'boolean':
      return { value: value === 'true' };
    case 'datetime': {
      const instant = zonedDateTimeInputToUtc(value, timeZone);
      return instant ? { value: instant } : { error: 'date' };
    }
    case 'json':
      try {
        return { value: JSON.parse(value) as unknown };
      } catch {
        return { error: 'json' };
      }
    default:
      return { value };
  }
}

export function RecordEdit({
  resource,
  fields,
  id,
  row,
  fieldText,
  onDone,
}: {
  resource: RecordResource;
  fields: RecordField[];
  id: string;
  row: Row;
  fieldText: FieldText;
  onDone: () => void;
}) {
  const { t, timeZone } = useI18n();
  const formId = useId();
  const save = useSaveRecord(resource.key);
  const [initial] = useState(() =>
    Object.fromEntries(fields.map((field) => [field.key, startValue(field, row, timeZone)])),
  );
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function submit(event: FormEvent) {
    event.preventDefault();
    const patch: Row = {};
    const problems: Record<string, string> = {};
    for (const field of fields) {
      if (values[field.key] === initial[field.key]) continue;
      const parsed = parseValue(field, values[field.key]!, timeZone);
      if ('error' in parsed) problems[field.key] = t(`platformRecords.invalid.${parsed.error}`);
      else patch[field.key] = parsed.value;
    }
    setErrors(problems);
    if (Object.keys(problems).length) return;
    if (!Object.keys(patch).length) {
      onDone();
      return;
    }
    try {
      await save.mutateAsync({ id, patch });
      pushToast(t('platformRecords.saved'), 'good');
      onDone();
    } catch {
      // The alert below the fields says what the server refused.
    }
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      data-testid="record-edit"
      style={{ display: 'grid', gap: 12 }}
    >
      {fields.map((field) => {
        const inputId = `${formId}-${field.key}`;
        return (
          <div className="field" key={field.key}>
            <label className="field__label" htmlFor={inputId}>
              {field.label}
            </label>
            <FieldInput
              id={inputId}
              resource={resource.key}
              field={field}
              value={values[field.key]!}
              shown={fieldText.text(field, row)}
              errorId={errors[field.key] ? `${inputId}-error` : undefined}
              onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
            />
            {errors[field.key] ? (
              <span id={`${inputId}-error`} className="field__hint" style={{ color: 'var(--danger)' }}>
                {errors[field.key]}
              </span>
            ) : null}
            {field.edit?.type === 'datetime' ? <OrganizationTimeNote /> : null}
          </div>
        );
      })}
      {save.isError ? (
        <p role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
          {refusalText(save.error, t)}
        </p>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
        <Button kind="ghost" label={t('common.cancel')} onClick={onDone} disabled={save.isPending} />
        <Button
          kind="primary"
          type="submit"
          label={t('common.save')}
          disabled={save.isPending}
          testId="record-save"
        />
      </div>
    </form>
  );
}

interface FieldInputProps {
  id: string;
  resource: string;
  field: RecordField;
  value: string;
  shown: string;
  errorId?: string;
  onChange: (value: string) => void;
}

function FieldInput({ id, resource, field, value, shown, errorId, onChange }: FieldInputProps) {
  const { t } = useI18n();
  const type = field.edit?.type;
  const common = {
    id,
    value,
    'aria-invalid': errorId ? true : undefined,
    'aria-describedby': errorId,
  } as const;
  if (type === 'boolean') {
    return (
      <select {...common} onChange={(event) => onChange(event.target.value)}>
        <option value="">—</option>
        <option value="true">{t('platformRecords.yes')}</option>
        <option value="false">{t('platformRecords.no')}</option>
      </select>
    );
  }
  if (type === 'choice' && field.lookup) {
    const options = getLookups(field.lookup);
    return (
      <select {...common} onChange={(event) => onChange(event.target.value)}>
        <option value="">—</option>
        {value && !options.some((option) => option.value === value) ? (
          <option value={value}>{shown}</option>
        ) : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }
  if (type === 'id' && field.edit?.reference) {
    return <ReferenceInput {...{ id, value, shown, onChange }} source={field.edit.reference} />;
  }
  if (type === 'json')
    return (
      <textarea
        {...common}
        rows={6}
        dir="ltr"
        className="mono"
        onChange={(event) => onChange(event.target.value)}
      />
    );
  if (type === 'text' && field.filterKey)
    return <SuggestedInput {...{ id, resource, value, onChange }} filterKey={field.filterKey} />;
  return (
    <input
      {...common}
      type={type === 'datetime' ? 'datetime-local' : type === 'date' ? 'date' : 'text'}
      inputMode={type === 'number' ? 'decimal' : undefined}
      dir={type === 'number' ? 'ltr' : 'auto'}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** Free text with the values already in use offered below it. */
export function SuggestedInput({
  id,
  resource,
  filterKey,
  value,
  onChange,
  ariaLabel,
}: {
  id: string;
  resource: string;
  filterKey: string;
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
}) {
  const [isTouched, setIsTouched] = useState(false);
  const values = useFilterValues(resource, isTouched ? filterKey : undefined, '');
  return (
    <>
      <input
        id={id}
        list={`${id}-values`}
        dir="auto"
        value={value}
        aria-label={ariaLabel}
        onFocus={() => setIsTouched(true)}
        onChange={(event) => onChange(event.target.value)}
      />
      <datalist id={`${id}-values`}>
        {values.data?.map((entry) => (
          <option key={entry} value={entry} />
        ))}
      </datalist>
    </>
  );
}

/** Picks a linked record by name; ids are never typed. */
export function ReferenceInput({
  id,
  value,
  shown,
  source,
  onChange,
}: {
  id: string;
  value: string;
  shown: string;
  source: NameSource;
  onChange: (value: string) => void;
}) {
  const { t, locale } = useI18n();
  const { hasCapability } = useIdentity();
  const [search, setSearch] = useState('');
  const [settledSearch, setSettledSearch] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledSearch(search), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const target = readResource(getReadRegistry(), source.resource, locale);
  const canList = Boolean(target) && hasCapability(target?.capabilityRead);
  const names = source.names.filter((name) =>
    target?.fields.some((field) => field.key === name && field.type === 'text'),
  );
  const filters: RecordFilter[] =
    settledSearch.trim() && names.length
      ? [{ op: 'or', rules: names.map((key) => ({ key, op: 'ilike', value: likeText(settledSearch) })) }]
      : [];
  const options = useRecords(source.resource, { filters, limit: 25 }, canList);
  const rows = (options.data?.rows ?? []).map(objectRecord).filter((row) => rowName(source, row));
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      {canList ? (
        <input
          type="search"
          value={search}
          placeholder={t('platformRecords.searchName')}
          aria-label={t('platformRecords.searchName')}
          onChange={(event) => setSearch(event.target.value)}
        />
      ) : null}
      <select id={id} value={value} disabled={!canList} onChange={(event) => onChange(event.target.value)}>
        <option value="">—</option>
        {value && !rows.some((row) => String(row.id) === value) ? (
          <option value={value}>{shown}</option>
        ) : null}
        {rows.map((row) => (
          <option key={String(row.id)} value={String(row.id)}>
            {rowName(source, row)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** `ilike` matches the whole value, so a search for part of it needs wildcards around the escaped text. */
export const likeText = (value: string) => `%${value.trim().replace(/[\\%_]/g, '\\$&')}%`;

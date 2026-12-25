// filter-bar.tsx: adds one condition at a time to a records list; the server applies them.
import { useId, useState, type FormEvent } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { getLookups } from '@/lib/api';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { useI18n, type Translate } from '@/lib/i18n';
import { useFilterOperators, type RecordFilter, type RecordRule } from '@/lib/records-queries';
import type { FieldText } from './field-text';
import { nameSource, type RecordField } from './model';
import { likeText, ReferenceInput, SuggestedInput } from './record-edit';

const MOMENT = ['gte', 'gt', 'lte', 'lt'];
const EXACT = ['eq', 'ne'];

/** The comparisons the server can run on this kind of field without a type error. */
export function operatorsFor(field: RecordField): string[] {
  switch (field.type) {
    case 'number':
      return [...EXACT, ...MOMENT];
    case 'date':
      return [...EXACT, ...MOMENT];
    case 'datetime':
      return MOMENT;
    case 'text':
      return field.searchable ? ['ilike', ...EXACT] : EXACT;
    default:
      return EXACT;
  }
}

export const canFilter = (field: RecordField) =>
  field.type !== 'json' && (field.type !== 'id' || Boolean(nameSource(field.key)));

const isMoment = (field: RecordField) => field.type === 'date' || field.type === 'datetime';

export function operatorLabel(
  op: string,
  field: RecordField | undefined,
  t: Translate,
  stored?: string,
): string {
  const moment = field && isMoment(field) ? t(`platformRecords.opDate.${op}`, '') : '';
  return moment || t(`platformRecords.op.${op}`, stored ?? op);
}

export function filterText(
  filter: RecordFilter,
  fields: RecordField[],
  fieldText: FieldText,
  t: Translate,
): string {
  if ('rules' in filter) return t('platformRecords.savedFilter');
  const field = fields.find(
    (entry) => (entry.filterKey ?? entry.key) === filter.key || entry.key === filter.key,
  );
  const values = (Array.isArray(filter.value) ? filter.value : [filter.value ?? '']).map((value) => {
    if (filter.op === 'ilike') return value.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1');
    if (!field) return value;
    const typed =
      field.type === 'boolean' ? value === 'true' : field.type === 'number' ? Number(value) : value;
    return fieldText.text(field, { [field.key]: typed });
  });
  return [
    field?.label ?? fieldText.word(filter.key),
    operatorLabel(filter.op, field, t),
    values.join(', '),
  ].join(' ');
}

export function FilterForm({
  resource,
  fields,
  onAdd,
}: {
  resource: string;
  fields: RecordField[];
  onAdd: (rule: RecordRule) => void;
}) {
  const { t, timeZone } = useI18n();
  const id = useId();
  const operators = useFilterOperators();
  const usable = fields.filter(canFilter);
  const [fieldKey, setFieldKey] = useState(usable[0]?.key ?? '');
  const field = usable.find((entry) => entry.key === fieldKey) ?? usable[0];
  const allowed = field ? operatorsFor(field) : [];
  const listed = (operators.data ?? []).filter((operator) => allowed.includes(operator.key));
  const [op, setOp] = useState('');
  const activeOp =
    listed.find((operator) => operator.key === op)?.key ??
    allowed.find((key) => listed.some((operator) => operator.key === key));
  const [value, setValue] = useState('');

  if (!field) return null;
  if (operators.isError) {
    return (
      <div role="alert" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 10px' }}>
        {t('platformRecords.filtersFailed')}
        <Button size="sm" label={t('common.retry')} onClick={() => void operators.refetch()} />
      </div>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!field || !activeOp || !value.trim()) return;
    const stored = field.type === 'datetime' ? zonedDateTimeInputToUtc(value, timeZone) : value.trim();
    if (!stored || (field.type === 'number' && !Number.isFinite(Number(stored)))) return;
    onAdd({
      key: field.filterKey ?? field.key,
      op: activeOp,
      value: activeOp === 'ilike' ? likeText(stored) : stored,
    });
    setValue('');
  }

  const reference = field.type === 'id' ? nameSource(field.key) : undefined;
  const options =
    field.type === 'boolean'
      ? [
          { value: 'true', label: t('platformRecords.yes') },
          { value: 'false', label: t('platformRecords.no') },
        ]
      : field.lookup
        ? getLookups(field.lookup)
        : [];
  return (
    <form
      onSubmit={submit}
      data-testid="records-filter-form"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 8,
        alignItems: 'end',
        padding: '8px 10px 0',
        borderBottom: '1px solid var(--line)',
      }}
    >
      <div className="field">
        <label className="field__label" htmlFor={`${id}-field`}>
          {t('platformRecords.field')}
        </label>
        <select
          id={`${id}-field`}
          value={field.key}
          onChange={(event) => {
            setFieldKey(event.target.value);
            setValue('');
          }}
        >
          {usable.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-op`}>
          {t('platformRecords.condition')}
        </label>
        <select id={`${id}-op`} value={activeOp ?? ''} onChange={(event) => setOp(event.target.value)}>
          {listed.map((operator) => (
            <option key={operator.key} value={operator.key}>
              {operatorLabel(operator.key, field, t, operator.label)}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-value`}>
          {t('platformRecords.value')}
        </label>
        {options.length ? (
          <select id={`${id}-value`} value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">—</option>
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        ) : reference ? (
          <ReferenceInput
            key={field.key}
            id={`${id}-value`}
            value={value}
            shown=""
            source={reference}
            onChange={setValue}
          />
        ) : field.filterKey && !isMoment(field) ? (
          <SuggestedInput
            key={field.key}
            id={`${id}-value`}
            resource={resource}
            filterKey={field.filterKey}
            value={value}
            onChange={setValue}
          />
        ) : (
          <input
            id={`${id}-value`}
            type={field.type === 'datetime' ? 'datetime-local' : field.type === 'date' ? 'date' : 'text'}
            inputMode={field.type === 'number' ? 'decimal' : undefined}
            dir="auto"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
        {field.type === 'datetime' ? <OrganizationTimeNote /> : null}
      </div>
      <div style={{ marginBottom: 12 }}>
        <Button type="submit" label={t('platformRecords.addFilter')} disabled={!value.trim() || !activeOp} />
      </div>
    </form>
  );
}

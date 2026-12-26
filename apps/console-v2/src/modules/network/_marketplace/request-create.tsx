// A new request. The questions come from the request type's own schema on the server.
import { useMemo, useState } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { fill, useI18n } from '@/lib/i18n';
import {
  createRequest,
  useMarketplaceAction,
  useRequestKinds,
  type NewRequest,
} from '@/lib/marketplace-queries';
import { AudienceFields, audienceProblem, type Audience } from './audience';
import { Field, FormError, QueryState, stack, useMarketWords } from './parts';
import { rec, recs, str } from './records';
import { PriceHint } from './request-workspace';
import { choicesOf, readDetails, schemaFields, startValues, type SchemaField } from './schema';

export function RequestCreateDialog({
  organizationId,
  pool = [],
  onClose,
  onCreated,
}: {
  organizationId: string | undefined;
  /** Partners already chosen, such as the one whose page this was opened from. */
  pool?: string[];
  onClose: () => void;
  onCreated: (requestId: string, title: string) => void;
}) {
  const { t, tCount, timeZone, fmtNumber } = useI18n();
  const words = useMarketWords();
  const kinds = useRequestKinds();
  const list = useMemo(() => recs(kinds.data?.request_kinds), [kinds.data]);
  const [picked, setPicked] = useState('');
  const kind = list.find((entry) => entry.kind_key === picked) ?? list[0];
  const kindKey = str(kind?.kind_key);
  const fields = useMemo(() => schemaFields(kind?.payload_schema), [kind]);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [closes, setCloses] = useState('');
  const [typed, setTyped] = useState<Record<string, string | boolean>>({});
  const [audience, setAudience] = useState<Audience>({ visibility: 'private_pool', pool });
  const [tried, setTried] = useState<'draft' | 'post' | null>(null);
  const [savedAt, setSavedAt] = useState(0);
  const create = useMarketplaceAction((input: NewRequest) => createRequest(input));

  const values = { ...startValues(fields), ...typed };
  const { details, errors } = readDetails(fields, values, timeZone);
  const expiresAt = closes ? zonedDateTimeInputToUtc(closes, timeZone) : null;
  const closesError = !closes
    ? undefined
    : !expiresAt
      ? t('marketplaceRequests.fieldErrors.date')
      : Date.parse(expiresAt) <= savedAt
        ? t('marketplaceRequests.fieldErrors.past')
        : undefined;
  const hours = Number(rec(rec(kinds.data?.request_policy).request_defaults).expire_hours);

  function save(mode: 'draft' | 'post') {
    const now = Date.now();
    setTried(mode);
    setSavedAt(now);
    const closesInPast = expiresAt !== null && Date.parse(expiresAt) <= now;
    if (!kindKey || !title.trim() || Object.keys(errors).length || closesError || closesInPast) return;
    if (mode === 'post' && audienceProblem(audience)) return;
    create.mutate(
      {
        kindKey,
        title: title.trim(),
        summary: summary.trim() || null,
        details,
        pool: audience.visibility === 'private_pool' ? audience.pool : [],
        expiresAt,
        visibility: mode === 'post' ? audience.visibility : null,
      },
      {
        onSuccess: ({ id, posted, error }) => {
          // The request exists now, so the form closes even when posting was refused: saving again would make a second one.
          if (error) {
            const why = words.error(error, t('marketplaceRequests.audience.postFailed'));
            pushToast(fill(t('marketplaceRequests.create.savedNotPosted'), { reason: why }), 'warn');
          } else pushToast(t(`marketplaceRequests.${posted ? 'audience.posted' : 'create.saved'}`), 'good');
          onClose();
          if (id) onCreated(id, title.trim());
        },
      },
    );
  }

  const problem = (field: SchemaField) => {
    const code = tried ? errors[field.key] : undefined;
    if (!code) return undefined;
    const { minimum, maximum } = field.schema;
    return fill(t(`marketplaceRequests.fieldErrors.${code}`), {
      min: typeof minimum === 'number' ? fmtNumber(minimum) : '',
      max: typeof maximum === 'number' ? fmtNumber(maximum) : '',
    });
  };
  const control = ({ key, kind: type, schema }: SchemaField) => {
    const value = String(values[key] ?? '');
    const set = (next: string) => setTyped((before) => ({ ...before, [key]: next }));
    if (type === 'choice') {
      return (
        <select value={value} onChange={(event) => set(event.target.value)}>
          <option value="">{t('marketplaceRequests.form.choose')}</option>
          {choicesOf(schema).map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label || words.value(choice.value)}
            </option>
          ))}
        </select>
      );
    }
    if (type === 'long')
      return <textarea rows={2} value={value} onChange={(event) => set(event.target.value)} />;
    return (
      <input
        type={type === 'date' ? 'date' : type === 'datetime' ? 'datetime-local' : 'text'}
        inputMode={type === 'number' ? 'decimal' : type === 'integer' ? 'numeric' : undefined}
        value={value}
        onChange={(event) => set(event.target.value)}
      />
    );
  };

  const busy = create.isPending;
  return (
    <Modal
      open
      title={t('marketplaceRequests.create.title')}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Button label={t('common.cancel')} kind="ghost" disabled={busy} onClick={onClose} />
          <Button
            label={t('marketplaceRequests.create.draft')}
            kind="ghost"
            capability={CAP.MARKETPLACE_REQUESTS_WRITE}
            disabled={busy || !kindKey}
            onClick={() => save('draft')}
          />
          <Button
            label={t('marketplaceRequests.create.post')}
            kind="primary"
            capability={CAP.MARKETPLACE_REQUESTS_WRITE}
            disabled={busy || !kindKey}
            onClick={() => save('post')}
          />
        </>
      }
    >
      {!kinds.isSuccess ? (
        <QueryState
          query={kinds}
          capability={CAP.MARKETPLACE_REQUESTS_READ}
          failed={t('marketplaceRequests.create.loadFailed')}
        />
      ) : list.length === 0 ? (
        <StateView kind="empty" hint={t('marketplaceRequests.create.noKinds')} />
      ) : (
        <div style={stack}>
          <Field label={t('marketplaceRequests.create.kind')}>
            <select
              value={kindKey}
              onChange={(event) => {
                setPicked(event.target.value);
                setTyped({});
              }}
            >
              {list.map((entry) => (
                <option key={str(entry.kind_key)} value={str(entry.kind_key)}>
                  {words.kind(entry.kind_key)}
                </option>
              ))}
            </select>
          </Field>
          <PriceHint kindKey={kindKey} />
          <Field
            label={t('marketplaceRequests.create.name')}
            error={tried && !title.trim() ? t('marketplaceRequests.fieldErrors.required') : undefined}
          >
            <input maxLength={160} value={title} onChange={(event) => setTitle(event.target.value)} />
          </Field>
          {fields.map((field) => {
            const label = words.field(field.key, str(field.schema.title));
            if (field.kind === 'check') {
              return (
                <label key={field.key} style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(values[field.key])}
                    onChange={(event) =>
                      setTyped((before) => ({ ...before, [field.key]: event.target.checked }))
                    }
                  />
                  {label}
                </label>
              );
            }
            return (
              <Field
                key={field.key}
                label={label}
                optional={!field.required}
                error={problem(field)}
                hint={field.kind === 'list' ? t('marketplaceRequests.form.listHint') : undefined}
              >
                {control(field)}
              </Field>
            );
          })}
          <Field label={t('marketplaceRequests.create.summary')} optional>
            <textarea rows={2} value={summary} onChange={(event) => setSummary(event.target.value)} />
          </Field>
          <Field
            label={t('marketplaceRequests.create.closes')}
            optional
            error={tried ? closesError : undefined}
            hint={
              Number.isFinite(hours) && hours > 0
                ? tCount('marketplaceRequests.create.closesHint', hours)
                : undefined
            }
          >
            <input type="datetime-local" value={closes} onChange={(event) => setCloses(event.target.value)} />
          </Field>
          <OrganizationTimeNote />
          <AudienceFields
            value={audience}
            onChange={setAudience}
            organizationId={organizationId}
            kindKey={kindKey}
            tried={tried === 'post'}
          />
          <FormError>
            {create.isError ? words.error(create.error, t('marketplaceRequests.create.failed')) : null}
          </FormError>
        </div>
      )}
    </Modal>
  );
}

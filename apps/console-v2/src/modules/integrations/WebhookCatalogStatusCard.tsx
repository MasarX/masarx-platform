import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { canSendWebhook, webhookCircuitLabelKey } from '@masarx/api/webhook-catalog';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { useI18n } from '@/lib/i18n';
import { useIdentity, useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import {
  destinationPageSize,
  listWebhookDestinations,
  schemaLimit,
  searchWebhookSchemas,
  submitWebhookSample,
  type WebhookSchema,
} from '@/lib/data-source/webhook-catalog';
import './webhook-catalog.css';

const copy = 'integrationsWebhookCatalog.';
type Submit = (id: string, schema: WebhookSchema) => ReturnType<typeof submitWebhookSample>;
type Scope = { organization: string; client: string | null; actor: string };

export function WebhookCatalogStatusCard() {
  const { t, locale } = useI18n();
  const identity = useIdentity();
  const read = useCapability(CAP.WEBHOOKS_READ);
  const [open, setOpen] = useState(false);
  const keys = useRef(new Map<string, string>());
  if (
    !read ||
    identity.currentScopeType() === 'sender' ||
    (identity.currentScopeType() === 'client' && !identity.currentScopeId())
  )
    return null;
  const scope: Scope = {
    actor: identity.user.id,
    organization: identity.currentTenantId(),
    client:
      identity.currentScopeType() === 'client'
        ? identity.currentScopeId()
        : (identity.scope.client?.id ?? null),
  };
  // Keep uncertain attempts through collapse, search and version changes.
  const submit: Submit = async (id, schema) => {
    const attempt = JSON.stringify([scope, id, schema.id, schema.version]);
    const key = keys.current.get(attempt) ?? crypto.randomUUID();
    keys.current.set(attempt, key);
    const receipt = await submitWebhookSample(id, schema, key);
    keys.current.delete(attempt);
    return receipt;
  };
  return (
    <details
      className="card webhook-catalog"
      data-testid="webhook-catalog-status"
      dir={locale === 'ar' ? 'rtl' : 'ltr'}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{t(copy + 'title')}</summary>
      {open && <Catalog key={JSON.stringify(scope)} scope={scope} submit={submit} />}
    </details>
  );
}

function ReadError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useI18n();
  const denied = !!error && typeof error === 'object' && 'code' in error && error.code === '42501';
  return (
    <div className="webhook-catalog__row" role="alert">
      {t(copy + (denied ? 'denied' : 'loadError'))}
      {!denied && <Button label={t(copy + 'retry')} onClick={retry} />}
    </div>
  );
}

function Catalog({ scope, submit }: { scope: Scope; submit: Submit }) {
  const { t, locale, fmtNumber } = useI18n();
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState('');
  const schemas = useQuery({
    queryKey: ['webhook-schemas', scope, query],
    queryFn: () => searchWebhookSchemas(query),
    retry: false,
  });
  const schema = selection ? schemas.data?.find((row) => row.id === selection) : schemas.data?.[0];
  return (
    <>
      <form
        className="webhook-catalog__row"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(String(new FormData(e.currentTarget).get('query') ?? '').trim());
          setSelection('');
        }}
      >
        <label className="field">
          <span className="field__label">{t(copy + 'search')}</span>
          <input name="query" type="search" maxLength={120} />
        </label>
        <Button type="submit" label={t(copy + 'find')} iconName="search" />
        {schema && !schemas.isError && (
          <label className="field">
            <span className="field__label">{t(copy + 'eventSchemas')}</span>
            <select value={schema.id} onChange={(e) => setSelection(e.target.value)}>
              {schemas.data?.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.title[locale]} · {fmtNumber(row.version)} · {'\u2068'}
                  {row.event}
                  {'\u2069'}
                </option>
              ))}
            </select>
          </label>
        )}
      </form>
      {schemas.isError ? (
        <ReadError error={schemas.error} retry={schemas.refetch} />
      ) : schemas.isPending ? (
        <div role="status">{t(copy + 'loading')}</div>
      ) : !schema ? (
        <div role="status">{t(copy + 'noSchemas')}</div>
      ) : (
        <>
          {schemas.data.length === schemaLimit && <div role="status">{t(copy + 'narrow')}</div>}
          <div className="webhook-catalog__row">
            <details key={schema.id + '-sample'}>
              <summary>{t(copy + 'sample')}</summary>
              <pre>
                <bdi>{JSON.stringify(schema.sample, null, 2)}</bdi>
              </pre>
            </details>
            <details key={schema.id}>
              <summary>{t(copy + 'schema')}</summary>
              <pre>
                <bdi>{JSON.stringify(schema.schema, null, 2)}</bdi>
              </pre>
            </details>
          </div>
          {scope.organization ? (
            <Destinations key={schema.id} scope={scope} schema={schema} submit={submit} />
          ) : (
            <div role="status">{t(copy + 'chooseTenant')}</div>
          )}
        </>
      )}
    </>
  );
}

function Destinations({ scope, schema, submit }: { scope: Scope; schema: WebhookSchema; submit: Submit }) {
  const { t, fmtNumber } = useI18n();
  const write = useCapability(CAP.WEBHOOKS_WRITE);
  const [pages, setPages] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const after = pages.at(-1) ?? null;
  const destinations = useQuery({
    queryKey: ['webhook-destinations', scope, schema.event, after],
    queryFn: () => listWebhookDestinations(scope.organization, scope.client, schema.event, after),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const rows = destinations.data?.slice(0, destinationPageSize) ?? [];
  const destination = rows.find((row) => row.id === selected);
  const subscription =
    destination?.subscribed == null
      ? 'unsubscribed'
      : !destination.subscribed
        ? 'paused'
        : destination.version !== schema.version
          ? 'differentVersion'
          : 'subscribed';
  const circuit = destinations.isFetching ? null : destination?.circuit;
  const allowed =
    write &&
    schema.safe &&
    destination &&
    circuit &&
    subscription === 'subscribed' &&
    canSendWebhook(circuit, destination.enabled) &&
    !destinations.isFetching &&
    !destinations.isError;
  const send = useMutation({
    mutationFn: (id: string) => submit(id, schema),
    retry: false,
    onSettled: () => void destinations.refetch(),
  });

  if (destinations.isError) return <ReadError error={destinations.error} retry={destinations.refetch} />;
  if (destinations.isPending) return <div role="status">{t(copy + 'loading')}</div>;
  const more = destinations.data.length > destinationPageSize;
  function select(id: string) {
    setSelected(id);
    send.reset();
  }
  return (
    <>
      <div className="webhook-catalog__row">
        {rows.length ? (
          <label className="field">
            <span className="field__label">{t(copy + 'destination')}</span>
            <select
              value={destination?.id ?? ''}
              disabled={send.isPending}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">{t(copy + 'choose')}</option>
              {rows.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} · {'\u2068'}
                  {row.client}
                  {'\u2069'}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span role="status">{t(copy + 'noDestinations')}</span>
        )}
        {after && (
          <Button
            label={t(copy + 'previous')}
            disabled={send.isPending}
            onClick={() => {
              select('');
              setPages(pages.slice(0, -1));
            }}
          />
        )}
        {more && (
          <Button
            label={t(copy + 'next')}
            disabled={send.isPending}
            onClick={() => {
              select('');
              setPages([...pages, rows[rows.length - 1]!.id]);
            }}
          />
        )}
        <Button
          label={t(copy + 'refresh')}
          kind="ghost"
          iconName="refresh"
          disabled={destinations.isFetching || send.isPending}
          onClick={() => void destinations.refetch()}
        />
      </div>
      {destination && (
        <div className="webhook-catalog__row">
          {t(copy + 'state')}
          <Chip
            kind={
              !destination.enabled || circuit === 'disabled'
                ? 'danger'
                : circuit === 'closed'
                  ? 'good'
                  : 'warn'
            }
            label={
              destinations.isFetching
                ? t(copy + 'loading')
                : !destination.enabled
                  ? t(copy + 'off')
                  : circuit
                    ? t(webhookCircuitLabelKey(circuit))
                    : t(copy + 'unknown')
            }
          />
          <Chip
            kind={subscription === 'subscribed' ? 'info' : 'neutral'}
            label={[t(copy + subscription), destination.version && fmtNumber(destination.version)]
              .filter(Boolean)
              .join(' · ')}
          />
          {!schema.safe && <span role="alert">{t(copy + 'redacted')}</span>}
          <Button
            kind="primary"
            capability={CAP.WEBHOOKS_WRITE}
            disabled={!allowed || send.isPending}
            label={t(copy + (send.isPending ? 'sending' : send.isError ? 'retry' : 'testEvent'))}
            onClick={() => {
              if (allowed && !send.isPending) send.mutate(destination.id);
            }}
          />
          {send.isError && <span role="alert">{t(copy + 'sendError')}</span>}
          {send.data && (
            <span role="status">
              {t(copy + (send.data.duplicate ? 'duplicate' : 'queued'))} <bdi>{send.data.id}</bdi>
            </span>
          )}
        </div>
      )}
    </>
  );
}

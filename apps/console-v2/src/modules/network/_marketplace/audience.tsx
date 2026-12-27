// Who can see a request: the chosen partners, every approved partner, or everyone.
import { useState } from 'react';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useMarketplaceAction, usePartners, useVisibilityPolicy } from '@/lib/marketplace-queries';
import { publishRequest, releaseRequest, savePrivatePool } from '@/lib/data-source/marketplace-requests';
import { pushToast } from '@/components/toastStore';
import { ActionDialog, Field, FormError, quiet, stack, useMarketWords } from './parts';
import { allowedVisibility, rec, str, type Rec, type Visibility } from './records';

export interface Audience {
  visibility: Visibility;
  pool: string[];
}
export const poolOf = (request: Rec): string[] =>
  Array.isArray(request.private_pool) ? request.private_pool.map(String) : [];
export const audienceProblem = ({ visibility, pool }: Audience) =>
  visibility === 'private_pool' && pool.length === 0;

export function AudienceFields({
  value,
  onChange,
  organizationId,
  kindKey,
  names,
  tried,
}: {
  value: Audience;
  onChange: (next: Audience) => void;
  organizationId: string | undefined;
  kindKey: string;
  names?: Rec;
  tried: boolean;
}) {
  const { t, tCount } = useI18n();
  const words = useMarketWords();
  const policy = useVisibilityPolicy(organizationId, kindKey);
  const partners = usePartners();
  const [search, setSearch] = useState('');
  // Until the policy is known only the private pool is offered; the current choice always stays visible.
  const choices = policy.data ? allowedVisibility(policy.data) : (['private_pool'] as Visibility[]);
  if (!choices.includes(value.visibility)) choices.push(value.visibility);

  const known = (partners.data ?? [])
    .filter((partner) => partner.status === 'approved' && partner.organization_id)
    .filter((partner) => partner.organization_id !== organizationId)
    .map((partner) => ({ id: partner.organization_id, name: partner.name }));
  const chosenOnly = value.pool
    .filter((id) => !known.some((partner) => partner.id === id))
    .map((id) => ({ id, name: str(names?.[id]) || t('marketplaceRequests.partner.unnamed') }));
  const options = [...chosenOnly, ...known];
  const needle = search.trim().toLocaleLowerCase();
  const shown = options.filter(({ name }) => name.toLocaleLowerCase().includes(needle));

  return (
    <div style={stack}>
      <fieldset style={{ ...stack, border: 0, margin: 0, padding: 0 }}>
        <legend className="field__label">{t('marketplaceRequests.audience.label')}</legend>
        {choices.map((choice) => (
          <label key={choice} style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'baseline' }}>
            <input
              type="radio"
              name="marketplace-audience"
              checked={value.visibility === choice}
              onChange={() => onChange({ ...value, visibility: choice })}
            />
            <span>
              {words.audience(choice)}{' '}
              <span style={quiet}>
                {choice === 'private_pool'
                  ? tCount('marketplaceRequests.audience.chosen', value.pool.length)
                  : t(`marketplaceRequests.audience.${choice}Note`)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {value.visibility === 'private_pool' ? (
        <>
          {options.length > 6 ? (
            <Field label={t('marketplaceRequests.audience.search')}>
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
            </Field>
          ) : null}
          <div
            role="group"
            aria-label={t('marketplaceRequests.audience.partners')}
            style={{ display: 'grid', gap: 'var(--s-2)', maxHeight: 220, overflow: 'auto' }}
          >
            {shown.map(({ id, name }) => (
              <label key={id} style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={value.pool.includes(id)}
                  onChange={(event) =>
                    onChange({
                      ...value,
                      pool: event.target.checked
                        ? [...value.pool, id]
                        : value.pool.filter((entry) => entry !== id),
                    })
                  }
                />
                <bdi>{name}</bdi>
              </label>
            ))}
          </div>
          {partners.isLoading ? <p style={quiet}>{t('states.loading.title')}</p> : null}
          {partners.isError ? <FormError>{t('marketplaceRequests.audience.failed')}</FormError> : null}
          {partners.isSuccess && shown.length === 0 ? (
            <p style={quiet}>{t(`marketplaceRequests.audience.${options.length ? 'noMatch' : 'none'}`)}</p>
          ) : null}
          {tried && audienceProblem(value) ? (
            <FormError>{t('marketplaceRequests.audience.required')}</FormError>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** Posts a draft, or changes who can see an open request. */
export function AudienceDialog({
  mode,
  request,
  names,
  organizationId,
  onClose,
}: {
  mode: 'post' | 'change';
  request: Rec;
  names?: Rec;
  organizationId: string | undefined;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useMarketWords();
  const requestId = str(request.id);
  const current = (str(request.release_state) || 'private_pool') as Visibility;
  // The version the person is looking at. A refetch behind the dialog must not replace it.
  const [saved, setSaved] = useState({ pool: poolOf(request), updatedAt: str(request.updated_at) || null });
  const [value, setValue] = useState<Audience>({ visibility: current, pool: poolOf(request) });
  const [tried, setTried] = useState(false);
  const action = useMarketplaceAction(async ({ visibility, pool }: Audience) => {
    const poolChanged = [...pool].sort().join() !== [...saved.pool].sort().join();
    if (visibility === 'private_pool' && poolChanged) {
      const result = await savePrivatePool(requestId, pool, saved.updatedAt);
      setSaved({ pool, updatedAt: str(rec(result).updated_at) || null });
    }
    if (mode === 'post') await publishRequest(requestId, visibility);
    else if (visibility !== current) await releaseRequest(requestId, visibility);
  });
  const failed = t(`marketplaceRequests.audience.${mode === 'post' ? 'postFailed' : 'changeFailed'}`);
  return (
    <ActionDialog
      title={fill(t(`marketplaceRequests.audience.${mode}Title`), { title: str(request.title) })}
      note={mode === 'post' ? t('marketplaceRequests.audience.postNote') : undefined}
      confirm={t(mode === 'post' ? 'marketplaceRequests.create.post' : 'marketplaceRequests.form.save')}
      capability={CAP.MARKETPLACE_REQUESTS_WRITE}
      busy={action.isPending}
      error={action.isError ? words.error(action.error, failed) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (audienceProblem(value)) return;
        action.mutate(value, {
          onSuccess: () => {
            pushToast(t(`marketplaceRequests.audience.${mode === 'post' ? 'posted' : 'changed'}`), 'good');
            onClose();
          },
        });
      }}
    >
      <AudienceFields
        value={value}
        onChange={setValue}
        organizationId={organizationId}
        kindKey={str(request.request_kind_key)}
        names={names}
        tried={tried}
      />
    </ActionDialog>
  );
}

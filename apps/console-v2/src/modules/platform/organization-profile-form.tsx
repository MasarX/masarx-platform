// An organization's name, language, brand colours and logo, saved by the
// `organization-profile` function. Only what changed is sent, so everything else
// (such as the time zone, which has its own setting) keeps its saved value.
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import type { OrganizationProfile, OrganizationProfileUpdateArgs } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { scopeT } from '@/lib/i18n-catalog';
import { useCapability } from '@/lib/identity';
import { useResource } from '@/lib/queries';
import {
  useOrganizationLogoUrl,
  useOrganizationProfile,
  useUpdateOrganizationProfile,
} from './_organization-settings-queries';

// The same limits as `supabase/functions/organization-profile`.
const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const COLOR = /^#[0-9A-Fa-f]{6}$/;

type Logo = NonNullable<OrganizationProfileUpdateArgs['logo']>;
type ColorKey = 'primary_color' | 'secondary_color';
type Edits = Partial<Record<'name' | 'language' | ColorKey, string>> & { logo?: Logo };

export interface OrganizationProfileFormProps {
  organizationId: string;
  onSaved?: (profile: OrganizationProfile) => void;
  onCancel?: () => void;
}

/** `ar-SA` and `ar` are both Arabic here; the region is kept unless the language changes. */
function languageOf(locale: string): string {
  const language = locale.toLowerCase().split('-')[0] ?? '';
  return language === 'ar' || language === 'en' ? language : '';
}

/** A name the backend accepts: Latin letters, digits, dot, dash and underscore. */
function logoFileName(file: File): string {
  const name = file.name
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(-120);
  return /^[A-Za-z0-9].*\./.test(name) ? name : `logo.${file.type.split('/')[1]}`;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('file_read_failed'));
    reader.readAsDataURL(file);
  });
}

function saveErrorKey(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  if (code === 'organization_profile_forbidden') return 'forbidden';
  if (code === 'invalid_logo_file' || code === 'invalid_logo_image') return 'logoUnreadable';
  return /unconfirmed|readback/.test(code) ? 'saveUnconfirmed' : 'saveFailed';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** What someone who may view but not edit the organization sees; the logo needs edit access. */
function profileFromRow(row: Record<string, unknown>): OrganizationProfile {
  const branding = record(record(row.default_settings).branding);
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    id: text(row.id),
    name: text(row.name),
    timezone: text(row.timezone),
    locale: text(row.locale),
    primary_color: text(branding.primary_color),
    secondary_color: text(branding.secondary_color),
    logo: null,
  };
}

export function OrganizationProfileForm(props: OrganizationProfileFormProps) {
  const { t } = useI18n();
  const { organizationId } = props;
  const canWrite = useCapability(CAP.ORGANIZATIONS_WRITE);
  const canRead = useCapability(CAP.ORGANIZATIONS_READ);
  const profileQuery = useOrganizationProfile(organizationId, canWrite);
  const rowQuery = useResource('organizations', !canWrite && canRead ? organizationId : undefined);
  const query = canWrite ? profileQuery : rowQuery;
  const profile = canWrite ? profileQuery.data : rowQuery.data && profileFromRow(rowQuery.data);

  if (!canWrite && !canRead) return <StateView kind="denied" capability={CAP.ORGANIZATIONS_WRITE} />;
  if (profile) return <ProfileFields key={organizationId} {...props} profile={profile} canWrite={canWrite} />;
  if (query.isPending) return <StateView kind="loading" />;
  return (
    <StateView
      kind="error"
      title={t('organizationProfile.loadFailed')}
      hint={
        query.error?.message === 'organization_profile_forbidden'
          ? t('organizationProfile.forbidden')
          : undefined
      }
      onRetry={() => void query.refetch()}
    />
  );
}

function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <span id={id} className="field__hint" style={{ color: 'var(--danger)' }}>
      {children}
    </span>
  );
}

function ProfileFields({
  organizationId,
  onSaved,
  onCancel,
  profile,
  canWrite,
}: OrganizationProfileFormProps & { profile: OrganizationProfile; canWrite: boolean }) {
  const { t: translate } = useI18n();
  const t = scopeT(translate, 'organizationProfile');
  const id = useId();
  const update = useUpdateOrganizationProfile();
  const [edits, setEdits] = useState<Edits>({});
  const [logoError, setLogoError] = useState('');
  const [saveError, setSaveError] = useState('');

  const savedLanguage = languageOf(profile.locale);
  const name = edits.name ?? profile.name;
  const language = edits.language ?? savedLanguage;
  const colors = {
    primary_color: edits.primary_color ?? profile.primary_color,
    secondary_color: edits.secondary_color ?? profile.secondary_color,
  };

  const nameInvalid = !name.trim();
  // A saved colour can be replaced but not removed; one that was never set may stay empty.
  const colorInvalid = (key: ColorKey) => colors[key] !== profile[key] && !COLOR.test(colors[key]);

  const changes: Omit<OrganizationProfileUpdateArgs, 'organization_id'> = {
    ...(name.trim() !== profile.name ? { name: name.trim() } : {}),
    ...(language !== savedLanguage ? { locale: language } : {}),
    ...(colors.primary_color !== profile.primary_color ? { primary_color: colors.primary_color } : {}),
    ...(colors.secondary_color !== profile.secondary_color
      ? { secondary_color: colors.secondary_color }
      : {}),
    ...(edits.logo ? { logo: edits.logo } : {}),
  };
  const invalid =
    nameInvalid || colorInvalid('primary_color') || colorInvalid('secondary_color') || Boolean(logoError);
  const canSave = canWrite && !update.isPending && !invalid && Object.keys(changes).length > 0;

  const edit = (next: Edits) => {
    setSaveError('');
    setEdits((current) => ({ ...current, ...next }));
  };

  const chooseLogo = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    setLogoError('');
    edit({ logo: undefined });
    if (!file) return;
    const problem = !LOGO_TYPES.includes(file.type)
      ? 'logoType'
      : file.size > MAX_LOGO_BYTES
        ? 'logoSize'
        : '';
    if (problem) {
      setLogoError(t(problem));
      return;
    }
    try {
      const file_base64 = await readBase64(file);
      // Another file may have been chosen while this one was read.
      if (input.files?.[0] !== file) return;
      if (!file_base64) setLogoError(t('logoUnreadable'));
      else edit({ logo: { file_name: logoFileName(file), content_type: file.type, file_base64 } });
    } catch {
      if (input.files?.[0] === file) setLogoError(t('logoUnreadable'));
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaveError('');
    try {
      const saved = await update.mutateAsync({ organization_id: organizationId, ...changes });
      setEdits({});
      pushToast(fill(t('saved'), { name: saved.name }), 'good');
      onSaved?.(saved);
    } catch (error) {
      setSaveError(t(saveErrorKey(error)));
    }
  };

  const colorField = (key: ColorKey, label: string) => (
    <div className="field">
      <label htmlFor={`${id}-${key}`} className="field__label">
        {label}
      </label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          type="color"
          aria-label={fill(t('pickColor'), { color: label })}
          value={COLOR.test(colors[key]) ? colors[key].toLowerCase() : '#000000'}
          onChange={(event) => edit({ [key]: event.target.value })}
          style={{ inlineSize: 40, blockSize: 32, padding: 2, flex: 'none' }}
        />
        <input
          id={`${id}-${key}`}
          type="text"
          dir="ltr"
          spellCheck={false}
          maxLength={7}
          value={colors[key]}
          aria-invalid={colorInvalid(key) || undefined}
          aria-describedby={colorInvalid(key) ? `${id}-${key}-error` : undefined}
          onChange={(event) => edit({ [key]: event.target.value.trim() })}
          style={{ flex: 1 }}
        />
      </div>
      {colorInvalid(key) ? <FieldError id={`${id}-${key}-error`}>{t('colorInvalid')}</FieldError> : null}
    </div>
  );

  return (
    <form onSubmit={(event) => void save(event)} noValidate data-testid="organization-profile-form">
      <fieldset
        disabled={!canWrite || update.isPending}
        style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}
      >
        <div className="field">
          <label htmlFor={`${id}-name`} className="field__label">
            {t('name')}
          </label>
          <input
            id={`${id}-name`}
            type="text"
            dir="auto"
            required
            maxLength={200}
            value={name}
            aria-invalid={nameInvalid || undefined}
            aria-describedby={nameInvalid ? `${id}-name-error` : undefined}
            onChange={(event) => edit({ name: event.target.value })}
          />
          {nameInvalid ? <FieldError id={`${id}-name-error`}>{t('nameNeeded')}</FieldError> : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-language`} className="field__label">
            {t('language')}
          </label>
          <select
            id={`${id}-language`}
            value={language}
            onChange={(event) => edit({ language: event.target.value })}
          >
            {savedLanguage ? null : <option value="">{profile.locale || '—'}</option>}
            <option value="ar">{t('arabic')}</option>
            <option value="en">{t('english')}</option>
          </select>
        </div>
        {colorField('primary_color', t('primaryColor'))}
        {colorField('secondary_color', t('secondaryColor'))}
        {canWrite ? (
          <div className="field">
            <label htmlFor={`${id}-logo`} className="field__label">
              {t('logo')}
            </label>
            <LogoPreview organizationId={organizationId} saved={profile.logo} chosen={edits.logo} />
            <input
              // A new input after each save, so the same file can be chosen again.
              key={profile.logo?.artifact_id ?? ''}
              id={`${id}-logo`}
              type="file"
              accept={LOGO_TYPES.join(',')}
              aria-invalid={Boolean(logoError) || undefined}
              aria-describedby={`${id}-logo-hint`}
              onChange={(event) => void chooseLogo(event.currentTarget)}
            />
            {logoError ? (
              <FieldError id={`${id}-logo-hint`}>
                <span role="alert">{logoError}</span>
              </FieldError>
            ) : (
              <span id={`${id}-logo-hint`} className="field__hint">
                {t('logoHint')}
              </span>
            )}
          </div>
        ) : null}
      </fieldset>
      {saveError ? (
        <p role="alert" className="state__hint" style={{ color: 'var(--danger)' }}>
          {saveError}
        </p>
      ) : null}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
          gap: 8,
          marginBlockStart: 12,
        }}
      >
        {onCancel ? <Button label={translate('common.cancel')} kind="ghost" onClick={onCancel} /> : null}
        <Button
          type="submit"
          kind="primary"
          iconName="check"
          label={update.isPending ? t('saving') : t('save')}
          capability={CAP.ORGANIZATIONS_WRITE}
          disabled={!canSave}
        />
      </div>
    </form>
  );
}

function LogoPreview({
  organizationId,
  saved,
  chosen,
}: {
  organizationId: string;
  saved: OrganizationProfile['logo'];
  chosen?: Logo;
}) {
  const { t } = useI18n();
  const [brokenUrl, setBrokenUrl] = useState('');
  const urlQuery = useOrganizationLogoUrl(organizationId, chosen ? undefined : saved?.artifact_id);
  const url = chosen ? `data:${chosen.content_type};base64,${chosen.file_base64}` : urlQuery.data;
  if (!chosen && !saved) return null;
  if (urlQuery.isError || (url && url === brokenUrl)) {
    return (
      <span className="field__hint">
        {t(chosen ? 'organizationProfile.logoUnreadable' : 'organizationProfile.logoPreviewFailed')}
      </span>
    );
  }
  return url ? (
    <img
      src={url}
      alt={t('organizationProfile.logoPreview')}
      onError={() => setBrokenUrl(url)}
      style={{ maxInlineSize: 160, maxBlockSize: 80, objectFit: 'contain', alignSelf: 'flex-start' }}
    />
  ) : null;
}

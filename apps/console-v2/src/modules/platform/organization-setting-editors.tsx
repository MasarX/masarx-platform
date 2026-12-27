// Real controls for the organization's own settings. Each editor reads one stored setting,
// shows it as fields and returns the value to store, or null while it is not valid.
import { useId, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { useTaxNumberHint } from '@/lib/invoice-tax-queries';
import { useResolveSettings } from '@/lib/queries';
import { isRecord } from './setting-labels';

export type Draft = Record<string, string>;

export interface OrganizationSettingEditor {
  toDraft: (value: unknown) => Draft;
  /** The value to store, or null when a field is not valid. */
  toValue: (draft: Draft) => unknown | null;
  Fields: (props: { draft: Draft; onChange: (next: Draft) => void }) => ReactNode;
}

const text = (value: unknown, key: string): string => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' ? field : '';
};

function Field({
  label,
  hint,
  invalid,
  children,
}: {
  label: string;
  hint?: string;
  invalid?: boolean;
  children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id} className="field__label">
        {label}
      </label>
      {children({
        id,
        'aria-describedby': hint ? `${id}-hint` : undefined,
        'aria-invalid': invalid || undefined,
      })}
      {hint ? (
        <span
          id={`${id}-hint`}
          className="field__hint"
          style={invalid ? { color: 'var(--danger)' } : undefined}
        >
          {hint}
        </span>
      ) : null}
    </div>
  );
}

function displayName(locale: string, type: 'currency' | 'region', code: string): string {
  try {
    return new Intl.DisplayNames([locale], { type }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The name of a currency, country or time zone next to its code. */
export function settingChoiceLabel(category: string, value: unknown, locale: string): string | null {
  if (category === 'tenant_currency' && text(value, 'iso_code')) {
    const code = text(value, 'iso_code');
    return `${displayName(locale, 'currency', code)} (${code})`;
  }
  if (category === 'tenant_default_timezone') return text(value, 'iana').replaceAll('_', ' ') || null;
  if (category === 'tenant_phone_country_code' && text(value, 'iso_code')) {
    return `${displayName(locale, 'region', text(value, 'iso_code'))} (\u2066${text(value, 'e164_prefix')}\u2069)`;
  }
  return null;
}

const currency: OrganizationSettingEditor = {
  toDraft: (value) => ({ iso_code: text(value, 'iso_code') }),
  toValue: (draft) => (draft.iso_code ? { iso_code: draft.iso_code } : null),
  Fields: function CurrencyFields({ draft, onChange }) {
    const { t, locale } = useI18n();
    // The currencies the platform can round and print.
    const precision = useResolveSettings('currency_precision_policy');
    const known = isRecord(precision.data?.value) ? precision.data.value.currencies : undefined;
    const codes = [...new Set([draft.iso_code ?? '', ...(isRecord(known) ? Object.keys(known) : [])])]
      .filter(Boolean)
      .sort();
    return (
      <Field
        label={t('platformOrganizationSettings.currency')}
        hint={t('platformOrganizationSettings.currencyHint')}
      >
        {(field) => (
          <select
            {...field}
            value={draft.iso_code}
            onChange={(event) => onChange({ iso_code: event.target.value })}
          >
            {codes.map((code) => (
              <option key={code} value={code}>
                {displayName(locale, 'currency', code)} ({code})
              </option>
            ))}
          </select>
        )}
      </Field>
    );
  },
};

const timeZone: OrganizationSettingEditor = {
  toDraft: (value) => ({ iana: text(value, 'iana') }),
  toValue: (draft) => (draft.iana ? { iana: draft.iana } : null),
  Fields: function TimeZoneFields({ draft, onChange }) {
    const { t } = useI18n();
    const zones = [...new Set([draft.iana ?? '', 'UTC', ...Intl.supportedValuesOf('timeZone')])].filter(
      Boolean,
    );
    return (
      <Field
        label={t('platformOrganizationSettings.timeZone')}
        hint={t('platformOrganizationSettings.timeZoneHint')}
      >
        {(field) => (
          <select
            {...field}
            dir="ltr"
            value={draft.iana}
            onChange={(event) => onChange({ iana: event.target.value })}
          >
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        )}
      </Field>
    );
  },
};

const COUNTRY = /^[A-Z]{2}$/;
const PREFIX = /^\+[1-9]\d{0,3}$/;

const phoneCountry: OrganizationSettingEditor = {
  toDraft: (value) => ({ iso_code: text(value, 'iso_code'), e164_prefix: text(value, 'e164_prefix') }),
  toValue: (draft) =>
    COUNTRY.test(draft.iso_code ?? '') && PREFIX.test(draft.e164_prefix ?? '')
      ? { iso_code: draft.iso_code, e164_prefix: draft.e164_prefix }
      : null,
  Fields: function PhoneCountryFields({ draft, onChange }) {
    const { t, locale } = useI18n();
    const code = draft.iso_code ?? '';
    const countryOk = COUNTRY.test(code);
    const prefixOk = PREFIX.test(draft.e164_prefix ?? '');
    return (
      <>
        <Field
          label={t('platformOrganizationSettings.countryCode')}
          invalid={!countryOk}
          hint={
            countryOk
              ? displayName(locale, 'region', code)
              : t('platformOrganizationSettings.countryCodeNeeded')
          }
        >
          {(field) => (
            <input
              {...field}
              type="text"
              dir="ltr"
              maxLength={2}
              value={code}
              onChange={(event) => onChange({ ...draft, iso_code: event.target.value.toUpperCase() })}
            />
          )}
        </Field>
        <Field
          label={t('platformOrganizationSettings.phonePrefix')}
          invalid={!prefixOk}
          hint={prefixOk ? undefined : t('platformOrganizationSettings.phonePrefixNeeded')}
        >
          {(field) => (
            <input
              {...field}
              type="text"
              dir="ltr"
              inputMode="tel"
              maxLength={5}
              value={draft.e164_prefix}
              onChange={(event) => onChange({ ...draft, e164_prefix: event.target.value.trim() })}
            />
          )}
        </Field>
      </>
    );
  },
};

// The same limits as `validate_organization_setting_v1`.
const COMPANY_FIELDS = [
  ['legal_name', 200],
  ['legal_name_ar', 200],
  ['registration_number', 50],
  ['tax_number', 50],
  ['address', 500],
  ['website', 300],
  ['contact_email', 254],
  ['contact_phone', 30],
] as const;
const LEFT_TO_RIGHT = ['registration_number', 'tax_number', 'website', 'contact_email', 'contact_phone'];

function companyFieldInvalid(key: string, value: string): boolean {
  if (key === 'website') return !/^(https:\/\/\S+)?$/.test(value);
  if (key === 'contact_email') return !/^([^@\s]+@[^@\s]+)?$/.test(value);
  return false;
}

const company: OrganizationSettingEditor = {
  toDraft: (value) => Object.fromEntries(COMPANY_FIELDS.map(([key]) => [key, text(value, key)])),
  toValue: (draft) => {
    const filled = COMPANY_FIELDS.map(([key]) => [key, (draft[key] ?? '').trim()] as const).filter(
      ([, v]) => v,
    );
    return filled.some(([key, value]) => companyFieldInvalid(key, value)) ? null : Object.fromEntries(filled);
  },
  Fields: function CompanyFields({ draft, onChange }) {
    const { t } = useI18n();
    const taxHint = useTaxNumberHint(draft.tax_number);
    return COMPANY_FIELDS.map(([key, limit]) => {
      const invalid = companyFieldInvalid(key, (draft[key] ?? '').trim());
      return (
        <Field
          key={key}
          label={t(`platformOrganizationSettings.company.${key}`)}
          invalid={invalid}
          hint={
            invalid
              ? t(`platformOrganizationSettings.${key === 'website' ? 'websiteNeeded' : 'emailNeeded'}`)
              : key === 'tax_number'
                ? (taxHint ?? undefined)
                : undefined
          }
        >
          {(field) => (
            <input
              {...field}
              type="text"
              dir={LEFT_TO_RIGHT.includes(key) ? 'ltr' : 'auto'}
              maxLength={limit}
              value={draft[key] ?? ''}
              onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
            />
          )}
        </Field>
      );
    });
  },
};

function domainsOf(draft: Draft): string[] {
  return [
    ...new Set(
      (draft.domains ?? '')
        .split(/[\s,،]+/)
        .map((domain) => domain.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean),
    ),
  ];
}
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const domainsValid = (domains: string[]) =>
  domains.length <= 50 && domains.every((domain) => DOMAIN.test(domain));

const signIn: OrganizationSettingEditor = {
  toDraft: (value) => {
    const domains = isRecord(value) ? value.allowed_email_domains : undefined;
    return { domains: Array.isArray(domains) ? domains.join('\n') : '' };
  },
  toValue: (draft) => {
    const domains = domainsOf(draft);
    return domainsValid(domains) ? { allowed_email_domains: domains } : null;
  },
  Fields: function SignInFields({ draft, onChange }) {
    const { t } = useI18n();
    const invalid = !domainsValid(domainsOf(draft));
    return (
      <Field
        label={t('platformOrganizationSettings.domains')}
        invalid={invalid}
        hint={t(`platformOrganizationSettings.${invalid ? 'domainsNeeded' : 'domainsHint'}`)}
      >
        {(field) => (
          <textarea
            {...field}
            dir="ltr"
            rows={4}
            spellCheck={false}
            placeholder={t('platformOrganizationSettings.domainsPlaceholder')}
            value={draft.domains}
            onChange={(event) => onChange({ domains: event.target.value })}
          />
        )}
      </Field>
    );
  },
};

export const ORGANIZATION_SETTING_EDITORS: Record<string, OrganizationSettingEditor | undefined> = {
  tenant_currency: currency,
  tenant_default_timezone: timeZone,
  tenant_phone_country_code: phoneCountry,
  organization_business_profile: company,
  organization_sign_in_policy: signIn,
};

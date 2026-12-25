// Recipient fields shared by the create shipment dialog and the recipient form in the shipment panel.
import { useMemo, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { getLookups } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useT } from '@/lib/i18n';
import { normalizePhoneForMatch, phonePlaceholder } from '@/lib/phone';
import { useResolveSettings } from '@/lib/queries';
import './shipment-create.css';

export const RECIPIENT_FIELD = {
  search: 'shipment-create-recipient-search',
  existing: 'shipment-create-recipient',
  name: 'shipment-new-recipient-name',
  phone: 'shipment-new-recipient-phone',
  email: 'shipment-new-recipient-email',
  language: 'shipment-new-recipient-lang',
} as const;

export type RecipientMode = 'existing' | 'new';

export interface RecipientOption {
  id: string;
  name: string;
  client_id?: string | null;
  phone_number?: string | null;
  phone?: string | null;
  external_id?: string | null;
}

/** The attributes a control needs: id, class, and whether it is required or in error. */
export type FieldControl = (
  id: string,
  required?: boolean,
) => {
  id: string;
  className: string;
  'aria-required'?: true;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
};

export function fieldControl(errorField: string | undefined, errorId: string): FieldControl {
  return (id, required = false) => ({
    id,
    className: 'shipment-create__control',
    'aria-required': required || undefined,
    'aria-invalid': errorField === id || undefined,
    'aria-describedby': errorField === id ? errorId : undefined,
  });
}

export function lookupDefaultValue(category: string): string | null {
  const list = (getLookups(category) ?? []) as Array<{ value: string; is_default?: boolean }>;
  return list.find((row) => row.is_default)?.value ?? null;
}

export const defaultRecipientLanguage = () => lookupDefaultValue('language_code') ?? '';

export function findMatchingRecipient<T extends RecipientOption>(
  recipients: T[],
  phoneNumber: string,
  externalId = '',
): T | null {
  const phone = normalizePhoneForMatch(phoneNumber);
  const external = externalId.trim().toLowerCase();
  return (
    recipients.find(
      (recipient) =>
        (phone && normalizePhoneForMatch(recipient.phone_number ?? recipient.phone) === phone) ||
        (external &&
          String(recipient.external_id ?? '')
            .trim()
            .toLowerCase() === external),
    ) ?? null
  );
}

export function Field({
  id,
  label,
  required,
  span,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  span?: 'half' | 'full';
  children: ReactNode;
}) {
  return (
    <div className={`shipment-create__field${span ? ` shipment-create__field--${span}` : ''}`}>
      <div className="shipment-create__label">
        <label htmlFor={id}>{label}</label>
        {required ? <span aria-hidden="true">*</span> : null}
      </div>
      {children}
    </div>
  );
}

export function RecipientModeSwitch({
  mode,
  onChange,
  existingDisabled,
}: {
  mode: RecipientMode;
  onChange: (mode: RecipientMode) => void;
  existingDisabled: boolean;
}) {
  const t = useT();
  return (
    <div role="group" aria-label={t('shipments.create.recipientMode')} className="shipment-create__modes">
      <Button
        label={t('shipments.create.existing')}
        className={mode === 'existing' ? 'is-selected' : undefined}
        ariaPressed={mode === 'existing'}
        onClick={() => onChange('existing')}
        disabled={existingDisabled}
      />
      <Button
        label={t('shipments.create.newRecipient')}
        className={mode === 'new' ? 'is-selected' : undefined}
        capability={CAP.RECIPIENTS_WRITE}
        ariaPressed={mode === 'new'}
        onClick={() => onChange('new')}
      />
    </div>
  );
}

const optionLabel = (recipient: RecipientOption) =>
  [recipient.name, recipient.phone_number ?? recipient.phone, recipient.external_id]
    .filter(Boolean)
    .join(' · ');

export function ExistingRecipientFields({
  recipients,
  value,
  onChange,
  search,
  onSearch,
  onCreateNew,
  control,
  placeholder,
}: {
  recipients: RecipientOption[];
  value: string;
  onChange: (recipientId: string) => void;
  search: string;
  onSearch: (text: string) => void;
  onCreateNew: () => void;
  control: FieldControl;
  /** Shown while nothing is chosen. */
  placeholder?: string;
}) {
  const t = useT();
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return recipients;
    return recipients.filter((recipient) =>
      [recipient.name, recipient.phone_number, recipient.phone, recipient.external_id].some((text) =>
        String(text ?? '')
          .toLowerCase()
          .includes(needle),
      ),
    );
  }, [recipients, search]);
  const options = useMemo(() => {
    // The chosen recipient stays listed when the search leaves it out.
    const chosen = recipients.find((recipient) => recipient.id === value);
    return !chosen || matches.includes(chosen) ? matches : [chosen, ...matches];
  }, [recipients, matches, value]);

  return (
    <div className="shipment-create__fields">
      <Field id={RECIPIENT_FIELD.search} label={t('shipments.create.find')} span="half">
        <input
          {...control(RECIPIENT_FIELD.search)}
          aria-label={t('shipments.create.findRecipient')}
          placeholder={t('shipments.create.namePhoneOrExternalId')}
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
        {search.trim() && matches.length === 0 ? (
          <div className="shipment-create__hint shipment-create__hint--row">
            <span>{t('shipments.create.noMatchingRecipientForThis')}</span>
            <Button
              label={t('shipments.create.createNew')}
              kind="ghost"
              size="sm"
              capability={CAP.RECIPIENTS_WRITE}
              onClick={onCreateNew}
            />
          </div>
        ) : null}
      </Field>
      <Field id={RECIPIENT_FIELD.existing} label={t('shipments.common.recipient')} required span="half">
        <select
          {...control(RECIPIENT_FIELD.existing, true)}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {placeholder ? (
            <option value="" disabled>
              {placeholder}
            </option>
          ) : null}
          {options.map((recipient) => (
            <option key={recipient.id} value={recipient.id}>
              {optionLabel(recipient)}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

export interface RecipientContactDraft {
  name: string;
  phone_number: string;
  email: string;
}

export function RecipientContactFields({
  draft,
  onChange,
  tenantId,
  control,
}: {
  draft: RecipientContactDraft;
  onChange: (key: keyof RecipientContactDraft, value: string) => void;
  tenantId: string | null | undefined;
  control: FieldControl;
}) {
  const t = useT();
  const policy = useResolveSettings(
    'tenant_phone_country_code',
    tenantId ? { organization_id: tenantId } : undefined,
  );
  const prefix = (policy.data?.value as { e164_prefix?: string } | undefined)?.e164_prefix;
  return (
    <>
      <Field id={RECIPIENT_FIELD.name} label={t('shipments.create.recipientName')} required span="half">
        <input
          {...control(RECIPIENT_FIELD.name, true)}
          value={draft.name}
          onChange={(event) => onChange('name', event.target.value)}
        />
      </Field>
      <Field id={RECIPIENT_FIELD.phone} label={t('shipments.create.recipientPhone')} required span="half">
        <input
          {...control(RECIPIENT_FIELD.phone, true)}
          type="tel"
          placeholder={phonePlaceholder(prefix)}
          value={draft.phone_number}
          onChange={(event) => onChange('phone_number', event.target.value)}
        />
      </Field>
      <Field id={RECIPIENT_FIELD.email} label={t('shipments.create.recipientEmail')} span="half">
        <input
          {...control(RECIPIENT_FIELD.email)}
          type="email"
          value={draft.email}
          onChange={(event) => onChange('email', event.target.value)}
        />
      </Field>
    </>
  );
}

export function RecipientLanguageField({
  value,
  onChange,
  control,
}: {
  value: string;
  onChange: (value: string) => void;
  control: FieldControl;
}) {
  const t = useT();
  const options = (getLookups('language_code') ?? []) as Array<{ value: string; label: string }>;
  return (
    <Field id={RECIPIENT_FIELD.language} label={t('shipments.common.language')} span="half">
      <select
        {...control(RECIPIENT_FIELD.language)}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

// Adds a recipient to a shipment, or replaces the one it has.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { lookupRow, type ShipmentSetRecipientArgs, type ShipmentSetRecipientResult } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { isE164PhoneNumber } from '@/lib/phone';
import { useCompleteResourceList, useShipmentSetRecipient } from '@/lib/queries';
import {
  ExistingRecipientFields,
  Field,
  RECIPIENT_FIELD,
  RecipientContactFields,
  RecipientLanguageField,
  RecipientModeSwitch,
  defaultRecipientLanguage,
  fieldControl,
  findMatchingRecipient,
  type RecipientMode,
  type RecipientOption,
} from './recipient-fields';
import type { Shipment } from './shipments';
import './recipient-form.css';

const ERROR_ID = 'shipment-recipient-error';
const REASON_ID = 'shipment-recipient-reason';

/** Server error codes, and the field that fixes each one. The form's own checks use the same codes. */
const ERRORS: Record<string, { message: string; field?: string }> = {
  recipient_required: { message: 'shipments.recipient.chooseRequired', field: RECIPIENT_FIELD.existing },
  reason_required: { message: 'shipments.recipient.reasonRequired', field: REASON_ID },
  recipient_name_required: { message: 'shipments.recipient.nameRequired', field: RECIPIENT_FIELD.name },
  recipient_phone_required: { message: 'shipments.recipient.phoneRequired', field: RECIPIENT_FIELD.phone },
  recipient_phone_invalid: { message: 'shipments.recipient.phoneInvalid', field: RECIPIENT_FIELD.phone },
  recipient_language_invalid: {
    message: 'shipments.recipient.languageInvalid',
    field: RECIPIENT_FIELD.language,
  },
  recipient_phone_exists: { message: 'shipments.recipient.phoneExists', field: RECIPIENT_FIELD.phone },
  recipient_not_found: { message: 'shipments.recipient.notFound', field: RECIPIENT_FIELD.existing },
  idempotency_key_conflict: { message: 'shipments.recipient.conflict' },
  idempotency_key_required: { message: 'shipments.recipient.invalidRequest' },
  invalid_request: { message: 'shipments.recipient.invalidRequest' },
  shipment_mutation_blocked: { message: 'shipments.recipient.locked' },
  invalid_operation: { message: 'shipments.recipient.locked' },
  denied: { message: 'shipments.recipient.denied' },
};

interface FormError {
  code: string;
  recipientId?: string;
  shipmentStatus?: string;
}

function formError(error: unknown): FormError {
  const { code, message, recipient_id, shipment_status } = (error ?? {}) as {
    code?: string;
    message?: string;
    recipient_id?: string;
    shipment_status?: string;
  };
  // Access refusals arrive as a database message, not as a code in the reply.
  const denied =
    code === '42501' ||
    code === 'capability_denied' ||
    /capability|permission denied|forbidden|requires authenticated/i.test(message ?? '');
  return {
    code: denied ? 'denied' : (code ?? 'unknown'),
    recipientId: recipient_id,
    shipmentStatus: shipment_status,
  };
}

/** Why the status policy keeps the recipient as it is. */
export function recipientLockedText(status: string | null | undefined, t: Translate): string {
  if (!status) return t('shipments.recipient.locked');
  const label = (lookupRow('shipment_status', status) as { label?: string } | null)?.label;
  return fill(t('shipments.recipient.lockedByStatus'), { status: label ?? status.replace(/_/g, ' ') });
}

export function RecipientForm({
  shipment,
  currentRecipientName,
  onSaved,
  onClose,
}: {
  shipment: Shipment;
  currentRecipientName?: string | null;
  onSaved: (result: ShipmentSetRecipientResult) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const canCreate = useCapability(CAP.RECIPIENTS_WRITE);
  const save = useShipmentSetRecipient();
  const clientId = typeof shipment.client_id === 'string' ? shipment.client_id : '';
  const recipientsQuery = useCompleteResourceList<RecipientOption>(
    'recipients',
    { filter: { client_id: clientId } },
    { enabled: Boolean(clientId) },
  );
  const recipients = useMemo(
    () => (recipientsQuery.data?.rows ?? []).filter((row) => row.client_id === clientId),
    [recipientsQuery.data, clientId],
  );
  const choices = recipients.filter((row) => row.id !== shipment.recipient_id);
  const noChoices = recipientsQuery.isSuccess && choices.length === 0;

  const [chosenMode, setMode] = useState<RecipientMode | null>(null);
  const mode = chosenMode ?? (noChoices && canCreate ? 'new' : 'existing');
  const [recipientId, setRecipientId] = useState('');
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState(() => ({
    name: '',
    phone_number: '',
    email: '',
    preferred_language: defaultRecipientLanguage(),
  }));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<FormError | null>(null);
  // One key per content, so sending the same details again after a lost reply cannot apply twice.
  const attempt = useRef<{ content: string; key: string } | null>(null);

  const errorEntry = error ? ERRORS[error.code] : undefined;
  const errorField = errorEntry?.field;
  const control = fieldControl(errorField, ERROR_ID);

  // Moves focus to the field an error belongs to, or to the picker after "Use this recipient".
  const [focusId, setFocusId] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!focusId) return undefined;
    const frame = window.requestAnimationFrame(() => document.getElementById(focusId.id)?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [focusId]);

  // The phone match the lists already show, or the one the server found.
  const match =
    mode === 'new' ? (findMatchingRecipient(recipients, draft.phone_number)?.id ?? error?.recipientId) : null;
  const matchIsCurrent = Boolean(match) && match === shipment.recipient_id;

  function errorText({ code, shipmentStatus }: FormError): string {
    if (code === 'shipment_status_not_allowed') return recipientLockedText(shipmentStatus, t);
    if (code === 'recipient_phone_exists') {
      if (matchIsCurrent) return t('shipments.recipient.phoneIsCurrent');
      if (!match) return t('shipments.recipient.phoneExistsHidden');
    }
    return t(ERRORS[code]?.message ?? 'shipments.recipient.saveFailed');
  }

  function fail(next: FormError) {
    setError(next);
    const field = ERRORS[next.code]?.field;
    if (field) setFocusId({ id: field });
  }

  function change(apply: () => void) {
    setError(null);
    apply();
  }

  function invalidCode(): string | null {
    if (mode === 'existing') {
      if (!recipientId) return 'recipient_required';
    } else {
      if (!draft.name.trim()) return 'recipient_name_required';
      if (!draft.phone_number.trim()) return 'recipient_phone_required';
      if (!isE164PhoneNumber(draft.phone_number)) return 'recipient_phone_invalid';
      if (match) return 'recipient_phone_exists';
    }
    return reason.trim() ? null : 'reason_required';
  }

  async function submit() {
    if (save.isPending) return;
    const invalid = invalidCode();
    if (invalid) {
      fail({ code: invalid });
      return;
    }
    const email = draft.email.trim();
    const content = {
      shipment_id: shipment.id,
      reason: reason.trim(),
      ...(mode === 'existing'
        ? { recipient_id: recipientId }
        : {
            new_recipient: {
              name: draft.name.trim(),
              phone_number: draft.phone_number.trim(),
              ...(email ? { email } : {}),
              ...(draft.preferred_language ? { preferred_language: draft.preferred_language } : {}),
            },
          }),
    };
    const serialized = JSON.stringify(content);
    if (attempt.current?.content !== serialized) {
      attempt.current = { content: serialized, key: crypto.randomUUID() };
    }
    const args: ShipmentSetRecipientArgs = { ...content, idempotency_key: attempt.current.key };
    setError(null);
    try {
      onSaved(await save.mutateAsync(args));
    } catch (cause) {
      const next = formError(cause);
      if (next.code === 'idempotency_key_conflict') attempt.current = null;
      if (next.code === 'recipient_phone_exists' || next.code === 'recipient_not_found') {
        void recipientsQuery.refetch();
      }
      fail(next);
    }
  }

  function pickMatch() {
    if (!match) return;
    change(() => {
      setMode('existing');
      setRecipientId(match);
      setSearch('');
    });
    setFocusId({ id: RECIPIENT_FIELD.existing });
  }

  // A recipient the server just named may not be in the loaded list yet.
  const options =
    recipientId && !choices.some((row) => row.id === recipientId)
      ? [{ id: recipientId, name: draft.phone_number.trim() }, ...choices]
      : choices;

  return (
    <Modal
      open
      title={t(shipment.recipient_id ? 'shipments.recipient.change' : 'shipments.recipient.add')}
      className="shipment-create recipient-form"
      onClose={() => {
        if (!save.isPending) onClose();
      }}
      footer={
        <>
          {error ? (
            <p id={ERROR_ID} role="alert" className="shipment-create__error">
              {errorText(error)}
            </p>
          ) : (
            <p className="shipment-create__note">{t('shipments.create.requiredHint')}</p>
          )}
          <Button label={t('common.cancel')} kind="ghost" onClick={onClose} disabled={save.isPending} />
          <Button
            label={t(save.isPending ? 'shipments.recipient.saving' : 'shipments.recipient.save')}
            kind="primary"
            onClick={() => void submit()}
            disabled={save.isPending}
          />
        </>
      }
    >
      <div className="shipment-create__group-body recipient-form__body">
        {shipment.recipient_id ? (
          <div className="shipment-panel__note" role="note">
            {currentRecipientName ? (
              <p>
                {t('shipments.recipient.currentRecipient')}{' '}
                <strong>
                  <bdi>{currentRecipientName}</bdi>
                </strong>
              </p>
            ) : null}
            <p>{t('shipments.recipient.changeEffect')}</p>
          </div>
        ) : null}
        <RecipientModeSwitch
          mode={mode}
          onChange={(next) => change(() => setMode(next))}
          existingDisabled={noChoices && mode === 'new'}
        />
        {canCreate ? null : (
          <p className="shipment-create__hint">{t('shipments.recipient.noRecipientPermission')}</p>
        )}
        {mode === 'new' ? (
          <div className="shipment-create__fields">
            <RecipientContactFields
              draft={draft}
              onChange={(key, value) => change(() => setDraft((prev) => ({ ...prev, [key]: value })))}
              tenantId={shipment.organization_id}
              control={control}
            />
            <RecipientLanguageField
              value={draft.preferred_language}
              onChange={(value) => change(() => setDraft((prev) => ({ ...prev, preferred_language: value })))}
              control={control}
            />
            {match && !matchIsCurrent ? (
              <div className="shipment-create__field--full shipment-create__hint shipment-create__hint--row shipment-create__hint--warn">
                <span>{t('shipments.recipient.phoneExists')}</span>
                <Button label={t('shipments.recipient.useThisRecipient')} size="sm" onClick={pickMatch} />
              </div>
            ) : null}
          </div>
        ) : recipientsQuery.isLoading ? (
          <StateView kind="loading" />
        ) : recipientsQuery.isError || !clientId ? (
          <StateView
            kind="error"
            title={t('shipments.recipient.listUnavailable')}
            onRetry={clientId ? () => void recipientsQuery.refetch() : undefined}
          />
        ) : options.length === 0 ? (
          <p className="shipment-create__hint">{t('shipments.recipient.noneForClient')}</p>
        ) : (
          <ExistingRecipientFields
            recipients={options}
            value={recipientId}
            onChange={(id) => change(() => setRecipientId(id))}
            search={search}
            onSearch={(text) => change(() => setSearch(text))}
            onCreateNew={() => change(() => setMode('new'))}
            control={control}
            placeholder={t('shipments.recipient.choose')}
          />
        )}
        <Field id={REASON_ID} label={t('shipments.recipient.reason')} required span="full">
          <input
            {...control(REASON_ID, true)}
            value={reason}
            onChange={(event) => change(() => setReason(event.target.value))}
          />
        </Field>
      </div>
    </Modal>
  );
}

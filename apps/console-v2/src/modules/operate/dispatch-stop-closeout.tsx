// dispatch-stop-closeout.tsx — the "Close stop" form: outcome, proof, payment and the closeout write.
import type { ClipboardEvent, DragEvent } from 'react';
import { Button } from '@/components/Button';
import { ConflictSlot } from '@/components/LiveStatus';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import type { UseModalHandle } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill, type Translate, type useI18n } from '@/lib/i18n';
import { humanizeToken } from '@/lib/display-text';
import { registerConsoleProofArtifact } from '@/lib/proof-artifacts';
import { lookupRow, RouteStopCloseoutPendingError } from '@/lib/api';
import type { useTransitionTask } from '@/lib/queries';
import {
  buildRouteStopCloseoutPayload,
  cleanOptionalText,
  defaultLookupValue,
  routeStopCodPreview,
  sortedLookupOptions,
  taskActionNextStatus,
  type RouteStopRow,
  type RouteStopTaskRow,
  type routeStopPodProofRequirements,
} from './dispatch-model';

export interface StopCloseoutModalOptions {
  stop: RouteStopRow;
  task: RouteStopTaskRow;
  expectedCod: number | null;
  currency: string | null;
  fieldId: string;
  modal: UseModalHandle;
  organizationId: string;
  podPolicyLoading: boolean;
  podProofRequirements: ReturnType<typeof routeStopPodProofRequirements>;
  transitionTask: ReturnType<typeof useTransitionTask>;
  disabledReasonForStop: (stop: RouteStopRow) => string | undefined;
  /** Tracks the stop row the form was opened on, for the edit conflict notice. */
  onBaselineChange: (open: boolean) => void;
  onOpenProof: () => void;
  /** Reads the closeout back from the server and refreshes Dispatch; throws when it did not land. */
  onSaved: () => Promise<void>;
  t: Translate;
  tCount: ReturnType<typeof useI18n>['tCount'];
}

export function openStopCloseoutModal({
  stop,
  task,
  expectedCod,
  currency,
  fieldId,
  modal,
  organizationId,
  podPolicyLoading,
  podProofRequirements,
  transitionTask,
  disabledReasonForStop,
  onBaselineChange,
  onOpenProof,
  onSaved,
  t,
  tCount,
}: StopCloseoutModalOptions): void {
  const stopTenantReason = disabledReasonForStop(stop);
  if (stopTenantReason) {
    pushToast(stopTenantReason, 'warn');
    return;
  }
  let completionKind = defaultLookupValue('delivery_completion_kind');
  let handoverMode = defaultLookupValue('delivery_handover_mode');
  let deliveredBoxNumbers = '';
  const hasExpectedCod = Number(expectedCod ?? 0) > 0;
  let paymentOutcome = '';
  let paymentMethod = hasExpectedCod ? defaultLookupValue('payment_collection_method') : '';
  let paymentAmount = '';
  let receiptContext = '';
  let recipientName = '';
  let recipientClass = '';
  let recipientIdentityKind = '';
  let recipientIdentityLast4 = '';
  let otpLast4 = '';
  let signatureArtifactId = '';
  let photoArtifactId = '';
  let signatureFile: File | null = null;
  let photoFile: File | null = null;
  let closeoutSubmitInFlight = false;
  let signatureFileNameNode: HTMLSpanElement | null = null;
  let photoFileNameNode: HTMLSpanElement | null = null;
  let proofLatitude = '';
  let proofLongitude = '';
  let proofAccuracyM = '';
  let notes = '';
  let failureReason = '';
  const closeoutDraft = { failureReason: '', notes: '' };
  const completionOptions = sortedLookupOptions('delivery_completion_kind');
  const failureReasonOptions = sortedLookupOptions('dispatch_exception_reason');
  const handoverModeOptions = sortedLookupOptions('delivery_handover_mode');
  const paymentOutcomeOptions = sortedLookupOptions('payment_collection_outcome');
  const paymentMethodOptions = sortedLookupOptions('payment_collection_method');
  let codPreviewNode: HTMLDivElement | null = null;
  const updateCodPreview = () => {
    if (!codPreviewNode) return;
    const preview = routeStopCodPreview(
      expectedCod,
      currency,
      paymentOutcome,
      paymentAmount,
      receiptContext,
      t,
    );
    codPreviewNode.textContent = preview.label;
    codPreviewNode.dataset.tone = preview.tone;
  };
  const proofFileFromTransfer = (files: FileList | File[]) =>
    Array.from(files).find((file) => file.type.startsWith('image/') || file.type === 'application/pdf') ??
    null;
  const applyProofFile = (kind: 'signature' | 'photo', file: File | null) => {
    if (kind === 'signature') {
      signatureFile = file;
      if (signatureFileNameNode) {
        signatureFileNameNode.textContent = file
          ? fill(t('dispatch.closeout.fileSelected'), { name: file.name })
          : t('dispatch.closeout.signatureHint');
        signatureFileNameNode.dataset.ready = file ? 'true' : 'false';
      }
      signatureArtifactId = '';
      return;
    }
    photoFile = file;
    photoArtifactId = '';
    if (photoFileNameNode) {
      photoFileNameNode.textContent = file
        ? fill(t('dispatch.closeout.fileSelected'), { name: file.name })
        : t('dispatch.closeout.photoHint');
      photoFileNameNode.dataset.ready = file ? 'true' : 'false';
    }
  };
  const pasteProofFile = (kind: 'signature' | 'photo', event: ClipboardEvent<HTMLDivElement>) => {
    const file = proofFileFromTransfer(event.clipboardData.files);
    if (!file) return;
    event.preventDefault();
    applyProofFile(kind, file);
  };
  const dropProofFile = (kind: 'signature' | 'photo', event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const file = proofFileFromTransfer(event.dataTransfer.files);
    if (!file) {
      pushToast(t('dispatch.toast.dropProof'), 'warn');
      return;
    }
    applyProofFile(kind, file);
  };
  onBaselineChange(true);
  modal.open({
    title: fill(t('dispatch.closeout.title'), { seq: stop.sequence_order }),
    onClose: () => onBaselineChange(false),
    body: (
      <div data-testid="route-stop-closeout-modal">
        <ConflictSlot />
        <p className="state__hint" style={{ margin: '0 0 10px' }}>
          {t('dispatch.closeout.intro')}
        </p>
        <p
          className="state__hint"
          data-testid="route-stop-pod-policy-requirements"
          style={{ margin: '0 0 10px' }}
        >
          {podPolicyLoading ? t('dispatch.pod.loading') : podProofRequirements.label}
        </p>
        <div className="field">
          <label htmlFor={`${fieldId}-completion-kind`} className="field__label">
            {t('dispatch.closeout.completionKind')}
          </label>
          <select
            id={`${fieldId}-completion-kind`}
            data-testid="route-stop-completion-kind"
            defaultValue={completionKind}
            onChange={(e) => {
              completionKind = e.target.value;
            }}
          >
            {completionOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-failure-reason`} className="field__label">
            {t('dispatch.closeout.failureReason')}
          </label>
          <select
            id={`${fieldId}-failure-reason`}
            data-testid="route-stop-failure-reason"
            defaultValue=""
            onChange={(e) => {
              failureReason = e.target.value;
              closeoutDraft.failureReason = e.target.value;
            }}
          >
            <option value="">{t('dispatch.closeout.noneCompleted')}</option>
            {failureReasonOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          {failureReasonOptions.length ? (
            <div className="inline-actions" style={{ marginTop: '6px' }}>
              {failureReasonOptions.slice(0, 8).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-testid={`route-stop-failure-reason-button-${option.value}`}
                  onClick={(event) => {
                    failureReason = option.value;
                    closeoutDraft.failureReason = option.value;
                    const select = document.querySelector(
                      '[data-testid="route-stop-failure-reason"]',
                    ) as HTMLSelectElement | null;
                    if (select) select.value = option.value;
                    event.currentTarget
                      .closest('[role="dialog"]')
                      ?.setAttribute('data-failure-reason', option.value);
                    event.currentTarget
                      .closest('.inline-actions')
                      ?.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')
                      .forEach((button) => button.setAttribute('aria-pressed', 'false'));
                    event.currentTarget.setAttribute('aria-pressed', 'true');
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {handoverModeOptions.length ? (
          <div className="field">
            <label htmlFor={`${fieldId}-handover-mode`} className="field__label">
              {t('dispatch.closeout.handoverMode')}
            </label>
            <select
              id={`${fieldId}-handover-mode`}
              data-testid="route-stop-handover-mode"
              defaultValue={handoverMode}
              onChange={(e) => {
                handoverMode = e.target.value;
              }}
            >
              {handoverModeOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <StateView
            kind="error"
            title={t('dispatch.closeout.handoverMissingTitle')}
            hint={t('dispatch.closeout.handoverMissingHint')}
          />
        )}
        <div className="field">
          <label htmlFor={`${fieldId}-delivered-boxes`} className="field__label">
            {t('dispatch.closeout.deliveredBoxes')}
          </label>
          <input
            id={`${fieldId}-delivered-boxes`}
            data-testid="route-stop-delivered-boxes"
            placeholder="1 2"
            onChange={(e) => {
              deliveredBoxNumbers = e.target.value;
            }}
          />
        </div>
        <div
          className="state__hint"
          data-testid="route-stop-cod-preview"
          ref={(node) => {
            codPreviewNode = node;
            updateCodPreview();
          }}
          style={{ margin: '8px 0' }}
        >
          {routeStopCodPreview(expectedCod, currency, paymentOutcome, paymentAmount, receiptContext, t).label}
        </div>
        {hasExpectedCod ? (
          <>
            <div className="field">
              <label htmlFor={`${fieldId}-payment-outcome`} className="field__label">
                {t('dispatch.closeout.paymentOutcome')}
              </label>
              <select
                id={`${fieldId}-payment-outcome`}
                data-testid="route-stop-payment-outcome"
                defaultValue={paymentOutcome}
                onChange={(e) => {
                  paymentOutcome = e.target.value;
                  updateCodPreview();
                }}
              >
                <option value="">{t('dispatch.closeout.selectOutcome')}</option>
                {paymentOutcomeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${fieldId}-payment-method`} className="field__label">
                {t('dispatch.closeout.paymentMethod')}
              </label>
              <select
                id={`${fieldId}-payment-method`}
                data-testid="route-stop-payment-method"
                defaultValue={paymentMethod}
                onChange={(e) => {
                  paymentMethod = e.target.value;
                }}
              >
                {paymentMethodOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${fieldId}-collected-amount`} className="field__label">
                {t('dispatch.closeout.collectedAmount')}
              </label>
              <input
                id={`${fieldId}-collected-amount`}
                data-testid="route-stop-payment-amount"
                inputMode="decimal"
                pattern="^[0-9]+([.][0-9]{1,2})?$"
                defaultValue={paymentAmount}
                onChange={(e) => {
                  paymentAmount = e.target.value;
                  updateCodPreview();
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={`${fieldId}-receipt-context`} className="field__label">
                {t('dispatch.closeout.receiptContext')}
              </label>
              <input
                id={`${fieldId}-receipt-context`}
                data-testid="route-stop-payment-receipt"
                placeholder={t('dispatch.closeout.receiptPlaceholder')}
                onChange={(e) => {
                  receiptContext = e.target.value;
                  updateCodPreview();
                }}
              />
            </div>
          </>
        ) : null}
        <div className="field">
          <label htmlFor={`${fieldId}-recipient-name`} className="field__label">
            {t('dispatch.closeout.recipientName')}
          </label>
          <input
            id={`${fieldId}-recipient-name`}
            data-testid="route-stop-recipient-name"
            placeholder={t('dispatch.closeout.recipientNamePlaceholder')}
            onChange={(e) => {
              recipientName = e.target.value;
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-recipient-class`} className="field__label">
            {t('dispatch.closeout.recipientClass')}
          </label>
          <input
            id={`${fieldId}-recipient-class`}
            data-testid="route-stop-recipient-class"
            placeholder={t('dispatch.closeout.recipientClassPlaceholder')}
            onChange={(e) => {
              recipientClass = e.target.value;
            }}
          />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
          <div className="field">
            <label htmlFor={`${fieldId}-identity-type`} className="field__label">
              {t('dispatch.closeout.identityType')}
            </label>
            <input
              id={`${fieldId}-identity-type`}
              data-testid="route-stop-identity-kind"
              placeholder={'national_id' /* i18n-literal-ok: identity kind token */}
              onChange={(e) => {
                recipientIdentityKind = e.target.value;
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-identity-last4`} className="field__label">
              {t('dispatch.closeout.identityLast4')}
            </label>
            <input
              id={`${fieldId}-identity-last4`}
              data-testid="route-stop-identity-last4"
              inputMode="text"
              maxLength={12}
              placeholder="1234"
              onChange={(e) => {
                recipientIdentityLast4 = e.target.value;
              }}
            />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
          <div className="field">
            <label htmlFor={`${fieldId}-otp-last4`} className="field__label">
              {t('dispatch.closeout.otpLast4')}
            </label>
            <input
              id={`${fieldId}-otp-last4`}
              data-testid="route-stop-otp-last4"
              inputMode="text"
              maxLength={12}
              placeholder="4321"
              onChange={(e) => {
                otpLast4 = e.target.value;
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-signature-proof`} className="field__label">
              {t('dispatch.closeout.signatureProof')}
            </label>
            <div
              data-testid="route-stop-signature-proof-dropzone"
              role="button"
              tabIndex={0}
              onPaste={(event) => pasteProofFile('signature', event)}
              onDrop={(event) => dropProofFile('signature', event)}
              onDragOver={(event) => event.preventDefault()}
              style={{
                display: 'grid',
                gap: 6,
                padding: '8px',
                border: '1px dashed var(--line)',
                borderRadius: 8,
                background: 'var(--paper-3)',
              }}
            >
              <input
                id={`${fieldId}-signature-proof`}
                data-testid="route-stop-signature-file"
                type="file"
                accept="image/*,application/pdf"
                onChange={(e) => {
                  applyProofFile('signature', e.target.files?.[0] ?? null);
                }}
              />
              <span
                className="field__hint"
                data-testid="route-stop-signature-file-name"
                data-ready="false"
                ref={(node) => {
                  signatureFileNameNode = node;
                }}
              >
                {t('dispatch.closeout.signatureHint')}
              </span>
            </div>
          </div>
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-photo-proof`} className="field__label">
            {t('dispatch.closeout.photoProof')}
          </label>
          <div
            data-testid="route-stop-photo-proof-dropzone"
            role="button"
            tabIndex={0}
            onPaste={(event) => pasteProofFile('photo', event)}
            onDrop={(event) => dropProofFile('photo', event)}
            onDragOver={(event) => event.preventDefault()}
            style={{
              display: 'grid',
              gap: 6,
              padding: '8px',
              border: '1px dashed var(--line)',
              borderRadius: 8,
              background: 'var(--paper-3)',
            }}
          >
            <input
              id={`${fieldId}-photo-proof`}
              data-testid="route-stop-photo-file"
              type="file"
              accept="image/*,application/pdf"
              onChange={(e) => {
                applyProofFile('photo', e.target.files?.[0] ?? null);
              }}
            />
            <span
              className="field__hint"
              data-testid="route-stop-photo-file-name"
              data-ready="false"
              ref={(node) => {
                photoFileNameNode = node;
              }}
            >
              {t('dispatch.closeout.photoHint')}
            </span>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
          <div className="field">
            <label htmlFor={`${fieldId}-latitude`} className="field__label">
              {t('dispatch.closeout.latitude')}
            </label>
            <input
              id={`${fieldId}-latitude`}
              data-testid="route-stop-proof-latitude"
              type="number"
              step="0.000001"
              placeholder="24.7136"
              onChange={(e) => {
                proofLatitude = e.target.value;
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-longitude`} className="field__label">
              {t('dispatch.closeout.longitude')}
            </label>
            <input
              id={`${fieldId}-longitude`}
              data-testid="route-stop-proof-longitude"
              type="number"
              step="0.000001"
              placeholder="46.6753"
              onChange={(e) => {
                proofLongitude = e.target.value;
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-accuracy`} className="field__label">
              {t('dispatch.closeout.accuracy')}
            </label>
            <input
              id={`${fieldId}-accuracy`}
              data-testid="route-stop-proof-accuracy"
              type="number"
              min="0"
              step="1"
              placeholder="8"
              onChange={(e) => {
                proofAccuracyM = e.target.value;
              }}
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-notes`} className="field__label">
            {t('dispatch.closeout.notes')}
          </label>
          <textarea
            id={`${fieldId}-notes`}
            rows={3}
            data-testid="route-stop-closeout-notes"
            onChange={(e) => {
              notes = e.target.value;
              closeoutDraft.notes = e.target.value;
            }}
          />
        </div>
      </div>
    ),
    footer: (
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
        <Button label={t('common.cancel')} kind="ghost" onClick={() => modal.close()} />
        <Button
          label={t('dispatch.closeout.viewProof')}
          iconName="eye"
          kind="ghost"
          capability={CAP.SHIPMENTS_READ}
          onClick={() => {
            modal.close();
            onOpenProof();
          }}
        />
        <Button
          label={t('dispatch.closeout.submit')}
          iconName="check"
          kind="primary"
          capability={CAP.TASKS_COMPLETE}
          disabled={transitionTask.isPending || !handoverModeOptions.length || podPolicyLoading}
          title={
            !handoverModeOptions.length
              ? t('dispatch.closeout.handoverLookupRequired')
              : podPolicyLoading
                ? t('dispatch.closeout.policyLoading')
                : undefined
          }
          onClick={async () => {
            if (closeoutSubmitInFlight) {
              pushToast(t('dispatch.toast.closeoutSaving'), 'warn');
              return;
            }
            const stopTenantReason = disabledReasonForStop(stop);
            if (stopTenantReason) {
              pushToast(stopTenantReason, 'warn');
              return;
            }
            const nextStatus = taskActionNextStatus('resolve');
            if (!nextStatus) {
              pushToast(t('dispatch.toast.nextStatusMissing'), 'danger');
              return;
            }
            try {
              const selectedFailureReason =
                cleanOptionalText(
                  (document.querySelector('[role="dialog"][data-failure-reason]') as HTMLElement | null)
                    ?.dataset.failureReason,
                ) ??
                cleanOptionalText(closeoutDraft.failureReason) ??
                cleanOptionalText(
                  (
                    document.querySelector(
                      '[data-testid="route-stop-failure-reason"]',
                    ) as HTMLSelectElement | null
                  )?.value,
                ) ??
                cleanOptionalText(failureReason);
              const closeoutNotes =
                closeoutDraft.notes ||
                ((
                  document.querySelector(
                    '[data-testid="route-stop-closeout-notes"]',
                  ) as HTMLTextAreaElement | null
                )?.value ??
                  notes);
              const isFailedAttempt = Boolean(selectedFailureReason);
              const isFullDelivery = !isFailedAttempt && completionKind === 'full';
              if (isFullDelivery && podProofRequirements.photoRequired && !photoFile) {
                pushToast(t('dispatch.toast.photoRequired'), 'danger');
                return;
              }
              if (isFullDelivery && podProofRequirements.signatureRequired && !signatureFile) {
                pushToast(t('dispatch.toast.signatureRequired'), 'danger');
                return;
              }
              const handoverModeRow =
                handoverModeOptions.find((option) => option.value === handoverMode) ?? null;
              const requiresHandoverSignature = Boolean(handoverModeRow?.metadata?.requires_signature);
              if (!isFailedAttempt && requiresHandoverSignature && !signatureFile && !signatureArtifactId) {
                pushToast(
                  fill(t('dispatch.toast.handoverSignature'), {
                    mode: handoverModeRow?.label ?? handoverMode ?? t('dispatch.toast.selectedHandover'),
                  }),
                  'danger',
                );
                return;
              }
              if (
                isFullDelivery &&
                podProofRequirements.minArtifactCount > 0 &&
                [photoFile, signatureFile].filter(Boolean).length < podProofRequirements.minArtifactCount
              ) {
                pushToast(
                  tCount('dispatch.toast.artifactsRequired', podProofRequirements.minArtifactCount),
                  'danger',
                );
                return;
              }
              if (
                isFailedAttempt &&
                !failureReasonOptions.some((option) => option.value === selectedFailureReason)
              ) {
                pushToast(t('dispatch.toast.invalidFailure'), 'danger');
                return;
              }
              if (!organizationId) throw new Error('Organization context is missing for proof upload');
              closeoutSubmitInFlight = true;
              if (signatureFile && !signatureArtifactId) {
                signatureArtifactId = await registerConsoleProofArtifact({
                  file: signatureFile,
                  artifactKind: 'signature',
                  organizationId,
                  taskId: task.id,
                  routeStopId: stop.id,
                  routeRunId: stop.route_run_id,
                  shipmentId: stop.shipment_id,
                });
              }
              if (photoFile && !photoArtifactId) {
                photoArtifactId = await registerConsoleProofArtifact({
                  file: photoFile,
                  artifactKind: 'photo',
                  organizationId,
                  taskId: task.id,
                  routeStopId: stop.id,
                  routeRunId: stop.route_run_id,
                  shipmentId: stop.shipment_id,
                });
              }
              const { payload } = buildRouteStopCloseoutPayload({
                stopId: stop.id,
                shipmentId: stop.shipment_id,
                completionKind: isFailedAttempt ? undefined : completionKind,
                failureReason: selectedFailureReason ?? undefined,
                deliveredBoxNumbers,
                expectedCod,
                currency,
                paymentOutcome,
                paymentMethod,
                paymentAmount,
                receiptContext,
                notes: closeoutNotes,
                handoverMode,
                handoverModeRow,
                recipientName,
                recipientClass,
                recipientIdentityKind,
                recipientIdentityLast4,
                otpLast4,
                signatureArtifactId,
                photoArtifactId,
                latitude: proofLatitude,
                longitude: proofLongitude,
                accuracyM: proofAccuracyM,
                capturedAt: new Date().toISOString(),
              });
              await transitionTask.mutateAsync({
                taskId: task.id,
                transition: {
                  next_status: nextStatus,
                  status_reason: selectedFailureReason ?? completionKind,
                  idempotency_key: `console-v2-route-stop-closeout:${task.id}:${stop.id}:${selectedFailureReason ?? completionKind}`,
                  payload,
                },
              });
              await onSaved();
              pushToast(
                fill(t('dispatch.toast.closeoutSaved'), {
                  seq: stop.sequence_order,
                  status: lookupRow('task_status', nextStatus)?.label ?? humanizeToken(nextStatus),
                }),
                'good',
              );
              modal.close();
            } catch (error) {
              if (error instanceof RouteStopCloseoutPendingError) {
                modal.close();
                pushToast(t('dispatch.toast.closeoutPending'), 'warn');
                return;
              }
              pushToast(t('dispatch.toast.closeoutFailed'), 'danger');
            } finally {
              closeoutSubmitInFlight = false;
            }
          }}
        />
      </div>
    ),
  });
}

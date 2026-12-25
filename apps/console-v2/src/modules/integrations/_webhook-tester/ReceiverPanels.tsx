// ReceiverPanels.tsx: what the webhook receiver answered, shown in the result column and in the inbox drawer.
import type { ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { fill, useI18n } from '@/lib/i18n';
import { redactJsonForOperator, redactSensitiveText } from '@/lib/operator-redaction';
import {
  hasReceiverShipmentReadback,
  humanizeReceiverOutcome,
  isDiagnosticReceiverResult,
  isReceiverAuthRejectionResult,
  isReceiverFailedStatus,
  receiverOutcomeTone,
  receiverOutcomeValue,
  receiverStatusLabel,
  type ReceiverFailure,
  type ReceiverResult,
} from './receiver';

const M = 'integrationsWebhookTester.webhookTesterModule';
const D = 'integrationsWebhookTester.receiverInboxEventDrawerBody';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="kvgrid__row">
      <span className="kvgrid__key mono">{label}</span>
      <span className="kvgrid__val" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {children}
      </span>
    </div>
  );
}

/** An identifier or code: monospace and isolated, so it reads the same in Arabic. */
function Code({ children }: { children: ReactNode }) {
  return <bdi className="mono">{children}</bdi>;
}

function Muted({ children }: { children: ReactNode }) {
  return <span style={{ color: 'var(--ink-3)' }}>{children}</span>;
}

function ShipmentValue({ result }: { result: ReceiverResult }) {
  const { t } = useI18n();
  if (hasReceiverShipmentReadback(result)) return <Code>{result.tracking_number ?? result.shipment_id}</Code>;
  if (isReceiverAuthRejectionResult(result)) return <>{t(`${M}.notCreatedAuthenticationRejected`)}</>;
  if (isReceiverFailedStatus(result.webhook_processing_status)) return <>{t(`${M}.notCreatedFailed`)}</>;
  if (result.tracking_number) {
    return (
      <>{fill(t(`${M}.pendingShipmentConfirmation`), { tracking_number: String(result.tracking_number) })}</>
    );
  }
  return <>{t(`${M}.notCreatedYet`)}</>;
}

interface ReceiverEvidenceProps {
  result: ReceiverResult;
  shipmentPending: boolean;
  onOpenInboxEvent: () => void;
  onOpenShipment: () => void;
}

export function ReceiverEvidence({
  result,
  shipmentPending,
  onOpenInboxEvent,
  onOpenShipment,
}: ReceiverEvidenceProps) {
  const { t } = useI18n();
  const authRejected = isReceiverAuthRejectionResult(result);
  const pending = t(`${M}.pendingConfirmation`);
  const source =
    result.source_label ??
    result.auth_rejection_source_label ??
    result.source_identifier ??
    result.auth_rejection_source_identifier;
  const mapping = result.mapping_label ?? result.mapping_config_id;
  return (
    <div style={{ display: 'grid', gap: '10px' }}>
      {isDiagnosticReceiverResult(result) ? (
        <div
          className="state state--warn"
          style={{ flex: 'none', padding: '10px 12px', borderRadius: '8px' }}
        >
          <div className="state__title">{t(`${M}.checkOnly`)}</div>
          <div className="state__hint">{t(`${M}.thisReceiverResultIs`)}</div>
        </div>
      ) : null}
      {shipmentPending ? (
        <div
          className="state state--info"
          style={{ flex: 'none', padding: '10px 12px', borderRadius: '8px' }}
        >
          <div className="state__title">{t(`${M}.shipmentConfirmationPending`)}</div>
          <div className="state__hint">{t(`${M}.shipmentConfirmationIsStill`)}</div>
        </div>
      ) : null}
      <div className="kvgrid" aria-label={t(`${M}.receiverRequestEvidence`)} role="group">
        <Row label={t(`${M}.response`)}>{receiverStatusLabel(result, t)}</Row>
        <Row label={t(`${M}.receiverOutcome`)}>
          <Chip
            kind={receiverOutcomeTone(result)}
            label={receiverOutcomeValue(result, t) ?? pending}
            size="xs"
          />
          {result.ack_reason && !authRejected ? <Muted> · {result.ack_reason}</Muted> : null}
        </Row>
        <Row label={t(`${M}.status`)}>
          {humanizeReceiverOutcome(result.webhook_processing_status, t) ?? pending}
          {typeof result.is_terminal === 'boolean' ? (
            <Muted> {result.is_terminal ? t(`${M}.terminal`) : t(`${M}.notTerminal`)}</Muted>
          ) : null}
        </Row>
        <Row label={t(`${M}.shipment`)}>
          <ShipmentValue result={result} />
        </Row>
        {result.error_message ? (
          <Row label={t(`${M}.error`)}>
            <bdi>{redactSensitiveText(result.error_message)}</bdi>
          </Row>
        ) : null}
        {authRejected ? (
          <>
            <Row label={t(`${M}.authenticationCheck`)}>
              {t(`${M}.rejected`)}
              {result.auth_rejection_http_status != null ? (
                <Muted>
                  {' '}
                  {fill(t(`${M}.http2`), {
                    auth_rejection_http_status: String(result.auth_rejection_http_status),
                  })}
                </Muted>
              ) : null}
            </Row>
            <Row label={t(`${M}.sourceMatch`)}>
              {result.auth_rejection_source_resolved === true
                ? t(`${M}.matchedSource`)
                : t(`${M}.sourceCouldNotBe`)}
            </Row>
          </>
        ) : null}
        <Row label={t(`${M}.source2`)}>
          {source ? <bdi>{source}</bdi> : pending}
          {result.provider_type_label ? (
            <Muted>
              {' '}
              · <bdi>{result.provider_type_label}</bdi>
            </Muted>
          ) : null}
        </Row>
        <Row label={t(`${M}.mapping`)}>
          {mapping ? <bdi>{mapping}</bdi> : pending}
          {result.mapping_target ? (
            <Muted>
              {' '}
              · <bdi>{result.mapping_target}</bdi>
            </Muted>
          ) : null}
          {result.mapping_version != null ? (
            <Muted>
              {' '}
              · <bdi>v{result.mapping_version}</bdi>
            </Muted>
          ) : null}
        </Row>
        <Row label={t(`${M}.intent`)}>
          <Code>{result.canonical_intent ?? '-'}</Code>
        </Row>
        <Row label={t(`${M}.webhook`)}>
          {result.webhook_id ? (
            <Code>{result.webhook_id}</Code>
          ) : authRejected ? (
            t(`${M}.notCreatedAuthRejected`)
          ) : (
            pending
          )}
        </Row>
        <Row label={t(`${M}.workflow`)}>
          <Code>{result.workflow_run_id ?? '-'}</Code>
        </Row>
        <Row label={t(`${M}.correlation`)}>
          <Code>{result.correlation_id ?? '-'}</Code>
        </Row>
        <Row label={t(`${M}.idempotency2`)}>
          <Code>{result.idempotency_key ?? '-'}</Code>
        </Row>
      </div>
      <div
        style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}
        role="group"
        aria-label={t(`${M}.receiverRequestActions`)}
      >
        <Button
          label={t(`${M}.openShipmentDrawer`)}
          iconName="package"
          kind="primary"
          onClick={onOpenShipment}
          disabled={!hasReceiverShipmentReadback(result)}
        />
        <Button
          label={t(`${M}.openReceiverInboxEvent`)}
          iconName="inbox"
          kind="ghost"
          onClick={onOpenInboxEvent}
          disabled={!result.webhook_id}
        />
      </div>
      <div>
        <h3 className="eyebrow">{t(`${M}.body`)}</h3>
        <pre className="wf-code-block" tabIndex={0} aria-label={t(`${M}.receiverResponseBody`)}>
          {JSON.stringify(redactJsonForOperator(result.response ?? {}), null, 2)}
        </pre>
      </div>
    </div>
  );
}

export function ReceiverFailureDetails({ failure }: { failure: ReceiverFailure }) {
  const { t, fmtDateTime } = useI18n();
  return (
    <div role="group" aria-label={t(`${M}.receiverRequestFailure`)}>
      <div
        className="state state--error"
        role="alert"
        style={{ flex: 'none', padding: '10px 12px', borderRadius: '8px' }}
      >
        <div className="state__title">{t(`${M}.receiverRequestFailed2`)}</div>
        <div className="state__hint">{redactSensitiveText(failure.message)}</div>
      </div>
      <div className="kvgrid" style={{ marginTop: '10px' }}>
        <Row label={t(`${M}.idempotency2`)}>
          <Code>{failure.idempotency_key}</Code>
        </Row>
        <Row label={t(`${M}.occurred`)}>
          <bdi>{fmtDateTime(failure.occurred_at)}</bdi>
        </Row>
      </div>
    </div>
  );
}

export function ReceiverInboxEventDrawerBody({ result }: { result: ReceiverResult }) {
  const { t } = useI18n();
  const pending = t(`${D}.pendingConfirmation`);
  const source = result.source_label ?? result.source_identifier;
  const mapping = result.mapping_label ?? result.mapping_config_id;
  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      <h4 className="eyebrow">{t(`${D}.inboxEventConfirmation`)}</h4>
      <div className="kvgrid" role="group" aria-label={t(`${D}.receiverInboxEventContext`)}>
        <Row label={t(`${D}.event`)}>{result.webhook_id ? <Code>{result.webhook_id}</Code> : pending}</Row>
        <Row label={t(`${D}.status`)}>
          {humanizeReceiverOutcome(result.webhook_processing_status, t) ?? pending}
          {typeof result.is_terminal === 'boolean' ? (
            <Muted> {result.is_terminal ? t(`${D}.terminal`) : t(`${D}.notTerminal`)}</Muted>
          ) : null}
        </Row>
        <Row label={t(`${D}.receiverOutcome`)}>
          <Chip kind={receiverOutcomeTone(result)} label={receiverOutcomeValue(result, t) ?? pending} />
          {result.ack_status_code != null ? (
            <Muted> {fill(t(`${D}.http`), { ack_status_code: String(result.ack_status_code) })}</Muted>
          ) : null}
          {result.idempotency_key ? (
            <Muted> {fill(t(`${D}.idempotency`), { idempotency_key: String(result.idempotency_key) })}</Muted>
          ) : null}
        </Row>
        <Row label={t(`${D}.workflow`)}>
          {result.workflow_run_id ? <Code>{result.workflow_run_id}</Code> : pending}
        </Row>
        <Row label={t(`${D}.source`)}>{source ? <bdi>{source}</bdi> : pending}</Row>
        <Row label={t(`${D}.mapping`)}>{mapping ? <bdi>{mapping}</bdi> : pending}</Row>
        <Row label={t(`${D}.shipment`)}>
          <ShipmentValue result={result} />
        </Row>
        {result.error_message ? (
          <Row label={t(`${D}.error`)}>
            <bdi>{redactSensitiveText(result.error_message)}</bdi>
          </Row>
        ) : null}
      </div>
    </div>
  );
}

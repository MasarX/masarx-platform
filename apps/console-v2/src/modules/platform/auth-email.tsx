// auth-email.tsx — Read-only viewer for auth-email-url-policy.<env>.json. Shows the
// state first, then the allowed addresses in two groups, and a raw file panel. Marked
// explicitly read-only because production governance lives in the CI workflow
// .github/workflows/sync-auth-email-url.yml — operators audit here, never edit.

import { Chip, type ChipKind } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { useCapability, useIdentity } from '@/lib/identity';
import { useDrawer } from '@/hooks/useOverlay';
import { useResourceList } from '@/lib/queries';
import { CAP } from '@/lib/capabilities';
import { lookupRow } from '@/lib/api';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { ToolFacts } from './tool-tabs';

interface AuthEmailPolicy {
  env: string;
  callback_urls: string[];
  redirect_urls: string[];
  source_file: string;
  last_audit_at: string;
  audit_status: string;
}

function copy(t: Translate, value: string, label: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(value)
      .then(() => pushToast(fill(t('platformAuthEmail.copy.copied'), { label }), 'good'))
      .catch(() => pushToast(t('platformAuthEmail.copy.copyFailed'), 'danger'));
  } else {
    pushToast(t('platformAuthEmail.copy.clipboardUnavailable'), 'warn');
  }
}

function policySummary(policy: AuthEmailPolicy, t: Translate): string {
  const s = 'platformAuthEmail.summary';
  return [
    fill(t(`${s}.sourceFile`), { value: policy.source_file }),
    fill(t(`${s}.environment`), { value: policy.env }),
    fill(t(`${s}.auditStatus`), { value: policy.audit_status }),
    fill(t('platformAuthEmail.authEmailModule.lastReviewed'), { last_audit_at: policy.last_audit_at }),
    fill(t(`${s}.callbackUrls`), { count: String(policy.callback_urls.length) }),
    fill(t(`${s}.redirectUrls`), { count: String(policy.redirect_urls.length) }),
  ].join('\n');
}

function policyJson(policy: AuthEmailPolicy): string {
  return JSON.stringify(policy, null, 2);
}

const AUDIT_STATUSES = new Set(['green', 'yellow', 'red']);
const ENVIRONMENTS = new Set(['ci', 'dev', 'stg', 'prod']);

function UrlGroup({ title, hint, urls }: { title: string; hint: string; urls: string[] }) {
  const { t, fmtNumber } = useI18n();
  return (
    <section className="card">
      <h2 style={{ margin: 0, fontSize: '13px' }}>
        {title} <span className="mono">{fmtNumber(urls.length)}</span>
      </h2>
      <p className="state__hint" style={{ margin: '2px 0 6px', textAlign: 'start' }}>
        {hint}
      </p>
      <ul style={{ padding: 0, margin: 0, listStyle: 'none' }}>
        {urls.map((url) => (
          <li
            key={url}
            style={{ padding: '4px 0', borderTop: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <bdi className="mono" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', fontSize: '12px' }}>
              {url}
            </bdi>
            <Button
              ariaLabel={fill(t('platformAuthEmail.copyableUrl.copyOne'), { url })}
              title={t('platformAuthEmail.copyableUrl.copyUrl')}
              iconName="copy"
              kind="ghost"
              size="sm"
              testId="auth-email-copy-url"
              onClick={() => copy(t, url, t('platformAuthEmail.copy.url'))}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function RawFile({ policy }: { policy: AuthEmailPolicy }) {
  const { t } = useI18n();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        <Button
          label={t('platformAuthEmail.authEmailModule.copyRawJson')}
          iconName="copy"
          size="sm"
          onClick={() => copy(t, policyJson(policy), t('platformAuthEmail.copy.rawPolicyJson'))}
        />
        <Button
          label={t('platformAuthEmail.authEmailModule.copySummary')}
          iconName="copy"
          kind="ghost"
          size="sm"
          onClick={() => copy(t, policySummary(policy, t), t('platformAuthEmail.copy.policySummary'))}
        />
        <Button
          label={t('platformAuthEmail.authEmailModule.copyPolicyReference')}
          iconName="copy"
          kind="ghost"
          size="sm"
          testId="auth-email-copy-source"
          onClick={() => copy(t, policy.source_file, t('platformAuthEmail.copy.policyReference'))}
        />
      </div>
      <bdi className="mono" style={{ fontSize: '11px', overflowWrap: 'anywhere' }}>
        {policy.source_file}
      </bdi>
      <pre dir="ltr" className="mono" style={{ margin: 0, fontSize: '11px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {policyJson(policy)}
      </pre>
    </div>
  );
}

export function AuthEmailModule() {
  const { t, fmtDateTime } = useI18n();
  const isStaff = useIdentity().isPlatformUser();
  const canRead = useCapability(CAP.SETTINGS_READ) && isStaff;
  const drawer = useDrawer();
  // Single-row config: the registry returns it as a 1-row list.
  const policyQuery = useResourceList<AuthEmailPolicy>('auth_email_url_policy', undefined, { enabled: canRead });
  const policy = policyQuery.data?.rows?.[0];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="authEmail" />
        <StateView
          kind="denied"
          capability={CAP.SETTINGS_READ}
          hint={t(isStaff ? 'platformAuthEmail.authEmailModule.youDoNotHave' : 'saasBilling.admin.staffOnly')}
        />
      </div>
    );
  }

  const auditKnown = policy != null && AUDIT_STATUSES.has(policy.audit_status);
  const auditLabel = auditKnown
    ? t(`platformAuthEmail.status.${policy.audit_status}`)
    : t('platformAuthEmail.status.unknown');
  const auditTone = policy ? (lookupRow('email_auth_audit_status', policy.audit_status)?.tone as ChipKind | undefined) ?? 'warn' : 'warn';

  return (
    <div className="page">
      <PageHeader
        moduleKey="authEmail"
        pills={[<Chip key="ro" label={t('platformAuthEmail.authEmailModule.readOnly')} kind="info" size="xs" />]}
        actions={
          policy
            ? [
                <Button
                  key="copy-all"
                  label={t('platformAuthEmail.authEmailModule.copyAll')}
                  iconName="copy"
                  kind="ghost"
                  onClick={() =>
                    copy(
                      t,
                      [...new Set([...policy.callback_urls, ...policy.redirect_urls])].join('\n'),
                      t('platformAuthEmail.copy.allUrls'),
                    )
                  }
                />,
              ]
            : []
        }
      />

      {policyQuery.isLoading ? (
        <StateView kind="loading" />
      ) : policyQuery.isError ? (
        <StateView kind="error" onRetry={() => void policyQuery.refetch()} />
      ) : !policy ? (
        <StateView kind="empty" hint={t('platformAuthEmail.authEmailModule.emptyHint')} />
      ) : (
        <div style={{ padding: '16px', overflow: 'auto', display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <ToolFacts
              rows={[
                [
                  t('platformAuthEmail.authEmailModule.state'),
                  <Chip key="state" label={auditLabel} kind={auditTone} title={auditKnown ? undefined : policy.audit_status} />,
                ],
                [
                  t('platformAuthEmail.authEmailModule.environment'),
                  ENVIRONMENTS.has(policy.env) ? t(`platformAuthEmail.environments.${policy.env}`) : <bdi key="env">{policy.env}</bdi>,
                ],
                [
                  t('platformAuthEmail.authEmailModule.lastChecked'),
                  <bdi key="at">{policy.last_audit_at ? fmtDateTime(policy.last_audit_at) : '—'}</bdi>,
                ],
                [t('platformAuthEmail.authEmailModule.changedBy'), t('platformAuthEmail.authEmailModule.releaseProcess')],
              ]}
            />
            <p className="state__hint" style={{ margin: 0, textAlign: 'start' }}>
              {t('platformAuthEmail.authEmailModule.cannotEdit')}
            </p>
            <Button
              label={t('platformAuthEmail.authEmailModule.showRawFile')}
              iconName="code"
              onClick={() =>
                drawer.open({ title: t('platformAuthEmail.authEmailModule.rawFile'), body: <RawFile policy={policy} /> })
              }
            />
          </div>
          <div style={{ flex: '2 1 320px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <UrlGroup
              title={t('platformAuthEmail.authEmailModule.callbackTitle')}
              hint={t('platformAuthEmail.authEmailModule.callbackHint')}
              urls={policy.callback_urls}
            />
            <UrlGroup
              title={t('platformAuthEmail.authEmailModule.redirectTitle')}
              hint={t('platformAuthEmail.authEmailModule.redirectHint')}
              urls={policy.redirect_urls}
            />
          </div>
        </div>
      )}
      {drawer.node}
    </div>
  );
}

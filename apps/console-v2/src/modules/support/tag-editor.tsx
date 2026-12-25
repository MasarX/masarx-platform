// The tags of one support case. Loads with the case drawer, which is the only place that shows it.
import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useAddSupportTag, useResourceList } from '@/lib/queries';
import { mutationResponseValue, shortReference } from './support-case-format';

export function TagEditor({ caseId, tags }: { caseId: string; tags: string[] }) {
  const { t } = useI18n();
  const canWrite = useCapability(CAP.SUPPORT_WRITE);
  const [draft, setDraft] = useState('');
  const [pendingTagReadback, setPendingTagReadback] = useState<{
    action: 'added' | 'removed';
    tag: string;
    caseId: string;
    expectedPresent: boolean;
    correlationId: string | null;
    settingsResolutionId: string | null;
    alreadyProcessed: boolean;
  } | null>(null);
  const [tagReadback, setTagReadback] = useState<{
    action: 'added' | 'removed';
    tag: string;
    caseId: string;
    correlationId: string | null;
    settingsResolutionId: string | null;
    alreadyProcessed: boolean;
    tagCount: number;
  } | null>(null);
  const { data: liveCasesResp } = useResourceList<{ id: string; tags: string[] }>('support_cases');
  const liveTags = liveCasesResp?.rows.find((row) => row.id === caseId)?.tags ?? tags;
  // CLAIM-SUPPORT-CASES / Phase C6 — canonical add_support_tag_v1 RPC.
  // (Phase B3 also adds the canonical `tags TEXT[]` column to support_cases
  // so the FE row interface aligns with the backend SSOT.)
  const addTagMutation = useAddSupportTag();

  useEffect(() => {
    setPendingTagReadback(null);
    setTagReadback(null);
    setDraft('');
  }, [caseId]);

  useEffect(() => {
    if (!pendingTagReadback) return;
    const hasTag = liveTags.includes(pendingTagReadback.tag);
    if (hasTag !== pendingTagReadback.expectedPresent) return;
    setTagReadback({
      action: pendingTagReadback.action,
      tag: pendingTagReadback.tag,
      caseId: pendingTagReadback.caseId,
      correlationId: pendingTagReadback.correlationId,
      settingsResolutionId: pendingTagReadback.settingsResolutionId,
      alreadyProcessed: pendingTagReadback.alreadyProcessed,
      tagCount: liveTags.length,
    });
    setPendingTagReadback(null);
  }, [liveTags, pendingTagReadback]);

  function submitTagMutation(action: 'add' | 'remove', rawTag: string) {
    const tag = rawTag.trim().toLowerCase();
    if (!tag) return;
    addTagMutation.mutate(
      {
        support_case_id: caseId,
        tag,
        ...(action === 'remove' ? { action } : {}),
      },
      {
        onSuccess: (res) => {
          setPendingTagReadback({
            action: action === 'remove' ? 'removed' : 'added',
            tag,
            caseId,
            expectedPresent: action !== 'remove',
            correlationId: mutationResponseValue(res, 'correlation_id'),
            settingsResolutionId: mutationResponseValue(res, 'settings_resolution_id'),
            alreadyProcessed: mutationResponseValue(res, 'already_processed') === 'true',
          });
          if (action !== 'remove') setDraft('');
          pushToast(
            fill(t('supportCases.tagEditor.tagValueTag'), {
              value: String(action === 'remove' ? 'removed' : 'added'),
              tag: String(tag),
            }),
            'good',
          );
        },
        onError: (err: Error) => pushToast(err.message, 'danger'),
      },
    );
  }

  return (
    <div data-testid="support-detail-tags">
      {tagReadback ? (
        <div
          className="insight-card"
          data-testid="support-tag-readback"
          style={{ display: 'grid', gap: 6, marginBottom: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="insight-card__label">{t('supportCases.tagEditor.tagUpdateConfirmed')}</span>
            <Chip
              label={
                tagReadback.action === 'removed'
                  ? t('supportCases.tagEditor.removed')
                  : t('supportCases.tagEditor.added')
              }
              kind="good"
              size="xs"
            />
            <Chip label={`#${tagReadback.tag}`} kind="neutral" size="xs" />
            {tagReadback.alreadyProcessed ? (
              <Chip label={t('supportCases.tagEditor.alreadyCurrent')} kind="info" size="xs" />
            ) : null}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, fontSize: 11 }}>
            <div>
              <div className="eyebrow">{t('supportCases.tagEditor.case')}</div>
              <div className="mono" title={tagReadback.caseId}>
                {shortReference(tagReadback.caseId)}
              </div>
            </div>
            <div>
              <div className="eyebrow">{t('supportCases.tagEditor.tags')}</div>
              <div>{tagReadback.tagCount}</div>
            </div>
            <div>
              <div className="eyebrow">{t('supportCases.tagEditor.confirmation')}</div>
              <div>
                {tagReadback.alreadyProcessed
                  ? t('supportCases.tagEditor.alreadyUpdated')
                  : t('supportCases.tagEditor.saved')}
              </div>
            </div>
          </div>
        </div>
      ) : null}
      <div
        data-testid="support-tag-list"
        style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}
      >
        {liveTags.length === 0 ? (
          <span className="state__hint" style={{ fontSize: 11 }}>
            {t('supportCases.tagEditor.noTagsYet')}
          </span>
        ) : (
          liveTags.map((tag) => (
            <span key={tag} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Chip label={`#${tag}`} kind="neutral" size="xs" />
              {canWrite ? (
                <Button
                  label={fill(t('supportCases.tagEditor.removeTag'), { tag })}
                  iconName="x"
                  kind="ghost"
                  size="sm"
                  capability={CAP.SUPPORT_WRITE}
                  disabled={addTagMutation.isPending}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    submitTagMutation('remove', tag);
                  }}
                />
              ) : null}
            </span>
          ))
        )}
      </div>
      <div style={{ display: 'flex', gap: 4 }}>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t('supportCases.tagEditor.addTag')}
          aria-label={t('supportCases.tagEditor.addTag2')}
          disabled={!canWrite}
          style={{
            flex: 1,
            fontSize: 11,
            padding: '4px 6px',
            background: 'var(--paper-2)',
            border: '1px solid var(--line)',
            borderRadius: 4,
            color: 'var(--ink)',
          }}
        />
        <Button
          label={t('supportCases.tagEditor.add')}
          kind="ghost"
          size="sm"
          capability={CAP.SUPPORT_WRITE}
          disabled={!draft.trim() || addTagMutation.isPending}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            submitTagMutation('add', draft);
          }}
        />
      </div>
    </div>
  );
}

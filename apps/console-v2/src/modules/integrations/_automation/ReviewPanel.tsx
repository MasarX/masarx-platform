// ReviewPanel.tsx: decide whether a version may be listed for everyone.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { KvGrid } from '@/components/KvGrid';
import { CAP } from '@/lib/capabilities';
import { decideReview } from '@/lib/data-source/automation-marketplace';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { readRequirements } from './manifest';
import {
  Actions,
  StatusChip,
  TextField,
  useWord,
  useWrite,
  WriteError,
  type ReviewRow,
  type VersionRow,
} from './shared';

export function ReviewPanel({ review, version }: { review: ReviewRow; version?: VersionRow }) {
  const { t, fmtDateTime, fmtNumber, fmtList } = useI18n();
  const word = useWord();
  const { currentScopeType } = useIdentity();
  const [notes, setNotes] = useState('');
  const decide = useWrite(decideReview, t('automationMarketplace.review.saved'));
  const needs = readRequirements(version?.manifest);
  // The server lets only platform staff decide, whatever role they hold.
  const isPlatform = currentScopeType() === 'platform';
  const button = (decision: 'approved' | 'rejected') => (
    <Button
      label={t(
        decision === 'approved'
          ? 'automationMarketplace.review.approve'
          : 'automationMarketplace.review.reject',
      )}
      kind={decision === 'approved' ? 'primary' : 'danger'}
      capability={CAP.AUTOMATION_MARKETPLACE_REVIEW}
      disabled={!isPlatform || decide.pending}
      onClick={() => decide.run({ reviewId: review.id, decision, notes: notes.trim() })}
    />
  );
  return (
    <>
      <KvGrid
        rows={[
          {
            key: 'status',
            label: t('automationMarketplace.columns.status'),
            value: <StatusChip value={review.review_status} />,
          },
          ...(version
            ? [
                {
                  key: 'version',
                  label: t('automationMarketplace.installed.version'),
                  value: fill(t('automationMarketplace.version'), {
                    number: fmtNumber(version.listing_version_no),
                  }),
                },
                {
                  key: 'kind',
                  label: t('automationMarketplace.columns.kind'),
                  value: word('kind', version.asset_kind),
                },
                {
                  key: 'values',
                  label: t('automationMarketplace.listing.values'),
                  value: needs.values.length ? (
                    <bdi dir="ltr">{fmtList(needs.values.map(({ key }) => key))}</bdi>
                  ) : (
                    t('automationMarketplace.none')
                  ),
                },
                {
                  key: 'connections',
                  label: t('automationMarketplace.listing.connections'),
                  value: needs.connections.length ? (
                    <bdi dir="ltr">{fmtList(needs.connections.map(({ key }) => key))}</bdi>
                  ) : (
                    t('automationMarketplace.none')
                  ),
                },
              ]
            : []),
          {
            key: 'sent',
            label: t('automationMarketplace.columns.sent'),
            value: review.created_at ? fmtDateTime(review.created_at) : null,
          },
          {
            key: 'notes',
            label: t('automationMarketplace.publish.notes'),
            value: review.submission_notes || null,
          },
          ...(review.reviewed_at
            ? [
                {
                  key: 'decided',
                  label: t('automationMarketplace.review.decided'),
                  value: fmtDateTime(review.reviewed_at),
                },
                {
                  key: 'decision',
                  label: t('automationMarketplace.review.notes'),
                  value: review.decision_notes || null,
                },
              ]
            : []),
        ]}
      />
      {review.review_status === 'pending' ? (
        <>
          <TextField
            label={t('automationMarketplace.review.notes')}
            value={notes}
            onChange={setNotes}
            rows={3}
          />
          {isPlatform ? null : <p role="status">{t('automationMarketplace.review.platformOnly')}</p>}
          <WriteError error={decide.error} />
          <Actions>
            {button('approved')}
            {button('rejected')}
          </Actions>
        </>
      ) : null}
    </>
  );
}

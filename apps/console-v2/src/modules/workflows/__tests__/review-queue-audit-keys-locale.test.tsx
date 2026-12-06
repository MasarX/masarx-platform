// #1446: the audit trail line lists the changed columns with the active locale's list
// pattern, and the empty case reads from the catalog instead of hard-coded English.
import { describe, it, expect, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { useI18n } from '@/lib/i18n';
import { auditChangedKeys } from '@/modules/workflows/review-queue';

type AuditRow = Parameters<typeof auditChangedKeys>[0];
const CHANGED = {
  row_old: { status: 'open', priority: 2 },
  row_new: { status: 'claimed', assignee: 'user-a' },
} as unknown as AuditRow;
const UNCHANGED = {} as unknown as AuditRow;

function ChangedKeys({ row }: { row: AuditRow }) {
  const { t, fmtList } = useI18n();
  return <p data-testid="changed-keys">{auditChangedKeys(row, t, fmtList)}</p>;
}

afterEach(() => localStorage.removeItem('console-v2.locale'));

describe('auditChangedKeys', () => {
  // Expected values are hand-written literals (QA ruling on #1446), never built with the helper.
  it.each([
    ['en', CHANGED, 'status, priority, assignee'],
    ['ar', CHANGED, 'status، وpriority، وassignee'],
    ['en', UNCHANGED, 'row metadata'],
    ['ar', UNCHANGED, 'بيانات الصف'],
  ] as const)('%s: %#', async (locale, row, expected) => {
    renderWithProviders(<ChangedKeys row={row} />, { locale });
    await waitFor(() => expect(screen.getByTestId('changed-keys').textContent).toBe(expected));
  });
});

// Saved filters can hold customer names and phone numbers, so they stay with the person and organization.
import { beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { DataTable } from '@/components/DataTable';
import { listSavedViews, saveView } from '@/modules/workflows/_review-queue/views';
import { renderWithProviders } from '@/test/render';
import { removeUnownedSavedViews, savedViewKey } from './saved-view-key';

const ROWS = [
  { id: '1', phone: '0500000001' },
  { id: '2', phone: '0500000002' },
];
const stored = (value: string) =>
  JSON.stringify({ views: { default: { name: 'Default', filters: { phone: { op: 'eq', value } } } } });

function openTable(userId: string, organizationId: string) {
  const view = renderWithProviders(
    <DataTable columns={[{ key: 'phone', label: 'Phone' }]} rows={ROWS} viewKey="people" />,
    {
      identity: {
        user: { id: userId, organization_id: organizationId },
        scope: { tenant: { id: organizationId, label: organizationId, rank: 2 } },
      },
    },
  );
  const shown = ROWS.filter((row) => screen.queryAllByText(row.phone).length > 0).map((row) => row.phone);
  view.unmount();
  return shown;
}

describe('saved view ownership', () => {
  beforeEach(() => localStorage.clear());

  it('opens a table with filters saved by this person in this organization only', () => {
    localStorage.setItem(savedViewKey('user_a', 'org_a', 'people')!, stored('0500000001'));

    expect(openTable('user_a', 'org_a')).toEqual(['0500000001']);
    expect(openTable('user_b', 'org_a')).toEqual(['0500000001', '0500000002']);
    expect(openTable('user_a', 'org_b')).toEqual(['0500000001', '0500000002']);
  });

  it('deletes views saved without an owner instead of giving them to the next person', () => {
    localStorage.setItem('demo-v2.view.people', stored('0500000001'));
    localStorage.setItem('console-v2.review-queue.views', '[]');
    localStorage.setItem('console-v2.locale', 'en');

    expect(openTable('user_b', 'org_b')).toEqual(['0500000001', '0500000002']);
    expect(localStorage.getItem('demo-v2.view.people')).toBeNull();
    expect(localStorage.getItem('console-v2.review-queue.views')).toBeNull();
    removeUnownedSavedViews();
    expect(localStorage.getItem('console-v2.locale')).toBe('en');
  });

  it('keeps review queue views apart and stores nothing for an unknown owner', () => {
    saveView(savedViewKey('user_a', 'org_a', 'review-queue'), 'Late', 'all', '0500000001');

    expect(listSavedViews(savedViewKey('user_a', 'org_a', 'review-queue'))).toHaveLength(1);
    expect(listSavedViews(savedViewKey('user_b', 'org_a', 'review-queue'))).toEqual([]);
    expect(listSavedViews(savedViewKey('user_a', 'org_b', 'review-queue'))).toEqual([]);

    const before = localStorage.length;
    saveView(savedViewKey('', 'org_a', 'review-queue'), 'Late', 'all', '');
    expect(localStorage.length).toBe(before);
  });
});

// Audit log: what changed in plain words, the before and after values, and its own permission.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as hooks from '../_hooks';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { AuditModule } from '../audit';
import { fieldChanges } from '../_audit-change';

describe('fieldChanges', () => {
  it('keeps the fields that differ and drops the update time', () => {
    const changes = fieldChanges({
      row_old: { status: 'open', name: 'A', updated_at: '2026-01-01T00:00:00Z' },
      row_new: { status: 'done', name: 'A', updated_at: '2026-01-02T00:00:00Z' },
    });
    expect(changes).toEqual([{ field: 'status', before: 'open', after: 'done' }]);
  });

  it('shows that a secret changed without showing it', () => {
    const [change] = fieldChanges({
      row_old: { webhook_secret: ['old', 'value'].join('-') },
      row_new: { webhook_secret: ['new', 'value'].join('-') },
    });
    expect(change).toEqual({ field: 'webhook_secret', before: '[redacted]', after: '[redacted]' });
  });
});

describe('AuditModule in plain words', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ range: 'all' });
  });
  afterEach(() => vi.restoreAllMocks());

  it('names who, what and the action', async () => {
    renderWithProviders(<AuditModule />, { capabilities: ['all'] });
    const row = (await screen.findByText('Service type: standard to express')).closest('tr')!;
    await waitFor(() => expect(within(row).getByText('Rashed Al-Otaibi')).toBeInTheDocument());
    expect(within(row).getByText('Change')).toBeInTheDocument();
    expect(screen.getByText('2 fields changed: Status, Resolution')).toBeInTheDocument();
    expect(screen.getByText('Setting added')).toBeInTheDocument();
  });

  it('shows before and after first, then the raw record and the curl', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AuditModule />, { capabilities: ['all'] });
    await user.click(await screen.findByText('Service type: standard to express'));
    const body = await screen.findByTestId('audit-drawer-body');
    expect(within(body).getByRole('columnheader', { name: 'Before' })).toBeInTheDocument();
    expect(within(body).getByText('standard')).toBeInTheDocument();
    expect(within(body).getByText('express')).toBeInTheDocument();
    expect(within(body).queryByLabelText('curl command')).toBeNull();
    await user.click(within(body).getByRole('tab', { name: 'Raw record' }));
    expect(within(body).getByLabelText('Raw record', { selector: 'pre' })).toHaveTextContent('"row_old"');
    expect(within(body).getByLabelText('Raw record', { selector: 'pre' })).not.toHaveTextContent(
      'what_changed',
    );
    expect(within(body).getByLabelText('curl command')).toHaveTextContent(
      'audit_table_changes?id=eq.aud_4500',
    );
  });

  it('reads in Arabic', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AuditModule />, { locale: 'ar', capabilities: ['all'] });
    await user.click(await screen.findByText('نوع الخدمة: من standard إلى express'));
    expect(findUntranslated(await screen.findByTestId('audit-drawer-body'))).toEqual([]);
  });

  it('does not read users without the users permission, or anything without the audit one', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    const view = renderWithProviders(<AuditModule />, { capabilities: ['audit_log.read'] });
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(list.mock.calls.map(([resource]) => resource)).toEqual(['audit_table_changes']);
    view.unmount();
    list.mockClear();
    renderWithProviders(<AuditModule />, { capabilities: ['observability.read', 'users.read'] });
    expect(await screen.findByText(/do not have permission to view the audit log/)).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});

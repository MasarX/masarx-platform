// Drafts that are older than the label design in use.
import { describe, it, expect, vi } from 'vitest';
import { installLabelsMocks, labelDesignIdentity } from './labels.fixtures';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import * as api from '@/lib/api';

const draft = (id: string, superseded_at: string | null): api.LabelDesignDraft => ({
  id,
  organization_id: 'org_label_designer',
  scope_type: 'tenant',
  scope_id: 'org_label_designer',
  label_type: 'shipping',
  draft_name: id,
  draft_value: { templates: { shipping: { page: {}, blocks: [] } } },
  status: 'draft',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  superseded_at,
});

/** The server's drafts: a created one is new, an archived one is no longer open. */
function serveDrafts(rows: api.LabelDesignDraft[]) {
  vi.spyOn(api, 'label_designer_list_drafts').mockImplementation(async () => ({
    ok: true,
    drafts: rows.map((row) => ({ ...row })),
  }));
  const create = vi.spyOn(api, 'label_designer_create_draft').mockImplementation(async (args) => {
    const created = { ...draft('draft_new', null), draft_value: args.draft_value };
    rows.unshift(created);
    return { ok: true, draft: created };
  });
  const archive = vi.spyOn(api, 'label_designer_archive_draft').mockImplementation(async ({ draft_id }) => {
    const row = rows.find((entry) => entry.id === draft_id)!;
    Object.assign(row, { status: 'archived', superseded_at: null });
    return { ok: true, draft: { ...row } };
  });
  return { create, archive };
}

describe('Label drafts older than the design in use', () => {
  installLabelsMocks();

  it('says nothing while every draft is current', async () => {
    serveDrafts([draft('draft_current', null)]);
    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity, locale: 'en' });
    await screen.findByTestId('label-design-draft-draft_current');
    expect(screen.queryByTestId('label-design-drafts-out-of-date')).toBeNull();
  });

  it.each([
    ['en' as const, '1 draft is older than the design in use', 'Review draft', 'Continue in a new draft'],
    ['ar' as const, 'مسودة واحدة أقدم من التصميم المستخدم', 'مراجعة المسودة', 'المتابعة في مسودة جديدة'],
  ])(
    'opens the draft, continues in a new one and clears itself (%s)',
    async (locale, count, review, keep) => {
      const { create, archive } = serveDrafts([
        draft('draft_current', null),
        draft('draft_old', '2026-12-10T00:00:00Z'),
      ]);
      const user = userEvent.setup();
      renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity, locale });

      const notice = await screen.findByTestId('label-design-drafts-out-of-date');
      expect(within(notice).getByRole('status')).toHaveTextContent(count);
      await user.click(within(notice).getByRole('button', { name: review }));
      const open = await screen.findByTestId('label-design-out-of-date');
      await user.click(within(open).getByRole('button', { name: keep }));

      await waitFor(() =>
        expect(archive).toHaveBeenCalledWith(expect.objectContaining({ draft_id: 'draft_old' })),
      );
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.invocationCallOrder[0]!).toBeLessThan(archive.mock.invocationCallOrder[0]!);
      await waitFor(() => expect(screen.queryByTestId('label-design-out-of-date')).toBeNull());
      expect(screen.queryByTestId('label-design-drafts-out-of-date')).toBeNull();
    },
  );

  it('keeps the old draft when the new one was not saved', async () => {
    const { create, archive } = serveDrafts([draft('draft_old', '2026-12-10T00:00:00Z')]);
    create.mockResolvedValue({ ok: false, error: { code: 'access_denied', message: 'No access' } });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity, locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    await user.click(await screen.findByRole('button', { name: 'Continue in a new draft' }));
    expect((await screen.findAllByText('No access')).length).toBeGreaterThan(0);
    expect(archive).not.toHaveBeenCalled();
  });
});

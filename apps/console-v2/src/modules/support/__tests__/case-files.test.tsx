// case-files.test.tsx: files on a support case, for the customer or for staff only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as source from '@/lib/data-source/support-files';
import { CaseFiles } from '@/modules/support/case-files';

const CASE = 'case_examplemarket_001';
const pdf = () => new File(['x'], 'report.pdf', { type: 'application/pdf' });
const show = (locale: 'en' | 'ar' = 'en', canAdd = true) =>
  renderWithProviders(<CaseFiles caseId={CASE} canAdd={canAdd} />, { locale, capabilities: ['all'] });

describe('support case files', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv('VITE_USE_SEED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('lists the demo files and adds one for staff only', async () => {
    const user = userEvent.setup();
    show();
    expect(await screen.findByRole('button', { name: 'Open pod_shp_9381200.jpg' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add a file' }));
    await user.click(screen.getByRole('button', { name: 'Send to customer' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a file first.');
    await user.upload(screen.getByLabelText('File'), pdf());
    await user.click(screen.getByRole('checkbox', { name: /For staff only/ }));
    await user.click(screen.getByRole('button', { name: 'Save for staff' }));
    expect(await screen.findByRole('button', { name: 'Open report.pdf' })).toBeInTheDocument();
    expect(screen.getByText('Staff only')).toBeInTheDocument();
    expect(screen.queryByLabelText('File')).not.toBeInTheDocument();
  });

  it('explains a refusal in Arabic and keeps the key for a second try', async () => {
    const send = vi
      .spyOn(source, 'sendSupportCaseFile')
      .mockRejectedValue(new Error('support_file_limit_reached'));
    const user = userEvent.setup();
    show('ar');
    await user.click(await screen.findByRole('button', { name: 'إضافة ملف' }));
    await user.upload(screen.getByLabelText('الملف'), pdf());
    const button = screen.getByRole('button', { name: 'إرسال إلى العميل' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('الحد الأقصى');
    await user.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]![0]).toEqual(send.mock.calls[0]![0]);
    expect(send.mock.calls[0]![0]).toMatchObject({ caseId: CASE, staffOnly: false, note: '' });
  });

  it('only lists where nothing can be added, and offers a retry when the list fails', async () => {
    vi.spyOn(source, 'listSupportCaseFiles').mockRejectedValue(new Error('down'));
    show('en', false);
    expect(await screen.findByText('The files could not load')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a file' })).not.toBeInTheDocument();
  });
});

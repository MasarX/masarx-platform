import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as source from '@/lib/data-source';
import * as toast from '@/components/toastStore';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { UseDefaultSetting } from './UseDefaultSetting';

vi.mock('@/lib/data-source', async (load) => ({
  ...(await load<typeof import('@/lib/data-source')>()),
  liveRpc: vi.fn(),
}));
const liveRpc = vi.mocked(source.liveRpc);
const button = (needsApproval = false, onDone = vi.fn()) => (
  <UseDefaultSetting
    override={{ category: 'client_webhook_policy', scopeType: 'client', scopeId: 'c1' }}
    effect=""
    capability="settings.request"
    needsApproval={needsApproval}
    onDone={onDone}
  />
);

beforeEach(() => {
  vi.restoreAllMocks();
  liveRpc.mockReset();
});

describe('UseDefaultSetting', () => {
  it('needs a reason, then removes the value of this level', async () => {
    liveRpc.mockResolvedValue({ data: { outcome: 'removed' } } as never);
    const onDone = vi.fn();
    renderWithProviders(button(false, onDone), { capabilities: ['settings.request'] });
    await userEvent.click(screen.getByRole('button', { name: 'Use the default' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use the default' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Enter a reason.');
    expect(liveRpc).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'No longer needed');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use the default' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(liveRpc).toHaveBeenCalledWith('remove_settings_override_v1', {
      p_args: {
        category: 'client_webhook_policy',
        scope_type: 'client',
        scope_id: 'c1',
        reason: 'No longer needed',
      },
    });
  });

  it('says that nothing changes before an approval', async () => {
    liveRpc.mockResolvedValue({ data: { outcome: 'requested' } } as never);
    const pushToast = vi.spyOn(toast, 'pushToast');
    renderWithProviders(button(true), { capabilities: ['settings.request'] });
    await userEvent.click(screen.getByRole('button', { name: 'Use the default' }));
    await userEvent.type(await screen.findByLabelText('Reason'), 'Tidy up');
    await userEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        'Sent for approval. Nothing changes until it is approved.',
        'info',
      ),
    );
  });

  it('explains a refusal and is locked without the permission', async () => {
    liveRpc.mockRejectedValue(new Error('settings_override_in_use'));
    const { unmount } = renderWithProviders(button(), { capabilities: ['settings.request'] });
    await userEvent.click(screen.getByRole('button', { name: 'Use the default' }));
    await userEvent.type(await screen.findByLabelText('Reason'), 'x');
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Use the default' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Received requests still refer to this setting',
    );
    unmount();
    renderWithProviders(button(), { capabilities: ['settings.read'] });
    expect(screen.getByRole('button', { name: /Use the default/ })).toBeDisabled();
  });

  it('reads in Arabic', async () => {
    renderWithProviders(button(true), { locale: 'ar', capabilities: ['settings.request'] });
    await userEvent.click(screen.getByRole('button', { name: 'استخدام الافتراضي' }));
    expect(findUntranslated(await screen.findByRole('dialog'))).toEqual([]);
  });
});

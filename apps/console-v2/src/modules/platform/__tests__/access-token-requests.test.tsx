// Asking for a token change, answering a colleague and finishing: payloads, refusals and who may do what.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as source from '@/lib/data-source';
import { SourceTokenRequest } from '@/components/TokenRequest';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { TokenRequests } from '../access-token-requests';

vi.mock('@/lib/data-source', async (load) => ({
  ...(await load<typeof import('@/lib/data-source')>()),
  liveRpc: vi.fn(),
}));

const liveRpc = vi.mocked(source.liveRpc);
const waiting = {
  id: 'r1',
  source_id: 's1',
  source_name: 'Example store',
  status: 'pending',
  reason: 'Someone left',
  requested_at: '2026-01-05T08:00:00Z',
  requested_by_name: 'Example Person',
  is_own: false,
  token_changed: false,
};
const CAPS = [
  'token_rotation.read',
  'token_rotation.request',
  'token_rotation.approve',
  'webhooks.write',
  'webhooks.read',
];

function serve(items: object[], write: unknown = { ok: true, request: waiting }) {
  liveRpc.mockImplementation((async (name: string) => {
    if (name === 'ui_token_rotation_requests_v1') return { data: { items, total: items.length } };
    if (name === 'ui_saved_views_v1') return { data: { views: [], settings_views: {} } };
    if (write instanceof Error) throw write;
    return { data: write };
  }) as never);
}
const sent = (name: string) => liveRpc.mock.calls.filter(([rpc]) => rpc === name).map(([, args]) => args);
const list = (isAsking = false, onCloseAsk = vi.fn()) => (
  <TokenRequests
    sources={[{ id: 's1', name: 'Example store' }]}
    isAsking={isAsking}
    onCloseAsk={onCloseAsk}
  />
);
const panel = (isArchived = false) => (
  <SourceTokenRequest
    source={{ id: 's1', name: 'Example store' }}
    isArchived={isArchived}
    changeToken={<button type="button">Change now</button>}
  />
);
const openRequest = async () => {
  await userEvent.click(await screen.findByText('Example store'));
  return screen.findByRole('dialog');
};

beforeEach(() => {
  liveRpc.mockReset();
  localStorage.clear();
});

describe('token change requests', () => {
  it('asks with a source and a reason', async () => {
    serve([]);
    const onClose = vi.fn();
    renderWithProviders(list(true, onClose), { capabilities: CAPS });
    const form = await screen.findByRole('dialog');
    const submit = within(form).getByRole('button', { name: 'Ask for a token change' });
    await userEvent.click(submit);
    expect(within(form).getByRole('alert')).toHaveTextContent('Choose a source.');
    await userEvent.selectOptions(within(form).getByLabelText('Source'), 's1');
    await userEvent.click(submit);
    expect(within(form).getByRole('alert')).toHaveTextContent('Enter a reason.');
    await userEvent.type(within(form).getByLabelText('Why should the token change?'), 'Leaked');
    await userEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent('ui_request_token_rotation_v1')).toEqual([{ p_args: { source_id: 's1', reason: 'Leaked' } }]);
  });

  it('approves, and refuses only with a note', async () => {
    serve([waiting]);
    renderWithProviders(list(), { capabilities: CAPS });
    const request = await openRequest();
    await userEvent.click(within(request).getByRole('button', { name: 'Refuse' }));
    expect(within(request).getByRole('alert')).toHaveTextContent('Enter a note that says why you refuse.');
    expect(sent('ui_review_token_rotation_v1')).toEqual([]);
    await userEvent.type(within(request).getByRole('textbox'), 'Not needed');
    await userEvent.click(within(request).getByRole('button', { name: 'Refuse' }));
    await userEvent.click(within(request).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent('ui_review_token_rotation_v1')).toHaveLength(2));
    expect(sent('ui_review_token_rotation_v1')[0]).toEqual({
      p_args: { request_id: 'r1', decision: 'refuse', note: 'Not needed' },
    });
    expect(sent('ui_review_token_rotation_v1')[1]).toMatchObject({ p_args: { decision: 'approve' } });
  });

  it('gives the person who asked no way to answer', async () => {
    serve([{ ...waiting, is_own: true }]);
    renderWithProviders(list(), { capabilities: CAPS });
    const request = await openRequest();
    expect(within(request).getByText(/a colleague has to answer it/)).toBeInTheDocument();
    expect(within(request).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('locks the answer without the permission', async () => {
    serve([waiting]);
    renderWithProviders(list(), { capabilities: ['token_rotation.read'] });
    const request = await openRequest();
    expect(within(request).getByRole('button', { name: /Approve/ })).toBeDisabled();
  });

  it('explains a refusal from the server in words', async () => {
    serve([waiting], new Error('token_rotation_already_answered'));
    renderWithProviders(list(), { capabilities: CAPS });
    const request = await openRequest();
    await userEvent.click(within(request).getByRole('button', { name: 'Approve' }));
    expect(await within(request).findByRole('alert')).toHaveTextContent('This request was already answered.');
    expect(request).not.toHaveTextContent('token_rotation');
  });

  it('on a source: changes the token after the approval, then marks the request as done', async () => {
    serve([{ ...waiting, status: 'approved' }]);
    const { unmount } = renderWithProviders(panel(), { capabilities: CAPS });
    expect(await screen.findByRole('button', { name: 'Change now' })).toBeInTheDocument();
    expect(sent('ui_token_rotation_requests_v1')).toEqual([{ p_args: { source_id: 's1', limit: 200 } }]);
    unmount();
    serve([{ ...waiting, status: 'approved', token_changed: true }]);
    renderWithProviders(panel(), { capabilities: CAPS });
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as done' }));
    await waitFor(() =>
      expect(sent('ui_complete_token_rotation_v1')).toEqual([{ p_args: { request_id: 'r1' } }]),
    );
  });

  it('on a source: asks nothing without permission and offers nothing when archived', async () => {
    serve([]);
    const { unmount } = renderWithProviders(panel(), { capabilities: ['webhooks.read'] });
    expect(liveRpc).not.toHaveBeenCalledWith('ui_token_rotation_requests_v1', expect.anything());
    unmount();
    renderWithProviders(panel(true), { capabilities: CAPS });
    await waitFor(() => expect(sent('ui_token_rotation_requests_v1')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText('Ask for a token change')).not.toBeInTheDocument());
  });

  it('reads in Arabic', async () => {
    serve([waiting]);
    renderWithProviders(list(), { locale: 'ar', capabilities: CAPS });
    const request = await openRequest();
    expect(within(request).getByRole('button', { name: 'موافقة' })).toBeInTheDocument();
    expect(findUntranslated(request, ['Example store', 'Example Person', 'Someone left'])).toEqual([]);
  });
});

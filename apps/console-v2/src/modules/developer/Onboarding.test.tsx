import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DeveloperSetup } from '../../../../shared/developer-onboarding/Setup';
import {
  sandboxTest,
  approvedScopes,
  checkCredentials,
  samples,
  type Rpc,
} from '../../../../shared/developer-onboarding/contract';

const empty = {
  plugins: null,
  connections: null,
  events: null,
  more: false,
  canTest: false,
  canCreate: false,
};
const scope = { p_org: 'org', p_client: null };
function mount(rpc: Rpc, client: string | null = null, locale = 'en') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeveloperSetup scope={{ ...scope, p_client: client }} actor="actor" locale={locale} rpc={rpc} />
    </QueryClientProvider>,
  );
}

describe('Developer onboarding', () => {
  it.each(['42501', 'invalid_filter'])(
    'surfaces %s without falling back to empty or stale data',
    async (code) => {
      const rpc = vi.fn().mockRejectedValue({ code });
      mount(rpc);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        code === '42501' ? /access to integrations/ : /load integrations/,
      );
      expect(rpc.mock.calls).toEqual([['developer_onboarding_v1', { ...scope, p_page: 0 }]]);
      expect(screen.queryByText('Request examples')).toBeNull();
    },
  );

  it('uses the signed-in client and catalog version, with no inbound token call', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        ...empty,
        events: [
          { event_key: 'shipment.status_changed', title_en: 'Status', title_ar: 'الحالة', version: 2 },
        ],
      })
      .mockResolvedValueOnce({
        destination: 'd',
        subscription: 's',
        client: 'c',
        event: 'shipment.status_changed',
        version: 2,
      });
    mount(rpc, 'c');
    fireEvent.change(await screen.findByLabelText('Destination name'), { target: { value: 'Updates' } });
    fireEvent.change(screen.getByLabelText(/HTTPS endpoint/), {
      target: { value: 'https://example.test/hook' },
    });
    fireEvent.click(screen.getByText('Subscribe'));
    expect(await screen.findByRole('status')).toHaveTextContent('Subscription saved');
    expect(rpc.mock.calls).toEqual([
      ['developer_onboarding_v1', { p_org: 'org', p_client: 'c', p_page: 0 }],
      [
        'developer_subscribe_v1',
        {
          p_org: 'org',
          p_client: 'c',
          p_target: 'c',
          p_name: 'Updates',
          p_url: 'https://example.test/hook',
          p_event: 'shipment.status_changed',
          p_version: 2,
        },
      ],
    ]);
  });

  it('uses only the approved binding and verifies the checked credential generation', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        configured: true,
        connection_id: 'c',
        provider_binding: { scopes: ['read'] },
        oauth_metadata: { scopes: ['write'] },
      })
      .mockResolvedValueOnce({
        ok: true,
        connection_id: 'c',
        status: 'ready',
        test_kind: 'credential_presence',
        credential_generation: 3,
        last_tested_credential_generation: 2,
      });
    expect(await approvedScopes(rpc, 'c')).toEqual(['read']);
    await expect(checkCredentials(rpc, 'c')).rejects.toThrow('unconfirmed_credentials');
  });

  it('isolates Arabic client scopes and hides unavailable actions', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        ...empty,
        connections: [{ id: 'c', name: 'Demo', auth_type: 'oauth2_authorization_code_pkce' }],
      })
      .mockResolvedValueOnce({ configured: false });
    mount(rpc, 'client-id', 'ar');
    expect((await screen.findByText('لا يوجد ربط معتمد للتفويض.')).closest('[dir]')).toHaveAttribute(
      'dir',
      'rtl',
    );
    expect(screen.queryByText('التفويض عبر OAuth')).toBeNull();
    expect(screen.queryByText('تشغيل اختبار معزول')).toBeNull();
    expect(screen.getByText('client-id').tagName).toBe('BDI');
  });

  it.each([
    [true, true],
    [false, true],
    [true, false],
  ])(
    'requires matching sandbox ledger evidence, sandbox_mode=%s, saved step=%s',
    async (sandbox_mode, ok) => {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          plugin_id: 'p',
          plugin_version_id: 'v',
          correlation_id: 'cid',
          validation_run_id: 'r',
          steps: [{ name: 'respond', ok: true }],
        })
        .mockResolvedValueOnce({
          id: 'r',
          organization_id: 'org',
          run_type: 'test',
          plugin_version_id: 'v',
          correlation_id: 'cid',
          sandbox_mode,
          result_payload: { plugin_id: 'p', steps: [{ name: 'respond', ok }] },
          status: 'succeeded',
        });
      const result = sandboxTest(rpc, scope, 'p');
      if (sandbox_mode && ok) await expect(result).resolves.toBe('cid');
      else await expect(result).rejects.toThrow('sandbox_unconfirmed');
      expect(rpc.mock.calls.map(([name]) => name)).toEqual([
        'test_integration_plugin_v1',
        'ui_get_resource_v1',
      ]);
      for (const sample of Object.values(samples(scope, 'p')))
        expect(sample).toContain('test_integration_plugin_v1');
    },
  );
});

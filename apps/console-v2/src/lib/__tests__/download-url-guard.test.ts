import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('../supabase', () => ({
  getSupabaseClient: () => ({
    functions: { invoke: invokeMock },
  }),
  rpc: vi.fn(),
  isRealtimeEnabled: () => false,
}));

import { resolve_resource_download_url_v1 } from '../data-source/resource-import';
import { ui_get_organization_logo_url_v1 } from '../data-source/platform';

describe('console-v2 external download and logo URL validation', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://console.example.invalid/1234',
    'http://storage.example.test/object/sign/labels/shp.pdf',
    'https://user:pass@storage.example.test/object/sign/labels/shp.pdf',
    '//evil.example/file.pdf',
    'https://storage.example.test\\evil/file.pdf',
  ])('rejects unsafe URL %s from ui-resource-download and organization-profile', async (unsafeUrl) => {
    invokeMock.mockResolvedValueOnce({ data: { url: unsafeUrl }, error: null });
    await expect(
      resolve_resource_download_url_v1({ resource: 'labels', id: '00000000-0000-4000-8000-000000000132' }),
    ).rejects.toThrow(/untrusted|unsafe|valid|signed URL/i);

    invokeMock.mockResolvedValueOnce({ data: { ok: true, signed_url: unsafeUrl }, error: null });
    await expect(ui_get_organization_logo_url_v1('00000000-0000-4000-8000-000000000001')).rejects.toThrow(
      /untrusted|unsafe|valid|logo/i,
    );
  });

  it.each([
    'https://storage.example.test/object/sign/labels/shp.pdf?token=signed',
    'http://127.0.0.1:54321/storage/v1/object/sign/labels/shp.pdf?token=signed',
    'http://localhost:54321/storage/v1/object/sign/labels/shp.pdf?token=signed',
  ])('accepts clean HTTPS and loopback HTTP URL %s', async (safeUrl) => {
    invokeMock.mockResolvedValueOnce({ data: { url: safeUrl }, error: null });
    await expect(
      resolve_resource_download_url_v1({ resource: 'labels', id: '00000000-0000-4000-8000-000000000132' }),
    ).resolves.toMatchObject({ url: safeUrl });

    invokeMock.mockResolvedValueOnce({ data: { ok: true, signed_url: safeUrl }, error: null });
    await expect(ui_get_organization_logo_url_v1('00000000-0000-4000-8000-000000000001')).resolves.toBe(
      safeUrl,
    );
  });
});

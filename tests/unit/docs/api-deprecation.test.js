describe('runtime API deprecation headers', () => {
  test('emits UTC Sunset and versioned Link headers', async () => {
    const { applyApiDeprecationHeaders } = await import('../../../supabase/functions/_shared/api-deprecation.mjs');
    const headers = applyApiDeprecationHeaders({}, {
      deprecated: true,
      sunset: '2027-01-01T00:00:00Z',
      link: '/v1/deprecation',
    });
    expect(headers.get('deprecation')).toBe('true');
    expect(headers.get('sunset')).toBe('Fri, 01 Jan 2027 00:00:00 GMT');
    expect(headers.get('link')).toBe('</v1/deprecation>; rel="deprecation"');
  });

  test('rejects non-UTC sunset and unversioned links', async () => {
    const { applyApiDeprecationHeaders } = await import('../../../supabase/functions/_shared/api-deprecation.mjs');
    expect(() => applyApiDeprecationHeaders({}, { deprecated: true, sunset: '2027-01-01T00:00:00+04:00', link: '/v1/deprecation' })).toThrow('UTC');
    expect(() => applyApiDeprecationHeaders({}, { deprecated: true, sunset: '2027-01-01T00:00:00Z', link: '/docs/deprecation' })).toThrow('versioned path');
  });
});

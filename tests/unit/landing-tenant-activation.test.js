/**
 * @jest-environment jsdom
 */

const path = require('path');
const { waitFor } = require('@testing-library/react');

const technicalTerms = /\b(?:FieldOps|FastFleet|Webhooks?|SLA|SDK|JSON|XML|CSV|form-data|HTTP|3PL|ERP|OpenStreetMap|Overture Maps|EN)\b/g;

const activationMarkup = () => '<section data-tenant-activation hidden aria-labelledby="tenant-title">'
  + '<h2 id="tenant-title" data-i18n="tenant_activation_title"></h2>'
  + '<span data-tenant-status-badge role="status"></span>'
  + '<button type="button" data-tenant-status-refresh>Refresh</button>'
  + '<p data-tenant-status-message></p>'
  + '<ol data-tenant-funnel>'
  + ['signup', 'approval', 'team', 'integration', 'shipment', 'readiness']
    .map((key) => `<li data-tenant-step="${key}"><span>${key}</span></li>`).join('')
  + '</ol><div data-tenant-activation-actions hidden>'
  + ['team', 'integration', 'shipment', 'readiness']
    .map((key) => `<a data-tenant-link="${key}" href="#" hidden>${key}</a>`).join('')
  + '</div></section>';

function loadLanding({ runtime, fetchImpl, htmlLang = 'en', url } = {}) {
  jest.resetModules();
  document.documentElement.lang = htmlLang;
  document.documentElement.dir = htmlLang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = '<form data-contact-form>'
    + '<input name="full_name" value="Reviewer" required><input type="email" name="email" value="qa@example.test" required>'
    + '<input name="organization_name" value="QA Org" required><input name="website_url" value="https://qa.example.test">'
    + '<button type="submit">Contact</button><button type="button" data-tenant-signup-submit>Tenant signup</button>'
    + '</form><p data-contact-status></p><p data-tenant-signup-status></p>' + activationMarkup();
  window.MASARX_RUNTIME = runtime || {};
  window.MASARX_LANDING = undefined;
  window.fetch = fetchImpl;
  global.fetch = fetchImpl;
  window.history.replaceState({}, '', url || (htmlLang === 'ar' ? '/ar/' : '/'));
  require(path.resolve(__dirname, '../../docs/marketing/landing-v2/content.js'));
  require(path.resolve(__dirname, '../../docs/marketing/landing-v2/app.js'));
}

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 400, text: async () => JSON.stringify(body) };
}

describe('landing tenant activation funnel', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  test('keeps every tenant activation Arabic copy string free of non-technical Latin text', () => {
    loadLanding({ htmlLang: 'ar', fetchImpl: jest.fn() });
    const arabicCopy = Object.entries(window.MASARX_LANDING.i18n)
      .filter(([key, value]) => key.startsWith('tenant_') && typeof value?.ar === 'string')
      .map(([key, value]) => ({ key, value: value.ar.replace(/\{[^}]+\}/g, '') }));

    expect(arabicCopy.length).toBeGreaterThan(0);
    expect(arabicCopy.filter(({ value }) => /\p{Script=Latin}/u.test(value.replace(technicalTerms, '')))).toEqual([]);
  });

  test('tracks pending status from the live endpoint and persists the scoped reference', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-pending', status: 'pending' }))
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-pending', status: 'pending', activation: { steps: [{ key: 'team', status: 'current' }] } }));
    loadLanding({ runtime: { tenantSignupEndpoint: '/tenant', tenantSignupStatusEndpoint: '/tenant-status', portalUrl: 'https://portal.example.test' }, fetchImpl: fetchMock });
    document.querySelector('[data-tenant-signup-submit]').click();
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/under review/i));
    expect(document.querySelector('[data-tenant-activation]').hidden).toBe(false);
    expect(document.querySelector('[data-tenant-step="approval"]').dataset.state).toBe('current');
    expect(JSON.parse(window.sessionStorage.getItem('masarx_tenant_signup_status_v1'))).toEqual({ token: 'tsr-pending', reference: 'tsr-pending' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ token: 'tsr-pending', request_id: 'tsr-pending' });
  });

  test('renders approved activation progress and server-provided deep links', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-approved', status: 'pending' }))
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-approved', status: 'approved', activation: {
        links: { team: 'https://portal.example.test/account/team', integration: '/integrations', shipment: '/resources/shipments/new', readiness: '/settings/readiness' },
        steps: [
          { key: 'team_invite', status: 'done' }, { key: 'api_key_webhook', status: 'current' },
          { key: 'first_shipment', status: 'pending' }, { key: 'readiness', status: 'pending' },
        ],
      } }));
    loadLanding({ runtime: { tenantSignupEndpoint: '/tenant', tenantSignupStatusEndpoint: '/tenant-status', portalUrl: 'https://portal.example.test' }, fetchImpl: fetchMock });
    document.querySelector('[data-tenant-signup-submit]').click();
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/approved/i));
    expect(document.querySelector('[data-tenant-activation-actions]').hidden).toBe(false);
    expect(document.querySelector('[data-tenant-step="team"]').dataset.state).toBe('done');
    expect(document.querySelector('[data-tenant-step="integration"]').dataset.state).toBe('current');
    expect(document.querySelector('[data-tenant-link="team"]').href).toBe('https://portal.example.test/account/team');
    expect(document.querySelector('[data-tenant-link="integration"]').href).toBe('https://portal.example.test/integrations');
  });

  test('rejects activation links outside the configured Portal origin', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-links', status: 'approved', activation: {
        links: { team: 'https://untrusted.example.test/account/team', integration: '/integrations' },
      } }));
    loadLanding({ runtime: { tenantSignupStatusEndpoint: '/tenant-status', portalUrl: 'https://portal.example.test' }, fetchImpl: fetchMock });
    window.sessionStorage.setItem('masarx_tenant_signup_status_v1', JSON.stringify({ token: 'tsr-links', reference: 'tsr-links' }));
    // Re-load after seeding storage so the activation hydration path runs.
    loadLanding({ runtime: { tenantSignupStatusEndpoint: '/tenant-status', portalUrl: 'https://portal.example.test' }, fetchImpl: fetchMock });
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/approved/i));
    expect(document.querySelector('[data-tenant-link="team"]').hidden).toBe(true);
    expect(document.querySelector('[data-tenant-link="integration"]').href).toBe('https://portal.example.test/integrations');
  });

  test('removes status credentials from the URL after persisting them', async () => {
    const fetchMock = jest.fn().mockResolvedValue(response({ ok: true, request_id: 'tsr-query', status: 'pending' }));
    loadLanding({ url: '/?tenant_status_token=tsr-query&request_id=tsr-query&utm_source=test', runtime: { tenantSignupStatusEndpoint: '/tenant-status' }, fetchImpl: fetchMock });
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/under review/i));
    expect(window.location.search).toBe('?utm_source=test');
    expect(JSON.parse(window.sessionStorage.getItem('masarx_tenant_signup_status_v1'))).toEqual({ token: 'tsr-query', reference: 'tsr-query' });
  });

  test('shows rejected status without exposing activation actions', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-rejected', status: 'pending' }))
      .mockResolvedValueOnce(response({ ok: true, request_id: 'tsr-rejected', status: 'rejected' }));
    loadLanding({ runtime: { tenantSignupEndpoint: '/tenant', tenantSignupStatusEndpoint: '/tenant-status' }, fetchImpl: fetchMock });
    document.querySelector('[data-tenant-signup-submit]').click();
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/not approved/i));
    expect(document.querySelector('[data-tenant-step="approval"]').dataset.state).toBe('blocked');
    expect(document.querySelector('[data-tenant-activation-actions]').hidden).toBe(true);
  });

  test('hydrates and refreshes a saved status after reload in Arabic RTL', async () => {
    window.sessionStorage.setItem('masarx_tenant_signup_status_v1', JSON.stringify({ token: 'tsr-reload', reference: 'tsr-reload' }));
    const fetchMock = jest.fn().mockResolvedValue(response({ ok: true, request_id: 'tsr-reload', status: 'approved' }));
    loadLanding({ htmlLang: 'ar', runtime: { tenantSignupStatusEndpoint: '/tenant-status', portalUrl: 'https://portal.example.test' }, fetchImpl: fetchMock });
    await waitFor(() => expect(document.querySelector('[data-tenant-status-badge]').textContent).toMatch(/تمت الموافقة/));
    expect(document.documentElement.dir).toBe('rtl');
    expect(fetchMock).toHaveBeenCalledWith('/tenant-status', expect.objectContaining({ method: 'POST' }));
  });
});

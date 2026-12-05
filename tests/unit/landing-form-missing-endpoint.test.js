/**
 * @jest-environment jsdom
 */

// Issue #424: a landing form whose own endpoint is unset is unavailable on load, even when other
// forms have their endpoints. It shows its existing English or Arabic message and cannot be used.

const path = require('path');
const { waitFor } = require('@testing-library/react');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');

const CONTACT_HTML = '<form data-contact-form><input name="full_name" value="Reviewer" required>'
  + '<input type="email" name="email" value="qa@example.test" required>'
  + '<input name="organization_name" value="QA Org" required>'
  + '<select name="volume"><option value="0-10k" selected>0-10k</option></select>'
  + '<textarea name="notes"></textarea>'
  + '<button type="submit">Contact</button>'
  + '<button type="button" data-tenant-signup-submit>Tenant signup</button>'
  + '<p data-tenant-signup-status></p><p data-contact-status></p></form>';
const DRIVER_HTML = '<form data-driver-form><input name="full_name" value="Driver" required>'
  + '<button type="submit">Apply</button><p data-driver-status></p></form>';
const DRIVER_STATUS_HTML = '<form data-driver-status-form><input name="status_token" value="token-1" required>'
  + '<button type="submit">Check</button><p data-driver-status-lookup></p></form>';
const TRACK_HTML = '<main data-public-tracking-page>'
  + '<section data-track-stage="lookup"><form data-track-lookup-form><input name="reference" value="REF">'
  + '<button type="submit">Continue</button><p data-track-lookup-status></p></form></section>'
  + '<section data-track-stage="verify"><form data-track-verify-form><input name="phone_last3" value="123">'
  + '<button type="submit">Verify</button><p data-track-verify-status></p></form></section></main>';

const INDEX_HTML = CONTACT_HTML + DRIVER_HTML + DRIVER_STATUS_HTML;
// Every endpoint except the contact pair, so no case also loads the client logo feed.
const OTHER_ENDPOINTS = {
  driverSignupEndpoint: '/driver',
  driverSignupEntryKey: 'fixture-driver-entry',
  driverApplicationStatusEndpoint: '/driver-status',
  trackingEndpoint: '/tracking',
  turnstileSiteKey: '',
};

const CASES = [
  {
    name: 'contact (no contact or tenant endpoint)',
    page: '', html: INDEX_HTML, form: '[data-contact-form]', status: '[data-contact-status]',
    key: 'form_status_missing_endpoint', runtime: OTHER_ENDPOINTS,
  },
  {
    name: 'driver application',
    page: '', html: INDEX_HTML, form: '[data-driver-form]', status: '[data-driver-status]',
    key: 'driver_form_status_missing_endpoint',
    runtime: { ...OTHER_ENDPOINTS, driverSignupEndpoint: '', contactEndpoint: '', tenantSignupEndpoint: '/tenant' },
  },
  {
    name: 'driver status',
    page: '', html: INDEX_HTML, form: '[data-driver-status-form]', status: '[data-driver-status-lookup]',
    key: 'driver_status_missing_endpoint',
    runtime: { ...OTHER_ENDPOINTS, driverApplicationStatusEndpoint: '', tenantSignupEndpoint: '/tenant' },
  },
  {
    name: 'tracking lookup',
    page: 'track/', html: TRACK_HTML, form: '[data-track-lookup-form]', status: '[data-track-lookup-status]',
    key: 'track_status_missing_endpoint', runtime: { ...OTHER_ENDPOINTS, trackingEndpoint: '' },
  },
  {
    name: 'tracking verify',
    page: 'track/', html: TRACK_HTML, form: '[data-track-verify-form]', status: '[data-track-verify-status]',
    key: 'track_status_missing_endpoint', runtime: { ...OTHER_ENDPOINTS, trackingEndpoint: '' },
  },
];

function load({ lang = 'en', page, html, runtime }) {
  jest.resetModules();
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = `<button type="button" data-lang-toggle>AR</button>${html}`;
  document.querySelectorAll('[data-track-stage]').forEach((stage) => { stage.scrollIntoView = jest.fn(); });
  window.MASARX_RUNTIME = runtime;
  window.MASARX_LANDING = undefined;
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, text: async () => '{"ok":true}' });
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  delete window.turnstile;
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `http://localhost/${lang === 'ar' ? 'ar/' : ''}${page}`);
  require(path.join(landingDir, 'content.js'));
  require(path.join(landingDir, 'app.js'));
  return fetchMock;
}

const controlsOf = (selector) => [...document.querySelector(selector).querySelectorAll('input, select, textarea, button')];

const languages = ['en', 'ar'];
const localizedCases = CASES.flatMap((c) => languages.map((lang) => [c.name, lang, c]));

describe('landing form with a missing endpoint', () => {
  test.each(localizedCases)(
    '%s (%s) is disabled with its unavailable message and sends nothing',
    (_name, lang, c) => {
      const fetchMock = load({ ...c, lang });
      const form = document.querySelector(c.form);
      const status = document.querySelector(c.status);

      expect(controlsOf(c.form).length).toBeGreaterThan(0);
      expect(controlsOf(c.form).every((control) => control.disabled)).toBe(true);
      expect(status.textContent).toBe(window.MASARX_LANDING.i18n[c.key][lang]);
      expect(status.classList.contains('is-error')).toBe(true);

      // Each submit handler reaches its endpoint check and any fetch call before its first await,
      // so a request would already be recorded when dispatch returns.
      form.querySelectorAll('button').forEach((button) => button.click());
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(localizedCases)('%s (%s) stays enabled when its endpoint is set', (_name, lang, c) => {
    load({ ...c, lang, runtime: { ...OTHER_ENDPOINTS, contactEndpoint: '/contact', tenantSignupEndpoint: '/tenant' } });
    expect(controlsOf(c.form).some((control) => control.disabled)).toBe(false);
    expect(document.querySelector(c.status).textContent).toBe('');
  });

  test.each(languages)('contact form stays usable for tenant signup when only the contact endpoint is unset (%s)', (lang) => {
    load({ page: '', html: INDEX_HTML, lang, runtime: { ...OTHER_ENDPOINTS, tenantSignupEndpoint: '/tenant' } });
    expect(controlsOf('[data-contact-form]').some((control) => control.disabled)).toBe(false);
  });

  test.each(languages)('driver form with an endpoint but no entry key stays enabled and refuses on submit (%s)', (lang) => {
    const fetchMock = load({ page: '', html: INDEX_HTML, lang, runtime: { ...OTHER_ENDPOINTS, driverSignupEntryKey: '' } });
    expect(controlsOf('[data-driver-form]').some((control) => control.disabled)).toBe(false);
    document.querySelector('[data-driver-form] button[type="submit"]').click();
    expect(document.querySelector('[data-driver-status]').classList.contains('is-error')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(languages.flatMap((lang) => [[lang, '', true], [lang, '/driver-documents', false]]))(
    'requested-documents step (%s) with documents endpoint "%s" is disabled: %s',
    async (lang, documentsEndpoint, disabled) => {
      const html = DRIVER_STATUS_HTML + '<form data-driver-documents-form hidden><div data-driver-documents-fields></div>'
        + '<textarea name="note"></textarea><button type="submit">Send</button>'
        + '<button type="button" data-driver-documents-abandon hidden>Abandon</button>'
        + '<p data-driver-documents-status></p></form>';
      const fetchMock = load({ page: '', html, lang, runtime: {
        ...OTHER_ENDPOINTS, driverApplicationDocumentsEndpoint: documentsEndpoint } });
      fetchMock.mockResolvedValue({ ok: true, text: async () => JSON.stringify({
        ok: true, application_state: 'additional_documents_requested', requested_documents: ['driving_licence'] }) });
      document.querySelector('[data-driver-status-form]').dispatchEvent(new Event('submit', { cancelable: true }));
      const form = document.querySelector('[data-driver-documents-form]');
      await waitFor(() => expect(form.hidden).toBe(false));
      expect(form.querySelector('input[type="file"]')).not.toBeNull();
      expect(controlsOf('[data-driver-documents-form]').map((control) => control.disabled))
        .toEqual(controlsOf('[data-driver-documents-form]').map(() => disabled));
      expect(document.querySelector('[data-driver-documents-status]').textContent)
        .toBe(disabled ? window.MASARX_LANDING.i18n.driver_status_missing_endpoint[lang] : '');
      if (!disabled) return;
      form.querySelector('button[type="submit"]').click();
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  test('a form the DEV build already disabled does not repeat the unavailable message', () => {
    const html = DRIVER_HTML.replace('<input', '<fieldset class="dev-form-disabled" disabled><input')
      .replace('</form>', '</fieldset></form>');
    load({ page: '', html, runtime: { ...OTHER_ENDPOINTS, driverSignupEndpoint: '' } });
    expect(document.querySelector('[data-driver-status]').textContent).toBe('');
  });
});

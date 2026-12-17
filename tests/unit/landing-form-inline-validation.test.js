/**
 * @jest-environment jsdom
 */

// Issue #2575: every Landing and public tracking form sets novalidate, so a native validation
// bubble (in the browser's language, not the page's) never appears. An empty or malformed field is
// marked aria-invalid, described by the form's status line, focused, and explained there in EN or AR.
const fs = require('fs');
const path = require('path');
const { setImmediate: realSetImmediate } = require('timers');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');
const readMain = (file) => fs.readFileSync(path.join(landingDir, file), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
const PAGES = { index: { html: readMain('index.html'), page: '' }, track: { html: readMain('track.html'), page: 'track/' } };

const RUNTIME = {
  contactEndpoint: '/contact',
  tenantSignupEndpoint: '/tenant',
  driverSignupEndpoint: '/driver',
  driverSignupEntryKey: 'fixture-driver-entry',
  driverApplicationStatusEndpoint: '/driver-status',
  trackingEndpoint: '/tracking',
  turnstileSiteKey: '',
};

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
};

async function load(pageKey, lang) {
  jest.resetModules();
  const { html, page } = PAGES[pageKey];
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = `<button type="button" data-lang-toggle>AR</button>${html}`;
  // No runtime.navigate: the language toggle then switches in place through history.pushState.
  window.MASARX_RUNTIME = { ...RUNTIME };
  window.MASARX_LANDING = undefined;
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{"ok":true}' });
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  delete window.turnstile;
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `http://localhost/${lang === 'ar' ? 'ar/' : ''}${page}`);
  require(path.join(landingDir, 'content.js'));
  require(path.join(landingDir, 'app.js'));
  await flush();
  fetchMock.mockClear();
  return { fetchMock, i18n: window.MASARX_LANDING.i18n };
}

const fill = (form, values) => Object.entries(values).forEach(([name, value]) => {
  const field = form.elements[name];
  field.value = value;
});

// Each case leaves one rule broken; `invalid` is the field that must be marked and focused first.
const CASES = [
  { name: 'contact, empty', page: 'index', form: '[data-contact-form]', status: '[data-contact-status]',
    values: {}, invalid: 'full_name', key: 'form_status_required' },
  { name: 'contact, bad email', page: 'index', form: '[data-contact-form]', status: '[data-contact-status]',
    values: { full_name: 'Reviewer', email: 'not-an-email', organization_name: 'QA Org' }, invalid: 'email', key: 'form_status_invalid_email' },
  { name: 'contact, bad website', page: 'index', form: '[data-contact-form]', status: '[data-contact-status]',
    values: { full_name: 'Reviewer', email: 'qa@example.test', organization_name: 'QA Org', website_url: 'company' },
    invalid: 'website_url', key: 'form_status_invalid_url' },
  { name: 'tenant signup, empty', page: 'index', form: '[data-contact-form]', status: '[data-tenant-signup-status]',
    submit: '[data-tenant-signup-submit]', values: {}, invalid: 'full_name', key: 'form_status_required' },
  { name: 'driver signup, empty', page: 'index', form: '[data-driver-form]', status: '[data-driver-status]',
    values: {}, invalid: 'full_name', key: 'form_status_required' },
  { name: 'driver status, empty', page: 'index', form: '[data-driver-status-form]', status: '[data-driver-status-lookup]',
    values: {}, invalid: 'status_token', key: 'form_status_required' },
  { name: 'tracking lookup, empty', page: 'track', form: '[data-track-lookup-form]', status: '[data-track-lookup-status]',
    values: {}, invalid: 'reference', key: 'form_status_required' },
  { name: 'tracking verify, not 3 digits', page: 'track', form: '[data-track-verify-form]', status: '[data-track-verify-status]',
    values: { phone_last3: '12a' }, invalid: 'phone_last3', key: 'form_status_invalid_format' },
  { name: 'reschedule, no date', page: 'track', form: '[data-track-reschedule-form]', status: '[data-track-reschedule-status]',
    values: {}, invalid: 'requested_date', key: 'form_status_required' },
  { name: 'location change, empty', page: 'track', form: '[data-track-location-form]', status: '[data-track-location-status]',
    values: {}, invalid: 'address_text', key: 'form_status_required' },
];

const languages = ['en', 'ar'];

let reportValidity;
beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  reportValidity = jest.spyOn(HTMLFormElement.prototype, 'reportValidity');
});
afterEach(() => reportValidity.mockRestore());

describe('landing forms validate inline in the page language', () => {
  test.each(Object.keys(PAGES))('every <form> on %s sets novalidate', (pageKey) => {
    document.body.innerHTML = PAGES[pageKey].html;
    const forms = [...document.querySelectorAll('form')];
    expect(forms.length).toBeGreaterThan(0);
    expect(forms.filter((form) => !form.noValidate).map((form) => form.outerHTML.slice(0, 80))).toEqual([]);
  });

  test.each(CASES.flatMap((c) => languages.map((lang) => [c.name, lang, c])))(
    '%s (%s) marks, describes, focuses and explains the field without a native bubble',
    async (_name, lang, c) => {
      const { fetchMock, i18n } = await load(c.page, lang);
      const form = document.querySelector(c.form);
      const status = document.querySelector(c.status);
      fill(form, c.values);

      if (c.submit) document.querySelector(c.submit).click();
      else form.requestSubmit();
      await flush();

      const field = form.elements[c.invalid];
      expect(status.textContent).toBe(i18n[c.key][lang]);
      expect(status.classList.contains('is-error')).toBe(true);
      expect(form.contains(status)).toBe(true);
      expect(status.getAttribute('aria-live')).toBe('polite');
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(field.getAttribute('aria-describedby').split(' ')).toContain(status.id);
      expect(document.activeElement).toBe(field);
      expect([...form.elements].filter((el) => el.willValidate && el.validity.valid)
        .some((el) => el.hasAttribute('aria-invalid'))).toBe(false);
      expect(reportValidity).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      // Editing the field clears its mark and leaves only the descriptions it had before.
      field.value = 'x';
      field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      expect(field.hasAttribute('aria-invalid')).toBe(false);
      expect(field.hasAttribute('aria-describedby')).toBe(false);
    },
  );

  test('the validation message follows a language switch', async () => {
    const { i18n } = await load('track', 'en');
    const form = document.querySelector('[data-track-lookup-form]');
    form.requestSubmit();
    await flush();
    const status = document.querySelector('[data-track-lookup-status]');
    expect(status.textContent).toBe(i18n.form_status_required.en);
    document.querySelector('[data-lang-toggle]').click();
    await flush();
    expect(document.documentElement.lang).toBe('ar');
    expect(status.textContent).toBe(i18n.form_status_required.ar);
  });

  test('a field keeps its own description while marked and after it is fixed', async () => {
    await load('track', 'en');
    const form = document.querySelector('[data-track-option-form]');
    const instruction = form.querySelector('[data-track-option-instruction]');
    instruction.closest('[hidden]')?.removeAttribute('hidden');
    const optionStatus = document.querySelector('[data-track-option-status]');
    form.requestSubmit();
    await flush();
    expect(instruction.getAttribute('aria-invalid')).toBe('true');
    expect(instruction.getAttribute('aria-describedby')).toBe(`track-option-counter ${optionStatus.id}`);
    instruction.value = 'Behind the gate';
    instruction.dispatchEvent(new Event('input', { bubbles: true }));
    expect(instruction.getAttribute('aria-describedby')).toBe('track-option-counter');
  });
});

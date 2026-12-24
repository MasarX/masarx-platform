/**
 * @jest-environment jsdom
 */

// #412: a verified tracking session can message support or, while the shipment is out for
// delivery, send a masked in-app message to the courier. The card's <form> holds its one
// status region (WCAG 4.1.3), and no phone number, courier or run identifier reaches the page.
const fs = require('fs');
const path = require('path');
const { setImmediate: realSetImmediate } = require('timers');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');
const trackMain = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
const SESSION_KEY = 'masarx_tracking_session_v1';
const CASE_ID = '7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const LIVE = '[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"], [role="log"]';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAW_CODES = /no_active_courier|rate_limited|invalid_request|courier_message|contact_support|masked_channel|in_app/;

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
};

const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, text: async () => JSON.stringify(body) });

function sessionBody(contact = { can_contact_support: true, can_message_courier: true, support_case_open: false }, status = 'out_for_delivery') {
  return {
    ok: true,
    tracking: {
      contact,
      feedback: { can_submit: false, submitted: null },
      shipment: { tracking_number: 'MX-1', status, service_type: 'standard' },
      actions: {},
      live_delivery: null,
    },
  };
}

const SUPPORT_RECEIPT = { ok: true, target: 'support', support_case_id: CASE_ID, message_id: 'aa11bb22-cc33-4d44-8e55-ff6677889900', created_at: '2026-12-17T09:00:00Z' };
const COURIER_RECEIPT = { ok: true, target: 'courier', message_id: 'bb11bb22-cc33-4d44-8e55-ff6677889900', created_at: '2026-12-17T09:00:00Z', masked_channel: 'in_app' };

async function loadTrackingPage({ lang = 'en', session = sessionBody(), contact } = {}) {
  jest.resetModules();
  const fetchMock = jest.fn((url, init) => {
    const target = String(url);
    if (target.endsWith('/tracking/session')) return json(session);
    if (target.endsWith('/tracking/contact')) {
      if (typeof contact === 'function') return contact(JSON.parse(init.body));
      const sent = JSON.parse(init.body);
      return json(contact?.body ?? (sent.target === 'courier' ? COURIER_RECEIPT : SUPPORT_RECEIPT), contact?.status ?? 200);
    }
    return json({ ok: false, error: { code: 'not_found' } }, 404);
  });
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = `<button type="button" data-lang-toggle>AR</button>${trackMain}`;
  window.MASARX_RUNTIME = { trackingEndpoint: '/tracking', turnstileSiteKey: '', navigate: jest.fn(), replace: jest.fn() };
  window.MASARX_LANDING = undefined;
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  delete window.L;
  window.sessionStorage.setItem(SESSION_KEY, 'session-token');
  window.history.replaceState({}, '', `http://localhost/${lang === 'ar' ? 'ar/' : ''}track/`);
  require(path.join(landingDir, 'content.js'));
  const i18n = window.MASARX_LANDING.i18n;
  require(path.join(landingDir, 'app.js'));
  await flush();
  const q = (name) => document.querySelector(`[data-track-contact${name ? `-${name}` : ''}]`);
  const radio = (target) => document.querySelector(`[data-track-contact-target="${target}"]`);
  const calls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/tracking/contact'));
  const sentBodies = () => calls().map(([, init]) => JSON.parse(init.body));
  const choose = (target) => {
    radio(target).click();
    radio(target).dispatchEvent(new Event('change', { bubbles: true }));
  };
  const type = (name, value) => {
    q(name).value = value;
    q(name).dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = async () => {
    q('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush();
  };
  const t = (key) => i18n[key][lang];
  return { q, t, i18n, radio, calls, sentBodies, choose, type, submit };
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-17T09:00:00Z') });
  Element.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  document.querySelector('[data-track-stage="results"] [data-track-reset]')?.click();
  jest.clearAllTimers();
  jest.useRealTimers();
  window.sessionStorage.clear();
});

describe.each(['en', 'ar'])('tracking contact card (%s)', (lang) => {
  test('every tracking <form> has a live status region, including the contact form', async () => {
    const page = await loadTrackingPage({ lang });
    expect(page.q().hidden).toBe(false);
    const form = page.q('form');
    expect(form.tagName).toBe('FORM');
    expect(form.querySelector('[data-track-contact-status]').closest(LIVE)).not.toBeNull();
    const silent = [...document.querySelectorAll('form')].filter((f) => !f.querySelector(LIVE));
    expect(silent).toEqual([]);
  });

  test('sends a support message with the trimmed subject and shows a short case reference', async () => {
    const page = await loadTrackingPage({ lang });
    expect(page.radio('support').checked).toBe(true);
    expect(page.q('subject-field').hidden).toBe(false);
    expect(page.q('submit').textContent).toBe(page.t('track_contact_submit_support'));
    page.type('subject', '  Late parcel  ');
    page.type('message', '  Where is my parcel?  ');
    await page.submit();

    expect(page.sentBodies()).toEqual([
      { session_token: 'session-token', target: 'support', message: 'Where is my parcel?', subject: 'Late parcel' },
    ]);
    const status = page.q('status');
    expect(status.textContent).toContain(page.t('track_contact_status_sent_support'));
    expect(status.textContent).toContain('3D4E5F');
    expect(status.classList.contains('is-success')).toBe(true);
    expect(status.closest('form')).toBe(page.q('form'));
    expect(page.q().textContent).not.toMatch(UUID);
    expect(page.q('message').value).toBe('');
    expect(page.q('support-hint').textContent).toBe(page.t('track_contact_support_open_hint'));
  });

  test('sends a masked courier message with no subject while out for delivery', async () => {
    const page = await loadTrackingPage({ lang });
    expect(page.radio('courier').disabled).toBe(false);
    expect(page.q('courier-hint').textContent).toBe(page.t('track_contact_courier_hint'));
    page.type('subject', 'ignored');
    page.choose('courier');
    expect(page.q('subject-field').hidden).toBe(true);
    expect(page.q('submit').textContent).toBe(page.t('track_contact_submit_courier'));
    page.type('message', 'Please leave it with the guard.');
    await page.submit();

    expect(page.sentBodies()).toEqual([
      { session_token: 'session-token', target: 'courier', message: 'Please leave it with the guard.' },
    ]);
    expect(page.q('status').textContent).toBe(page.t('track_contact_status_sent_courier'));
    const text = page.q().textContent;
    expect(text).not.toMatch(UUID);
    expect(text).not.toMatch(/\+?\d[\d\s-]{7,}\d/);
    expect(text).not.toMatch(RAW_CODES);
  });

  test('explains that the courier option opens when the shipment is out for delivery', async () => {
    const page = await loadTrackingPage({
      lang,
      session: sessionBody({ can_contact_support: true, can_message_courier: false, support_case_open: true }, 'in_transit'),
    });
    expect(page.radio('courier').disabled).toBe(true);
    expect(page.radio('support').checked).toBe(true);
    expect(page.q('courier-hint').textContent).toBe(page.t('track_contact_courier_off_hint'));
    expect(page.q('support-hint').textContent).toBe(page.t('track_contact_support_open_hint'));
  });

  test('a 409 no_active_courier closes the courier option and keeps the message for support', async () => {
    const page = await loadTrackingPage({ lang, contact: { status: 409, body: { ok: false, error: { code: 'no_active_courier' } } } });
    page.choose('courier');
    page.type('message', 'Are you close?');
    await page.submit();

    expect(page.calls()).toHaveLength(1);
    const notice = page.q('notice');
    expect(notice.hidden).toBe(false);
    expect(notice.closest(LIVE)).not.toBeNull();
    expect(page.q('notice-title').textContent).toBe(page.t('track_contact_no_courier_title'));
    expect(page.q('notice-text').textContent).toBe(page.t('track_contact_no_courier_text'));
    expect(page.radio('courier').disabled).toBe(true);
    expect(page.radio('support').checked).toBe(true);
    expect(page.q('subject-field').hidden).toBe(false);
    expect(page.q('message').value).toBe('Are you close?');
    expect(page.q().textContent).not.toMatch(RAW_CODES);
  });

  test.each([
    [429, 'rate_limited', 'track_contact_status_rate_limited'],
    [400, 'invalid_request', 'track_contact_status_invalid'],
    [503, 'disabled', 'track_contact_status_disabled'],
    [500, 'rpc_failed', 'track_status_error'],
  ])('a %s %s shows catalog copy and keeps the message', async (status, code, key) => {
    const page = await loadTrackingPage({ lang, contact: { status, body: { ok: false, error: { code } } } });
    page.type('message', 'Hello');
    await page.submit();
    expect(page.q('status').textContent).toBe(page.t(key));
    expect(page.q('status').classList.contains('is-error')).toBe(true);
    expect(page.q('message').value).toBe('Hello');
    expect(page.q().textContent).not.toMatch(RAW_CODES);
  });

  test('a network failure shows the generic error', async () => {
    const page = await loadTrackingPage({ lang, contact: () => Promise.reject(new TypeError('offline')) });
    page.type('message', 'Hello');
    await page.submit();
    expect(page.q('status').textContent).toBe(page.t('track_status_error'));
  });

  test('validates an empty or too long message and a too long subject before sending', async () => {
    const page = await loadTrackingPage({ lang });
    page.type('message', '   ');
    await page.submit();
    expect(page.q('status').textContent).toBe(page.t('track_contact_message_required'));
    page.type('message', 'x'.repeat(1001));
    await page.submit();
    expect(page.q('status').textContent).toBe(page.t('track_contact_message_too_long'));
    page.type('message', 'ok');
    page.type('subject', 's'.repeat(201));
    await page.submit();
    expect(page.q('status').textContent).toBe(page.t('track_contact_subject_too_long'));
    expect(page.calls()).toHaveLength(0);
  });

  test('an expired session returns to the lookup step', async () => {
    const page = await loadTrackingPage({ lang, contact: { status: 401, body: { ok: false, error: { code: 'invalid_session' } } } });
    page.type('message', 'Hello');
    await page.submit();
    expect(document.querySelector('[data-track-stage="lookup"]').hidden).toBe(false);
    expect(document.querySelector('[data-track-lookup-status]').textContent).toBe(page.t('track_status_invalid_session'));
    expect(page.q().hidden).toBe(true);
  });

  test('stays hidden when the server offers no contact', async () => {
    const page = await loadTrackingPage({
      lang,
      session: sessionBody({ can_contact_support: false, can_message_courier: false, support_case_open: false }),
    });
    expect(page.q().hidden).toBe(true);
  });
});

test('every contact key has English and Arabic with the same placeholders', async () => {
  const { i18n } = await loadTrackingPage();
  const keys = Object.keys(i18n).filter((key) => key.startsWith('track_contact_'));
  expect(keys.length).toBeGreaterThan(20);
  const placeholders = (text) => (text.match(/\{\w+\}/g) || []).sort();
  for (const key of keys) {
    expect(i18n[key].en).toBeTruthy();
    expect(i18n[key].ar).toMatch(/[؀-ۿ]/);
    expect(placeholders(i18n[key].ar)).toEqual(placeholders(i18n[key].en));
  }
  const html = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8');
  for (const [, key] of html.matchAll(/data-i18n(?:-placeholder)?="(track_contact_[a-z_]+)"/g)) expect(i18n[key]).toBeDefined();
});

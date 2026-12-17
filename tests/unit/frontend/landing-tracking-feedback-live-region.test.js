/**
 * @jest-environment jsdom
 */

// WCAG 2.2 SC 4.1.3: the delivery-feedback <form> holds the card's one status region, so its
// validation, sending and result messages are announced from inside the form in EN and AR.
const fs = require('fs');
const path = require('path');
const { setImmediate: realSetImmediate } = require('timers');

const landingDir = path.resolve(__dirname, '..', '..', '..', 'docs', 'marketing', 'landing-v2');
const trackMain = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
const LIVE = '[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"], [role="log"]';

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
};

const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, text: async () => JSON.stringify(body) });

async function loadTrackingPage(lang) {
  jest.resetModules();
  const fetchMock = jest.fn((url) => {
    const target = String(url);
    if (target.endsWith('/tracking/session')) {
      return json({
        ok: true,
        tracking: {
          feedback: { can_submit: true, submitted: null },
          shipment: { tracking_number: 'MX-1', status: 'delivered', service_type: 'standard' },
          actions: {},
          live_delivery: null,
        },
      });
    }
    if (target.endsWith('/tracking/feedback')) return json({ ok: true, rating: 4, created_at: '2026-12-16T14:30:00Z' });
    return json({ ok: false, error: { code: 'not_found' } }, 404);
  });
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = `<button type="button" data-lang-toggle>AR</button>${trackMain}`;
  window.MASARX_RUNTIME = { trackingEndpoint: '/tracking', turnstileSiteKey: '', navigate: jest.fn(), replace: jest.fn() };
  window.MASARX_LANDING = undefined;
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  window.sessionStorage.setItem('masarx_tracking_session_v1', 'session-token');
  window.history.replaceState({}, '', `http://localhost/${lang === 'ar' ? 'ar/' : ''}track/`);
  require(path.join(landingDir, 'content.js'));
  require(path.join(landingDir, 'app.js'));
  await flush();
  return window.MASARX_LANDING.i18n;
}

const q = (name) => document.querySelector(`[data-track-feedback${name ? `-${name}` : ''}]`);
const feedbackForm = () => q('form').closest('form');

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

test('every tracking form, including delivery feedback, contains a live status region', () => {
  document.body.innerHTML = trackMain;
  const silent = [...document.querySelectorAll('form')].filter((form) => !form.querySelector(LIVE));
  expect(silent.map((form) => [...form.attributes].find((a) => a.name.startsWith('data-'))?.name)).toEqual([]);
  expect(feedbackForm()).not.toBeNull();
  expect(feedbackForm().hasAttribute('hidden')).toBe(false);
  expect(feedbackForm().contains(q('live'))).toBe(true);
});

describe.each(['en', 'ar'])('delivery feedback status region (%s)', (lang) => {
  test('announces a missing rating from inside the form', async () => {
    const i18n = await loadTrackingPage(lang);
    expect(q('form').hidden).toBe(false);
    q('submit').click();
    await flush();
    expect(q('status').textContent).toBe(i18n.track_feedback_rating_required[lang]);
    expect(feedbackForm().contains(q('status'))).toBe(true);
    expect(q('status').closest('[role="status"]')).toBe(q('live'));
  });

  test('keeps the sent confirmation in a shown region after the fields hide', async () => {
    const i18n = await loadTrackingPage(lang);
    q('stars').querySelectorAll('input[name="rating"]')[3].click();
    q('submit').click();
    await flush();
    expect(q('form').hidden).toBe(true);
    expect(q('done').hidden).toBe(false);
    expect(q('status').textContent).toBe(i18n.track_feedback_status_sent[lang]);
    expect(q('live').closest('[hidden]')).toBeNull();
    expect(feedbackForm().contains(q('live'))).toBe(true);
  });
});

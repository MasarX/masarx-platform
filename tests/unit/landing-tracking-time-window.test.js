/** @jest-environment jsdom */

const fs = require('fs');
const path = require('path');
const { waitFor } = require('@testing-library/dom');

const landingDir = path.resolve(__dirname, '../../docs/marketing/landing-v2');
const trackMain = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
const start = '2026-12-01T14:00:00Z';
const end = '2026-12-01T15:00:00Z';
const fallback = '2026-12-02T12:00:00Z';

beforeEach(() => {
  // jsdom has no scrollIntoView; the reset in afterEach scrolls to the lookup stage.
  Element.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  document.querySelector('[data-track-stage="results"] [data-track-reset]')?.click();
  window.sessionStorage.clear();
  delete window.MASARX_RUNTIME;
  delete window.MASARX_LANDING;
  jest.restoreAllMocks();
});

const cases = [
  { name: 'a complete window', startAt: start, endAt: end, fallbackAt: null },
  { name: 'a start only', startAt: start, endAt: null, fallbackAt: null },
  { name: 'an end only', startAt: null, endAt: end, fallbackAt: null },
  { name: 'a promised date only', startAt: null, endAt: null, fallbackAt: fallback },
  { name: 'no promise', startAt: null, endAt: null, fallbackAt: null },
];

describe.each(['en', 'ar'])('tracking shipment promise (%s)', (locale) => {
  test.each(cases)('renders $name in the document language', async ({ startAt, endAt, fallbackAt }) => {
    jest.resetModules();
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    document.body.innerHTML = trackMain;
    window.history.replaceState({}, '', locale === 'ar' ? '/ar/track/' : '/track/');
    window.sessionStorage.setItem('masarx_tracking_session_v1', 'session-token');
    window.MASARX_RUNTIME = { trackingEndpoint: '/tracking', turnstileSiteKey: '' };
    const payload = {
      ok: true,
      tracking: {
        shipment: {
          tracking_number: 'TEST-1',
          promised_window_start_at: startAt,
          promised_window_end_at: endAt,
          promised_delivery_date: fallbackAt,
        },
      },
    };
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
    const originalFetch = window.fetch;
    window.fetch = fetchMock;
    try {
      require(path.join(landingDir, 'content.js'));
      require(path.join(landingDir, 'app.js'));
      const date = { year: 'numeric', month: 'short', day: 'numeric' };
      const formatter = new Intl.DateTimeFormat(locale, {
        ...date, hour: 'numeric', minute: '2-digit', hour12: true, calendar: 'gregory',
      });
      let expected = window.MASARX_LANDING.i18n.track_not_available[locale];
      if (startAt && endAt) {
        expected = formatter.formatRange(new Date(startAt), new Date(endAt));
      } else if (startAt || endAt) {
        expected = formatter.format(new Date(startAt || endAt));
      } else if (fallbackAt) {
        expected = new Intl.DateTimeFormat(locale, date).format(new Date(fallbackAt));
      }
      await waitFor(() => {
        expect(document.querySelector('[data-track-shipment-promise]')?.textContent).toBe(expected);
      });
      expect(document.querySelector('[data-track-shipment-promise] bdi')?.textContent).toBe(expected);
    } finally {
      window.fetch = originalFetch;
    }
  });
});

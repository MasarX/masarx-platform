/** @jest-environment jsdom */

const fs = require('fs');
const path = require('path');
const { waitFor } = require('@testing-library/dom');

const landingDir = path.resolve(__dirname, '../../docs/marketing/landing-v2');
const trackMain = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  document.querySelector('[data-track-stage="results"] [data-track-reset]')?.click();
  window.sessionStorage.clear();
  delete window.MASARX_RUNTIME;
  delete window.MASARX_LANDING;
  jest.restoreAllMocks();
});

async function loadTracking(locale, payload) {
  jest.resetModules();
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = trackMain;
  window.history.replaceState({}, '', locale === 'ar' ? '/ar/track/' : '/track/');
  window.sessionStorage.setItem('masarx_tracking_session_v1', 'session-token');
  window.MASARX_RUNTIME = { trackingEndpoint: '/tracking', turnstileSiteKey: '' };
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  });
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  require(path.join(landingDir, 'content.js'));
  require(path.join(landingDir, 'app.js'));
}

describe.each(['en', 'ar'])('public tracking RTL bdi isolation and timeline fallback (%s)', (locale) => {
  test('isolates references, tracking number, created date, and timeline timestamps in <bdi>', async () => {
    await loadTracking(locale, {
      ok: true,
      tracking: {
        shipment: {
          tracking_number: 'TRK-2026-0099',
          client_reference_number: 'ORD-55412',
          carrier_reference_number: 'CAR-88210',
          status: 'in_transit',
          created_at: '2026-12-01T10:15:00Z',
        },
        timeline: [
          {
            status: 'in_transit',
            timestamp: '2026-12-01T12:30:00Z',
          },
        ],
      },
    });

    await waitFor(() => {
      expect(document.querySelector('[data-track-shipment-reference] bdi')?.textContent).toBe('ORD-55412');
    });

    expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
    expect(document.querySelector('[data-track-shipment-tracking] bdi')?.textContent).toBe('TRK-2026-0099');
    expect(document.querySelector('[data-track-shipment-client-ref] bdi')?.textContent).toBe('ORD-55412');
    expect(document.querySelector('[data-track-shipment-carrier-ref] bdi')?.textContent).toBe('CAR-88210');
    expect(document.querySelector('[data-track-shipment-created] bdi')?.textContent?.trim().length).toBeGreaterThan(0);
    expect(document.querySelector('[data-track-timeline] .track-timeline-item span bdi')?.textContent?.trim().length).toBeGreaterThan(0);
  });

  test('renders localized empty timeline fallback when timeline has no events', async () => {
    await loadTracking(locale, {
      ok: true,
      tracking: {
        shipment: {
          tracking_number: 'TRK-2026-0100',
          status: 'picked_up',
        },
        timeline: [],
      },
    });

    const expected = window.MASARX_LANDING.i18n.track_timeline_empty[locale];
    await waitFor(() => {
      expect(document.querySelector('[data-track-timeline] .track-timeline-empty')?.textContent).toBe(expected);
    });
  });
});

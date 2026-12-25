/**
 * @jest-environment jsdom
 */

const fs = require('fs');
const path = require('path');
const { within } = require('@testing-library/react');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');
const trackHtml = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8');
const trackMain = trackHtml.match(/<main[\s\S]*<\/main>/)[0];
const mapOverlay = trackHtml.match(/<div class="track-map-overlay" data-track-map-overlay[\s\S]*?\r?\n    <\/div>/)[0];

function loadTrackingPage(lang, runtime = {}) {
  jest.resetModules();
  const fetchMock = jest.fn(() => Promise.resolve({ ok: false, status: 404, text: async () => '{"ok":false}' }));
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.innerHTML = `<button type="button" data-lang-toggle>AR</button>${trackMain}${mapOverlay}`;
  window.MASARX_RUNTIME = { trackingEndpoint: '/tracking', turnstileSiteKey: '', navigate: jest.fn(), replace: jest.fn(), ...runtime };
  window.MASARX_LANDING = undefined;
  window.fetch = fetchMock;
  global.fetch = fetchMock;
  delete window.L;
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `http://localhost/${lang === 'ar' ? 'ar/' : ''}track/`);
  require(path.join(landingDir, 'content.js'));
  const i18n = window.MASARX_LANDING.i18n;
  require(path.join(landingDir, 'app.js'));
  const overlay = document.querySelector('[data-track-map-overlay]');
  return { t: (key) => i18n[key][lang], overlay, dialog: within(overlay) };
}

test('the map library loads once, only when a map opens, and a failed load can be tried again', async () => {
  const { overlay, dialog, t } = loadTrackingPage('en', { leafletScriptUrl: '/leaflet.js', leafletStyleUrl: '/leaflet.css' });
  const files = () => [...document.head.querySelectorAll('script[src="/leaflet.js"], link[href="/leaflet.css"]')];
  const picker = document.querySelector('[data-track-map-picker-expanded]');
  const finishDownloads = async (event) => {
    files().forEach((el) => el[event]());
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  const center = () => dialog.getByRole('button', { name: t('track_location_map_center') }).click();
  expect(files()).toHaveLength(0);

  document.querySelector('[data-track-map-expand]').click();
  expect(files()).toHaveLength(2);
  expect(picker.getAttribute('aria-busy')).toBe('true');
  // A press before the map draws must not guess a place.
  center();
  picker.click();
  expect(picker.classList.contains('has-pin')).toBe(false);

  await finishDownloads('onerror');
  expect(files()).toHaveLength(0);
  expect(picker.hasAttribute('aria-busy')).toBe(false);
  center();
  expect(picker.classList.contains('has-pin')).toBe(true);

  overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  document.querySelector('[data-track-map-expand]').click();
  expect(files()).toHaveLength(2);
  await finishDownloads('onerror');
});

beforeEach(() => {
  jest.useFakeTimers();
  Element.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe.each(['en', 'ar'])('map dialog confirm is a command, not a toggle (%s)', (lang) => {
  test('stable name, no pressed state, one polite announcement, separate clear action', () => {
    const { t, overlay, dialog } = loadTrackingPage(lang);
    const confirmName = t('track_location_map_confirm');
    const status = document.querySelector('[data-track-map-status]');
    const confirmButtons = () => [...document.querySelectorAll('[data-track-map-confirm]')];

    document.querySelector('[data-track-map-expand]').click();
    expect(overlay.hidden).toBe(false);
    expect(dialog.queryByRole('button', { name: confirmName })).toBeNull();

    dialog.getByRole('button', { name: t('track_location_map_center') }).click();
    const confirm = dialog.getByRole('button', { name: confirmName });
    expect(confirm.hasAttribute('aria-pressed')).toBe(false);

    confirm.click();
    expect(overlay.hidden).toBe(true);
    confirmButtons().forEach((btn) => {
      expect(btn.tagName).toBe('BUTTON');
      expect(btn.hasAttribute('role')).toBe(false);
      expect(btn.hasAttribute('aria-pressed')).toBe(false);
      expect(btn.getAttribute('aria-label')).toBeNull();
      expect(btn.textContent).toBe(confirmName);
    });
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe(t('track_location_map_confirmed'));

    document.querySelector('[data-track-map-expand]').click();
    expect(dialog.getByRole('button', { name: confirmName }).hasAttribute('aria-pressed')).toBe(false);
    const clear = dialog.getByRole('button', { name: t('track_location_map_clear') });
    expect(clear.hasAttribute('data-track-map-confirm')).toBe(false);
    clear.click();
    expect(dialog.queryByRole('button', { name: confirmName })).toBeNull();
    confirmButtons().forEach((btn) => expect(btn.textContent).toBe(confirmName));
    expect(status.textContent).toBe('');
  });
});

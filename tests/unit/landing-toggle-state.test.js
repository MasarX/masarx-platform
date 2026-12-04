/**
 * @jest-environment jsdom
 */

const fs = require('fs');
const path = require('path');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');

function loadLanding(url, htmlLang = 'en') {
  jest.resetModules();
  document.documentElement.lang = htmlLang;
  document.documentElement.removeAttribute('data-theme');
  document.body.innerHTML = '<button type="button" data-theme-toggle>Dark</button>'
    + '<button type="button" data-lang-toggle>AR</button>';
  window.MASARX_RUNTIME = {};
  window.MASARX_LANDING = undefined;
  window.localStorage.clear();
  window.history.replaceState({}, '', url);
  require(path.join(landingDir, 'content.js'));
  require(path.join(landingDir, 'app.js'));
  return {
    theme: document.querySelector('[data-theme-toggle]'),
    lang: document.querySelector('[data-lang-toggle]'),
  };
}

describe('landing theme and language toggles (#426)', () => {
  test('theme toggle is an action button named for the theme it switches to', () => {
    const { theme } = loadLanding('http://localhost/?theme=dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(theme.textContent).toBe('Light');
    expect(theme.getAttribute('aria-label')).toBe('Switch to light theme');
    expect(theme.hasAttribute('aria-pressed')).toBe(false);

    theme.click();
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(theme.textContent).toBe('Dark');
    expect(theme.getAttribute('aria-label')).toBe('Switch to dark theme');
    expect(theme.hasAttribute('aria-pressed')).toBe(false);
  });

  test('language toggle on the English page names the switch to Arabic', () => {
    const { lang } = loadLanding('http://localhost/');
    expect(lang.textContent).toBe('AR');
    expect(lang.getAttribute('aria-label')).toBe('AR, switch to Arabic');
    expect(lang.hasAttribute('aria-pressed')).toBe(false);
  });

  test('Arabic page names both toggles in Arabic without a pressed state', () => {
    const { theme, lang } = loadLanding('http://localhost/ar/?theme=dark', 'ar');
    expect(lang.textContent).toBe('EN');
    expect(lang.getAttribute('aria-label')).toBe('EN، التبديل إلى الإنجليزية');
    expect(lang.hasAttribute('aria-pressed')).toBe(false);
    expect(theme.textContent).toBe('فاتح');
    expect(theme.getAttribute('aria-label')).toBe('التبديل إلى الوضع الفاتح');
    expect(theme.hasAttribute('aria-pressed')).toBe(false);
  });

  test.each(['index.html', 'track.html'])('%s ships both toggles without aria-pressed', (file) => {
    const html = fs.readFileSync(path.join(landingDir, file), 'utf8');
    const toggles = html.match(/<button[^>]*data-(?:theme|lang)-toggle[^>]*>/g);
    expect(toggles).toHaveLength(2);
    toggles.forEach((tag) => expect(tag).not.toMatch(/aria-pressed/));
  });
});

'use strict';

// Browser half of the DEV sweep (#456). It only navigates and reads; the one form it submits is sign-in.
// Passwords stay in this Node process: the page types a random decoy and the password grant is replayed here.
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { coreScreens } = require('./preview-sweep-fixture.cjs');
const { AXE_TAGS, LOCALES, THEMES, VIEWPORTS, axeFindings, captureId, scanText } = require('./dev-sweep-capture.cjs');

const signedInScreens = app => coreScreens[app].map(({ screen, path, role }) => ({ screen, path, role }));
const SCREENS = {
  landing: [{ screen: 'home', path: '/' }, { screen: 'tracking', path: '/track/' }],
  'console-v2': [
    { screen: 'sign-in', path: '/' },
    { screen: 'shipments', path: '/operate/shipments', role: 'dispatcher' },
    ...signedInScreens('console-v2'),
  ],
  portal: [
    { screen: 'sign-in', path: '/' },
    { screen: 'dashboard', path: '/', role: 'sender_user' },
    { screen: 'shipments', path: '/resources/shipments', role: 'sender_user' },
    { screen: 'shipments-empty', path: '/resources/shipments', role: 'sender_user_empty' },
    ...signedInScreens('portal'),
  ],
};
const SIGN_IN = {
  'console-v2': { form: '[data-testid="login-form"]', email: 'input[autocomplete="email"]', signedIn: 'header' },
  portal: {
    form: '[data-testid="portal-auth-required-sign-in"][data-hydrated="true"] form',
    email: 'input[name="email"]',
    signedIn: '[data-testid="portal-app-shell-account-open"]',
  },
};

function screenPath(app, locale, path) {
  return app === 'landing' && locale === 'ar' ? '/ar' + path : path;
}

async function signIn(browser, origin, app, account) {
  const decoy = randomBytes(24).toString('base64url');
  const { form, email, signedIn } = SIGN_IN[app];
  const context = await browser.newContext({ baseURL: origin, locale: 'en', serviceWorkers: 'block' });
  try {
    await context.addInitScript(() => {
      try {
        localStorage.setItem('console-v2.locale', 'en');
      } catch {}
    });
    const page = await context.newPage();
    let granted = false;
    await page.route(url => url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password',
      async route => {
        const request = route.request();
        if (request.method() !== 'POST') return route.continue();
        let body;
        try {
          body = request.postDataJSON();
        } catch {}
        if (granted || body?.email !== account.email || body?.password !== decoy) return route.abort();
        granted = true;
        const response = await route.fetch({
          postData: JSON.stringify({ ...body, password: account.password }), maxRedirects: 0, timeout: 20_000,
        });
        return route.fulfill({ response });
      });
    await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const formLocator = page.locator(form);
    if (app === 'console-v2') {
      const required = page.getByRole('region', { name: 'Sign in required' });
      await formLocator.or(required).first().waitFor({ timeout: 30_000 });
      if (await required.isVisible()) await required.getByRole('button', { name: /^Sign in$/ }).click();
    }
    await formLocator.waitFor({ timeout: 30_000 });
    const method = formLocator.locator('input[type="radio"][name="method"][value="password"]');
    if (await method.count()) await method.check();
    await formLocator.locator('input[type="password"]').waitFor({ timeout: 10_000 });
    // Set values natively so no Playwright action log carries them.
    const filled = await formLocator.evaluate((element, values) => {
      const inputs = [element.querySelector(values.selector), element.querySelector('input[type="password"]')];
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (inputs.some(input => !input) || !setValue) return false;
      [values.email, values.password].forEach((value, index) => {
        setValue.call(inputs[index], value);
        inputs[index].dispatchEvent(new Event('input', { bubbles: true }));
      });
      return true;
    }, { selector: email, email: account.email, password: decoy });
    if (!filled) throw new Error('form');
    await formLocator.locator('button[type="submit"]').click();
    await page.locator(signedIn).first().waitFor({ timeout: 30_000 });
    if (!granted) throw new Error('grant');
    return await context.storageState();
  } finally {
    await context.close().catch(() => {});
  }
}

function detectState() {
  const main = document.querySelector('main') || document.body;
  const has = selector => main.querySelector(selector) !== null;
  if (has('.state--denied, [data-testid$="-resource-blocked"]')) return 'denied';
  // A Portal list keeps its frame and names its state on the list itself.
  if (has('.state--error, [data-testid$="-resource-error"], [data-testid="portal-resource-table"][data-state="error"]') ||
      document.querySelector('[data-testid="app-guard-metadata-error"]')) return 'error';
  if (has('.state--empty, [data-state="empty"]')) return 'empty';
  if (has('.state--loading, [data-testid="route-loading-page"], [data-testid="portal-resource-table"][data-state="loading"]')) return 'loading';
  return 'ready';
}

async function captureScreen(browser, { origin, app, entry, locale, theme, viewport, session, output }) {
  const AxeBuilder = require('@axe-core/playwright').default;
  const id = captureId({ app, screen: entry.screen, locale, theme, viewport });
  const path = screenPath(app, locale, entry.path);
  const capture = {
    id, app, screen: entry.screen, locale, theme, viewport, path, signedIn: Boolean(entry.role),
    state: entry.role ? 'ready' : 'signed-out', screenshot: null, findings: [],
  };
  if (entry.role && !session) return { capture: { ...capture, error: 'sign-in' } };
  let stage = 'context';
  const context = await browser.newContext({
    baseURL: origin, viewport: VIEWPORTS[viewport], colorScheme: theme, locale, reducedMotion: 'reduce',
    hasTouch: viewport === 'phone', deviceScaleFactor: 1, serviceWorkers: 'block',
    ...(session && { storageState: session }),
  });
  try {
    await context.addInitScript(values => {
      try {
        localStorage.setItem('console-v2.locale', values.locale);
        localStorage.setItem('masarx-ui-theme', values.theme);
      } catch {}
    }, { locale, theme });
    const page = await context.newPage();
    stage = 'navigation';
    const response = await page.goto(app === 'landing' ? `${path}?theme=${theme}&motion=off` : path,
      { waitUntil: 'load', timeout: 30_000 });
    if (!response || response.status() >= 400) throw new Error(stage);
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    stage = 'locale';
    const root = page.locator('html');
    if (await root.getAttribute('lang') !== locale) {
      return { gap: { app, screen: entry.screen, locale, reason: 'locale-not-served' } };
    }
    if (entry.role) {
      stage = 'session';
      if (await page.locator(SIGN_IN[app].form).count()) throw new Error(stage);
      capture.state = await page.evaluate(detectState);
    }
    if (await root.getAttribute('dir') !== (locale === 'ar' ? 'rtl' : 'ltr')) {
      capture.findings.push({ check: 'direction', count: 1, samples: [] });
    }
    stage = 'axe';
    capture.findings.push(...axeFindings((await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()).violations));
    if (viewport === 'phone') {
      stage = 'overflow';
      const [scrollWidth, innerWidth] = await page.evaluate(() =>
        [document.documentElement.scrollWidth, window.innerWidth]);
      if (scrollWidth > innerWidth + 1) {
        capture.findings.push({ check: 'overflow', count: 1, samples: [`${scrollWidth}px > ${innerWidth}px`] });
      }
    }
    stage = 'text';
    capture.findings.push(...scanText(await page.locator('body').innerText()));
    stage = 'screenshot';
    await page.screenshot({
      path: join(output, 'screens', id + '.png'), animations: 'disabled',
      mask: [page.locator('[data-evidence-mask]')], maskColor: '#777777',
    });
    capture.screenshot = `screens/${id}.png`;
  } catch {
    capture.error = stage;
  } finally {
    await context.close().catch(() => {});
  }
  return { capture };
}

async function sweep({ origins, accounts, output, env }) {
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ env });
  const captures = [];
  const gaps = [];
  try {
    const sessions = {};
    for (const [app, entries] of Object.entries(SCREENS)) {
      for (const role of new Set(entries.map(entry => entry.role).filter(Boolean))) {
        sessions[role] = await signIn(browser, origins[app], app, accounts[role]).catch(() => null);
      }
    }
    for (const [app, entries] of Object.entries(SCREENS)) {
      for (const locale of LOCALES) {
        // A screen that does not serve this locale is recorded once, not once per theme and viewport.
        const unserved = ({ screen }) => gaps.some(gap => gap.app === app && gap.locale === locale && gap.screen === screen);
        for (const theme of THEMES) {
          for (const viewport of Object.keys(VIEWPORTS)) {
            for (const entry of entries) {
              if (unserved(entry)) continue;
              const result = await captureScreen(browser, {
                origin: origins[app], app, entry, locale, theme, viewport, output,
                session: entry.role ? sessions[entry.role] : undefined,
              });
              if (result.gap) gaps.push(result.gap);
              else captures.push(result.capture);
            }
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { captures, gaps };
}

module.exports = { SCREENS, detectState, screenPath, sweep };

/**
 * @jest-environment jsdom
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LANDING_DIR = path.join(REPO_ROOT, 'docs', 'marketing', 'landing-v2');
const INDEX_HTML = fs.readFileSync(path.join(LANDING_DIR, 'index.html'), 'utf8');
const APP_CSS = fs.readFileSync(path.join(LANDING_DIR, 'app.css'), 'utf8');

function mountLandingBody(extraBodyHtml = '') {
  const parser = new window.DOMParser();
  const parsed = parser.parseFromString(INDEX_HTML, 'text/html');
  parsed.querySelectorAll('script').forEach((node) => node.remove());
  document.body.replaceChildren(
    ...Array.from(parsed.body.childNodes, (node) => document.importNode(node, true)),
  );
  if (extraBodyHtml) {
    const extra = parser.parseFromString(extraBodyHtml, 'text/html');
    extra.querySelectorAll('script').forEach((node) => node.remove());
    document.body.append(
      ...Array.from(extra.body.childNodes, (node) => document.importNode(node, true)),
    );
  }
}

describe('landing reveal sections on keyboard focus (#1888)', () => {
  let originalIntersectionObserver;
  let originalMatchMedia;
  let trackedListeners;
  let addEventListenerSpy;

  beforeEach(() => {
    originalIntersectionObserver = window.IntersectionObserver;
    originalMatchMedia = window.matchMedia;
    trackedListeners = [];
    const realAddEventListener = document.addEventListener.bind(document);
    addEventListenerSpy = jest.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      trackedListeners.push([type, listener, options]);
      return realAddEventListener(type, listener, options);
    });
  });

  afterEach(() => {
    addEventListenerSpy.mockRestore();
    for (const [type, listener, options] of trackedListeners) {
      document.removeEventListener(type, listener, options);
    }
    window.IntersectionObserver = originalIntersectionObserver;
    window.matchMedia = originalMatchMedia;
    document.body.innerHTML = '';
    document.documentElement.className = '';
    delete document.documentElement.dataset.motion;
  });

  function loadLanding({ url = 'http://localhost/', extraBodyHtml = '' } = {}) {
    jest.resetModules();

    const observers = [];
    window.IntersectionObserver = class FakeIntersectionObserver {
      constructor(callback, options) {
        this.callback = callback;
        this.options = options;
        this.observed = new Set();
        this.unobserved = new Set();
        observers.push(this);
      }
      observe(el) {
        this.observed.add(el);
      }
      unobserve(el) {
        this.unobserved.add(el);
      }
      disconnect() {}
    };
    window.matchMedia = () => ({
      matches: false,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    });

    document.documentElement.lang = url.includes('/ar/') ? 'ar' : 'en';
    document.documentElement.dir = url.includes('/ar/') ? 'rtl' : 'ltr';
    document.documentElement.dataset.variant = 'ai';
    document.documentElement.dataset.theme = 'light';
    delete document.documentElement.dataset.motion;
    mountLandingBody(extraBodyHtml);

    window.MASARX_RUNTIME = {};
    window.MASARX_LANDING = undefined;
    window.fetch = jest.fn();
    global.fetch = window.fetch;
    window.localStorage.clear();
    window.history.replaceState({}, '', url);

    require(path.join(LANDING_DIR, 'content.js'));
    require(path.join(LANDING_DIR, 'app.js'));

    return { observers };
  }

  test.each([
    { locale: 'en', url: 'http://localhost/' },
    { locale: 'ar', url: 'http://localhost/ar/' },
  ])('focusing the first capability disclosure in $locale reveals #capabilities and its cards at once and keeps them shown after blur', ({ locale, url }) => {
    const { observers } = loadLanding({ url });

    expect(document.documentElement.lang).toBe(locale);
    expect(document.documentElement.classList.contains('js')).toBe(true);
    expect(document.documentElement.dataset.motion).toBe('on');

    const capSection = document.getElementById('capabilities');
    const capCards = [...capSection.querySelectorAll('.cap-card')];
    const firstSummary = capSection.querySelector('.cap-card summary');

    // IntersectionObserver never fired, so the section and cards begin unrevealed.
    expect(capSection.classList.contains('is-inview')).toBe(false);
    expect(capSection.classList.contains('is-focus-revealed')).toBe(false);
    expect(capCards.every((card) => !card.classList.contains('is-card-visible'))).toBe(true);

    const isRevealObserver = (obs) => obs.options?.threshold === 0.14 || obs.options?.threshold === 0.12;
    const observersWatchingCap = observers.filter((obs) => isRevealObserver(obs) && obs.observed.has(capSection));
    expect(observersWatchingCap.length).toBe(2);

    firstSummary.dispatchEvent(new window.Event('focusin', { bubbles: true }));

    expect(capSection.classList.contains('is-inview')).toBe(true);
    expect(capSection.classList.contains('is-focus-revealed')).toBe(true);
    expect(capCards.every((card) => card.classList.contains('is-card-visible'))).toBe(true);
    expect(capCards.every((card) => card.classList.contains('is-focus-revealed'))).toBe(true);
    for (const obs of observersWatchingCap) {
      expect(obs.unobserved.has(capSection)).toBe(true);
    }

    // Leaving focus keeps the section and cards permanently revealed.
    firstSummary.dispatchEvent(new window.Event('focusout', { bubbles: true }));
    expect(capSection.classList.contains('is-inview')).toBe(true);
    expect(capSection.classList.contains('is-focus-revealed')).toBe(true);
    expect(capCards.every((card) => card.classList.contains('is-card-visible'))).toBe(true);
    expect(capCards.every((card) => card.classList.contains('is-focus-revealed'))).toBe(true);
  });

  test('focusing controls in FAQ, Contact, Drivers, How, Who, and nested .reveal containers reveals all enclosing containers and unobserves them', () => {
    const nestedHtml = '<section class="section reveal" id="outer-reveal" data-reveal>'
      + '<div class="reveal" id="inner-reveal" data-reveal>'
      + '<button type="button" id="nested-reveal-btn">Nested action</button>'
      + '</div></section>';
    const { observers } = loadLanding({ url: 'http://localhost/ar/', extraBodyHtml: nestedHtml });

    const targets = [
      { section: document.getElementById('faq'), focusTarget: document.querySelector('#faq details summary') },
      { section: document.getElementById('contact'), focusTarget: document.querySelector('#contact input[name="full_name"]') },
      { section: document.getElementById('drivers'), focusTarget: document.querySelector('#drivers input[name="full_name"]') },
      { section: document.getElementById('how'), focusTarget: document.getElementById('how') },
      { section: document.getElementById('who'), focusTarget: document.getElementById('who') },
    ];

    const isRevealObserver = (obs) => obs.options?.threshold === 0.14 || obs.options?.threshold === 0.12;

    for (const { section, focusTarget } of targets) {
      expect(section.classList.contains('is-inview')).toBe(false);
      focusTarget.dispatchEvent(new window.Event('focusin', { bubbles: true }));
      expect(section.classList.contains('is-inview')).toBe(true);
      expect(section.classList.contains('is-focus-revealed')).toBe(true);
      const revealObsForSection = observers.filter((o) => isRevealObserver(o) && o.observed.has(section));
      expect(revealObsForSection.length).toBeGreaterThanOrEqual(1);
      for (const obs of revealObsForSection) {
        expect(obs.unobserved.has(section)).toBe(true);
      }
      // Non-reveal observers (nav active-section tracker, floating CTA visibility) keep observing.
      for (const obs of observers.filter((o) => !isRevealObserver(o) && o.observed.has(section))) {
        expect(obs.unobserved.has(section)).toBe(false);
      }
    }

    const stepsContainer = document.querySelector('#how .steps-three');
    const stepObs = observers.filter((o) => isRevealObserver(o) && o.observed.has(stepsContainer));
    expect(stepObs.length).toBe(1);
    expect(stepObs[0].unobserved.has(stepsContainer)).toBe(true);

    expect([...document.querySelectorAll('#how .step-card')].every((el) => el.classList.contains('is-step-visible'))).toBe(true);
    expect([...document.querySelectorAll('#how .step-connector')].every((el) => el.classList.contains('is-connector-drawn'))).toBe(true);
    expect([...document.querySelectorAll('#who .grid-2 .card')].every((el) => el.classList.contains('is-card-visible'))).toBe(true);

    const outer = document.getElementById('outer-reveal');
    const inner = document.getElementById('inner-reveal');
    const nestedBtn = document.getElementById('nested-reveal-btn');
    expect(outer.classList.contains('is-inview')).toBe(false);
    expect(inner.classList.contains('is-inview')).toBe(false);

    nestedBtn.dispatchEvent(new window.Event('focusin', { bubbles: true }));
    expect(outer.classList.contains('is-inview')).toBe(true);
    expect(outer.classList.contains('is-focus-revealed')).toBe(true);
    expect(inner.classList.contains('is-inview')).toBe(true);
    expect(inner.classList.contains('is-focus-revealed')).toBe(true);
    for (const node of [outer, inner]) {
      const revealObsForNode = observers.filter((o) => isRevealObserver(o) && o.observed.has(node));
      expect(revealObsForNode.length).toBe(1);
      expect(revealObsForNode[0].unobserved.has(node)).toBe(true);
    }
  });

  test('app.css cancels opacity fade and staggered card rise immediately on :focus-within and .is-focus-revealed', () => {
    const inviewIdx = APP_CSS.indexOf('html.js[data-motion="on"] .reveal.is-inview');
    const focusWithinMatch = APP_CSS.match(
      /html\.js\[data-motion="on"\]\s+\.reveal:focus-within,\s*html\.js\[data-motion="on"\]\s+\.reveal\.is-focus-revealed\s*\{([^}]*)\}/
    );
    expect(inviewIdx).toBeGreaterThan(-1);
    expect(focusWithinMatch).not.toBeNull();
    expect(focusWithinMatch.index).toBeGreaterThan(inviewIdx);
    expect(focusWithinMatch[1]).toMatch(/opacity:\s*1\b/);
    expect(focusWithinMatch[1]).toMatch(/transform:\s*none\b/);
    expect(focusWithinMatch[1]).toMatch(/transition:\s*none\b/);
    expect(focusWithinMatch[1]).toMatch(/animation:\s*none\b/);

    for (const pattern of [
      /html\.js\[data-motion="on"\]\s+\.hero\.is-inview\s+\.hero-ctas\s+a:focus[\s\S]*?\{([^}]*)\}/,
      /html\.js\[data-motion="on"\]\s+\.compare\s+\.compare-card:focus-within[\s\S]*?\{([^}]*)\}/,
      /html\.js\[data-motion="on"\]\s+\.steps-three\s+\.step-card:focus-within[\s\S]*?\{([^}]*)\}/,
      /html\.js\[data-motion="on"\]\s+\.cap-grid\s+\.cap-card:focus-within[\s\S]*?\{([^}]*)\}/,
      /html\.js\[data-motion="on"\]\s+\.section\.reveal\s+\.grid-2\s+\.card:focus-within[\s\S]*?\{([^}]*)\}/,
    ]) {
      const match = APP_CSS.match(pattern);
      expect(match).not.toBeNull();
      expect(match[1]).toMatch(/opacity:\s*1\b/);
      expect(match[1]).toMatch(/transform:\s*none\b/);
      expect(match[1]).toMatch(/transition:\s*none\b/);
      expect(match[1]).toMatch(/animation:\s*none\b/);
    }

    expect(APP_CSS).toMatch(/scroll-padding-top:\s*var\(--scroll-offset\)/);
  });
});

/**
 * @jest-environment jsdom
 */

const fs = require('fs');
const path = require('path');
const { setImmediate: realSetImmediate } = require('timers');

const landingDir = path.resolve(__dirname, '..', '..', 'docs', 'marketing', 'landing-v2');
const trackHtml = fs.readFileSync(path.join(landingDir, 'track.html'), 'utf8');
const trackMain = trackHtml.match(/<main[\s\S]*<\/main>/)[0];
const NOW = new Date('2026-12-17T09:00:00Z');
const SESSION_KEY = 'masarx_tracking_session_v1';
const SUBMITTED_AT = '2026-12-16T14:30:00Z';

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
};

function sessionBody(feedback = { can_submit: true, submitted: null }, status = 'delivered') {
  return {
    ok: true,
    tracking: {
      feedback,
      shipment: { tracking_number: 'MX-1', status, service_type: 'standard' },
      actions: {},
      live_delivery: null,
    },
  };
}

const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, text: async () => JSON.stringify(body) });

async function loadTrackingPage({ lang = 'en', session = sessionBody(), feedback } = {}) {
  jest.resetModules();
  const fetchMock = jest.fn((url) => {
    const target = String(url);
    if (target.endsWith('/tracking/session')) return json(session);
    if (target.endsWith('/tracking/feedback')) {
      if (typeof feedback === 'function') return feedback();
      return json(feedback?.body ?? { ok: true, feedback_id: 'fb-1', rating: 4, created_at: SUBMITTED_AT }, feedback?.status ?? 200);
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
  const q = (name) => document.querySelector(`[data-track-feedback${name ? `-${name}` : ''}]`);
  const calls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/tracking/feedback'));
  const stars = () => [...q('stars').querySelectorAll('input[type="radio"][name="rating"]')];
  const pick = (rating) => stars()[rating - 1].click();
  const submit = async () => {
    q('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush();
  };
  const t = (key) => i18n[key][lang];
  const num = (value) => new Intl.NumberFormat(lang).format(value);
  return { q, t, num, i18n, calls, stars, pick, submit };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  Element.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  document.querySelector('[data-track-stage="results"] [data-track-reset]')?.click();
  jest.clearAllTimers();
  jest.useRealTimers();
  window.sessionStorage.clear();
});

const timeText = (lang, value) => new Intl.DateTimeFormat(lang, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
}).format(new Date(value));
const RAW_TEXT = /already_submitted|not_delivered|rate_limited|invalid_request|track_feedback_|track_status_/;

describe.each(['en', 'ar'])('post-delivery feedback card (%s)', (lang) => {
  test('ready: five labelled star radios, a localized counter and a submit button', async () => {
    const { q, t, num, stars } = await loadTrackingPage({ lang });
    expect(q().hidden).toBe(false);
    expect(q('form').hidden).toBe(false);
    expect(q('done').hidden).toBe(true);
    expect(q('notice').hidden).toBe(true);
    expect(q('title').textContent).toBe(t('track_feedback_title'));
    expect(q('stars').getAttribute('role')).toBe('radiogroup');
    expect(stars().map((star) => star.value)).toEqual(['1', '2', '3', '4', '5']);
    expect(stars().map((star) => star.getAttribute('aria-label'))).toEqual(
      [1, 2, 3, 4, 5].map((n) => t(`track_feedback_star_${n}`).replace('{count}', num(n)))
    );
    expect(stars().some((star) => star.checked)).toBe(false);
    expect(q('comment').getAttribute('maxlength')).toBe('1000');
    expect(q('comment').getAttribute('aria-describedby')).toBe(q('counter').id);
    expect(q('counter').textContent).toBe(t('track_feedback_counter').replace('{count}', num(0)).replace('{max}', num(1000)));
    expect(q('live').getAttribute('role')).toBe('status');
    expect(q('live').contains(q('status'))).toBe(true);
  });

  test('picking a star fills it and the stars before it, with a visible text label', async () => {
    const { q, t, num, stars, pick } = await loadTrackingPage({ lang });
    pick(3);
    expect(stars().map((star) => star.parentElement.classList.contains('is-filled'))).toEqual([true, true, true, false, false]);
    expect(stars().map((star) => star.nextElementSibling.textContent).join('')).toBe('★★★☆☆');
    expect(q('choice').hidden).toBe(false);
    expect(q('choice').textContent).toBe(t('track_feedback_star_3').replace('{count}', num(3)));
  });

  test('the counter follows the comment in the page language', async () => {
    const { q, t, num } = await loadTrackingPage({ lang });
    q('comment').value = 'On time';
    q('comment').dispatchEvent(new Event('input', { bubbles: true }));
    expect(q('counter').textContent).toBe(t('track_feedback_counter').replace('{count}', num(7)).replace('{max}', num(1000)));
  });

  test('a missing rating is explained and nothing is sent', async () => {
    const { q, t, calls, stars, submit } = await loadTrackingPage({ lang });
    await submit();
    expect(calls()).toHaveLength(0);
    expect(q('status').textContent).toBe(t('track_feedback_rating_required'));
    expect(q('status').classList.contains('is-error')).toBe(true);
    expect(document.activeElement).toBe(stars()[0]);
  });

  test('a comment over 1,000 characters is refused before sending', async () => {
    const { q, t, calls, pick, submit } = await loadTrackingPage({ lang });
    pick(5);
    q('comment').value = 'x'.repeat(1001);
    await submit();
    expect(calls()).toHaveLength(0);
    expect(q('status').textContent).toBe(t('track_feedback_comment_too_long'));
    expect(document.activeElement).toBe(q('comment'));
  });

  test('a comment of exactly 1,000 characters is sent', async () => {
    const { q, calls, pick, submit } = await loadTrackingPage({ lang });
    pick(2);
    q('comment').value = 'y'.repeat(1000);
    await submit();
    expect(calls()).toHaveLength(1);
    expect(JSON.parse(calls()[0][1].body).comment).toHaveLength(1000);
  });

  test('submit posts only the session, the rating and the trimmed comment, then shows the read-only rating', async () => {
    const { q, t, num, calls, pick, submit } = await loadTrackingPage({ lang });
    pick(4);
    q('comment').value = '  Friendly driver, on time.  ';
    await submit();
    expect(calls()).toHaveLength(1);
    expect(calls()[0][1].method).toBe('POST');
    expect(JSON.parse(calls()[0][1].body)).toEqual({
      session_token: 'session-token',
      rating: 4,
      comment: 'Friendly driver, on time.',
    });
    expect(q('form').hidden).toBe(true);
    expect(q('done').hidden).toBe(false);
    expect(q('title').textContent).toBe(t('track_feedback_done_title'));
    expect(document.activeElement).toBe(q('title'));
    expect(q('done-glyphs').textContent).toBe('★★★★☆');
    expect(q('done-glyphs').getAttribute('aria-hidden')).toBe('true');
    expect(q('done-rating').textContent).toBe(t('track_feedback_done_value').replace('{rating}', num(4)).replace('{max}', num(5)));
    expect(q('done-comment-row').hidden).toBe(false);
    expect(q('done-comment').querySelector('bdi').textContent).toBe('Friendly driver, on time.');
    expect(q('done-time-row').hidden).toBe(false);
    expect(q('done-time').querySelector('bdi').textContent).toBe(timeText(lang, SUBMITTED_AT));
    expect(q('status').textContent).toBe(t('track_feedback_status_sent'));
    expect(q('status').classList.contains('is-success')).toBe(true);
    expect(q().textContent).not.toMatch(RAW_TEXT);
  });

  test('an empty comment is sent as null and the comment row stays hidden', async () => {
    const { q, calls, pick, submit } = await loadTrackingPage({
      lang,
      feedback: { body: { ok: true, feedback_id: 'fb-1', rating: 5, created_at: SUBMITTED_AT } },
    });
    pick(5);
    q('comment').value = '   ';
    await submit();
    expect(JSON.parse(calls()[0][1].body)).toEqual({ session_token: 'session-token', rating: 5, comment: null });
    expect(q('done').hidden).toBe(false);
    expect(q('done-comment-row').hidden).toBe(true);
  });

  test('the controls are locked while the rating is sending', async () => {
    let resolveFeedback;
    const { q, stars, pick, submit } = await loadTrackingPage({
      lang,
      feedback: () => new Promise((resolve) => { resolveFeedback = resolve; }),
    });
    pick(3);
    await submit();
    expect(q('submit').disabled).toBe(true);
    expect(q('comment').disabled).toBe(true);
    expect(stars().every((star) => star.disabled)).toBe(true);
    resolveFeedback({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, rating: 3, created_at: SUBMITTED_AT }) });
    await flush();
    expect(q('done').hidden).toBe(false);
  });

  test.each([
    ['already_submitted', 'track_feedback_already'],
    ['not_delivered', 'track_feedback_closed'],
  ])('a 409 %s replaces the form with a notice inside the status region', async (code, noticeKey) => {
    const { q, t, pick, submit } = await loadTrackingPage({ lang, feedback: { status: 409, body: { ok: false, error: { code } } } });
    pick(2);
    await submit();
    expect(q('form').hidden).toBe(true);
    expect(q('done').hidden).toBe(true);
    expect(q('notice').hidden).toBe(false);
    expect(q('live').contains(q('notice'))).toBe(true);
    expect(q('notice-title').textContent).toBe(t(`${noticeKey}_title`));
    expect(q('notice-text').textContent).toBe(t(`${noticeKey}_text`));
    expect(q('status').textContent).toBe('');
    expect(q().textContent).not.toMatch(RAW_TEXT);
  });

  test.each([
    [429, 'rate_limited', 'track_status_rate_limited'],
    [400, 'invalid_request', 'track_feedback_status_invalid'],
    [500, 'internal_error', 'track_status_error'],
  ])('a %s %s keeps the form and shows catalog copy', async (status, code, key) => {
    const { q, t, stars, pick, submit } = await loadTrackingPage({ lang, feedback: { status, body: { ok: false, error: { code } } } });
    pick(4);
    await submit();
    expect(q('form').hidden).toBe(false);
    expect(q('status').textContent).toBe(t(key));
    expect(q('status').classList.contains('is-error')).toBe(true);
    expect(stars()[3].checked).toBe(true);
    expect(q('submit').disabled).toBe(false);
    expect(q().textContent).not.toMatch(RAW_TEXT);
  });

  test('a network failure shows the generic error', async () => {
    const { q, t, pick, submit } = await loadTrackingPage({ lang, feedback: () => Promise.reject(new TypeError('Failed to fetch')) });
    pick(1);
    await submit();
    expect(q('status').textContent).toBe(t('track_status_error'));
    expect(q('form').hidden).toBe(false);
  });

  test('an expired session returns to the lookup step', async () => {
    const { q, t, pick, submit } = await loadTrackingPage({ lang, feedback: { status: 401, body: { ok: false, error: { code: 'invalid_session' } } } });
    pick(4);
    await submit();
    expect(document.querySelector('[data-track-stage="lookup"]').hidden).toBe(false);
    expect(document.querySelector('[data-track-lookup-status]').textContent).toBe(t('track_status_invalid_session'));
    expect(q().hidden).toBe(true);
  });

  test('a rating already on the shipment shows read-only, without the form', async () => {
    const { q, t, num, calls } = await loadTrackingPage({
      lang,
      session: sessionBody({ can_submit: false, submitted: { rating: 2, comment: 'Late but polite', submitted_at: SUBMITTED_AT } }),
    });
    expect(q().hidden).toBe(false);
    expect(q('form').hidden).toBe(true);
    expect(q('done').hidden).toBe(false);
    expect(q('done-glyphs').textContent).toBe('★★☆☆☆');
    expect(q('done-rating').textContent).toBe(t('track_feedback_done_value').replace('{rating}', num(2)).replace('{max}', num(5)));
    expect(q('done-comment').querySelector('bdi').textContent).toBe('Late but polite');
    expect(q('done-time').querySelector('bdi').textContent).toBe(timeText(lang, SUBMITTED_AT));
    expect(calls()).toHaveLength(0);
  });

  test('a shipment that cannot be rated hides the card', async () => {
    const { q } = await loadTrackingPage({ lang, session: sessionBody({ can_submit: false, submitted: null }, 'out_for_delivery') });
    expect(q().hidden).toBe(true);
  });
});

test('switching language keeps the chosen stars and relabels them', async () => {
  const { q, i18n, stars, pick } = await loadTrackingPage({ lang: 'en' });
  pick(5);
  // Without a navigate hook the toggle switches the page in place.
  delete window.MASARX_RUNTIME.navigate;
  document.querySelector('[data-lang-toggle]').click();
  await flush();
  expect(document.documentElement.lang).toBe('ar');
  expect(stars()[4].checked).toBe(true);
  const arFive = i18n.track_feedback_star_5.ar.replace('{count}', new Intl.NumberFormat('ar').format(5));
  expect(stars()[4].getAttribute('aria-label')).toBe(arFive);
  expect(q('choice').textContent).toBe(arFive);
});

test('every feedback message has English and Arabic copy with the same placeholders', () => {
  jest.resetModules();
  window.MASARX_LANDING = undefined;
  require(path.join(landingDir, 'content.js'));
  const { i18n } = window.MASARX_LANDING;
  const keys = Object.keys(i18n).filter((key) => key.startsWith('track_feedback_'));
  expect(keys.length).toBeGreaterThanOrEqual(20);
  const placeholders = (text) => (text.match(/\{[a-z]+\}/g) || []).sort();
  // Arabic names one and two stars in the noun ("نجمة واحدة", "نجمتان") and shows no numeral.
  const arabicWordCount = new Set(['track_feedback_star_1', 'track_feedback_star_2']);
  keys.forEach((key) => {
    expect(typeof i18n[key].en).toBe('string');
    expect(typeof i18n[key].ar).toBe('string');
    expect(i18n[key].en.trim()).not.toBe('');
    expect(i18n[key].ar.trim()).not.toBe('');
    expect(i18n[key].ar).not.toBe(i18n[key].en);
    if (arabicWordCount.has(key)) expect(placeholders(i18n[key].ar)).toEqual([]);
    else expect(placeholders(i18n[key].ar)).toEqual(placeholders(i18n[key].en));
  });
  const html = trackMain.match(/<article[^>]*data-track-feedback[\s\S]*?<\/article>/)[0];
  const used = [...html.matchAll(/data-i18n(?:-placeholder)?="([^"]+)"/g)].map((match) => match[1]);
  used.forEach((key) => expect(i18n[key]).toBeDefined());
});

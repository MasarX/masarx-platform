import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { CORE_SCREENS, VARIANTS, openScreen, type Variant } from './core-screens';

// Runtime evidence for the WCAG 2.2 AA criteria axe cannot check on the Console V2 core screens (#301).
// Each screen test measures all four criteria while sharing one page load and Tab walk per variant, logs each
// criterion's observed failures as one JSON line, writes them to the evidence folder and must match its record
// in docs/product/ux/wcag22-conformance.json exactly: a pass needs no failure, and a fail must list the same
// failures, so a fix or a new or changed failure breaks the test until the record changes.
const RECORDS = JSON.parse(readFileSync(new URL('../../../../docs/product/ux/wcag22-conformance.json', import.meta.url), 'utf8'));
const EVIDENCE_DIR = process.env.A11Y_EVIDENCE_DIR || join('test-results', 'a11y-evidence');
// Light theme only: theme changes colour, not focus order, layout or spacing; axe keeps both themes.
const RUNTIME: Variant[] = VARIANTS.filter((v) => v.theme === 'light');
const WIDE_IDS = new Set(RUNTIME.filter((v) => v.width === 1440).map((v) => v.id));
const REFLOW: Variant[] = RUNTIME.filter((v) => WIDE_IDS.has(v.id)).map((v) => ({
  ...v,
  id: v.id.replace('1440', '320'),
  width: 320,
  height: 800,
}));

// One JSON timing line per variant, written as it ends, so the job log keeps them if the job hits its limit (#1305).
async function timed(at: string, run: () => Promise<void>) {
  const started = Date.now();
  try {
    await run();
  } finally {
    console.log(JSON.stringify({ timing: at, seconds: (Date.now() - started) / 1000 }));
  }
}

function expectRecorded(screenId: string, criterion: string, failures: string[], evidence: unknown) {
  const record = RECORDS.screens[screenId].records[criterion];
  const observed = [...new Set(failures)].sort();
  const line = { conformance: `${screenId}/${criterion}`, record: record.status, failures: observed, evidence };
  console.log(JSON.stringify(line));
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, `conformance--${screenId}--${criterion}.json`), JSON.stringify(line, null, 2));
  expect.soft({ status: observed.length ? 'fail' : 'pass', failures: observed }, `${screenId}/${criterion}`).toEqual({
    status: record.status,
    failures: record.status === 'fail' ? [...(record.failures ?? [])].sort() : [],
  });
}

type Probe = {
  describe: (el: Element | null) => string;
  id: (el: Element) => number;
  snapshot: (el: Element) => string;
  baseline: WeakMap<Element, string>;
  prev: Element | null;
};

// Page helpers: a stable element path by id or class (no row positions, so seed rows do not multiply
// failures), a stable element id and the unfocused style baseline.
async function installProbe(page: Page) {
  await page.evaluate(() => {
    const all = [...document.querySelectorAll('*')];
    const stableId = (node: Element) => /^[a-z][\w-]*$/i.test(node.id) && !/\d{3,}/.test(node.id);
    const part = (node: Element) => {
      if (stableId(node)) return `#${node.id}`;
      const cls = [...node.classList].find((c) => !/^(is|has)-/.test(c));
      return `${node.tagName.toLowerCase()}${cls ? `.${cls}` : ''}`;
    };
    const describe = (el: Element | null) => {
      if (!el || el === document.body || el === document.documentElement) return 'body';
      const parts: string[] = [];
      for (let node: Element | null = el; node && node !== document.body && parts.length < 3; node = node.parentElement) {
        parts.unshift(part(node));
        if (stableId(node)) break;
      }
      return parts.join(' > ');
    };
    const keys = ['outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'borderColor', 'backgroundColor', 'color', 'textDecorationLine'] as const;
    const snapshot = (el: Element) => { const s = getComputedStyle(el); return keys.map((k) => s[k]).join('|'); };
    const baseline = new WeakMap<Element, string>();
    all.forEach((el) => baseline.set(el, snapshot(el)));
    // Ids follow load order and are added for controls mounted later (the sidenav flyout opens on focus).
    const ids = new WeakMap<Element, number>();
    all.forEach((el, i) => ids.set(el, i));
    let next = all.length;
    const id = (el: Element) => {
      if (!ids.has(el)) ids.set(el, next++);
      return ids.get(el) as number;
    };
    (window as unknown as { __cf: Probe }).__cf = { describe, id, snapshot, baseline, prev: null };
  });
}

async function open(page: Page, variant: Variant, route: string) {
  await openScreen(page, variant, route);
  await installProbe(page);
}

type Stop = { path: string; id: number; tabIndex: number; indicator: boolean; hidden: boolean; skip: string | null; back: boolean };

// Reads the focused element: its focus indicator (2.4.7), whether author content hides it entirely (2.4.11)
// and whether it comes before the previous stop in the live DOM (2.4.3).
const readStop = (page: Page) => page.evaluate(async () => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  // Measure the settled state: a skip link slides in on focus and out on blur over --dur-base.
  await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => undefined)));
  const cf = (window as unknown as { __cf: Probe }).__cf;
  const s = getComputedStyle(el);
  const indicator = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' ||
    cf.baseline.get(el) !== cf.snapshot(el);
  const r = el.getBoundingClientRect();
  const label = (el as HTMLInputElement).labels?.[0] ?? el.closest('label');
  const left = Math.max(r.left, 0);
  const top = Math.max(r.top, 0);
  const width = Math.min(r.right, innerWidth) - left;
  const height = Math.min(r.bottom, innerHeight) - top;
  const visible = width > 0 && height > 0 && [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]]
    .map(([fx, fy]) => [left + width * fx, top + height * fy])
    .some(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && (hit === el || el.contains(hit) || hit.contains(el) || (!!label && label.contains(hit)));
    });
  const skip = el.matches('.skip-link') ? (el.textContent ?? '').trim() : null;
  const back = !!cf.prev && cf.prev.isConnected && !!(el.compareDocumentPosition(cf.prev) & Node.DOCUMENT_POSITION_FOLLOWING);
  cf.prev = el;
  return { path: cf.describe(el), id: cf.id(el), tabIndex: (el as HTMLElement).tabIndex, indicator, hidden: !visible, skip, back };
});

// Presses Tab from the top of the page until focus wraps to the first stop or leaves the document, so the
// walk meets every control a keyboard user meets, skip links included. Focusing the body sets Chromium's
// sequential focus starting point, which blur() alone keeps (#1275).
async function tabWalk(page: Page, limit = 400): Promise<Stop[]> {
  await page.evaluate(() => {
    scrollTo(0, 0);
    (window as unknown as { __cf: Probe }).__cf.prev = null;
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
  });
  const stops: Stop[] = [];
  for (let i = 0; i < limit; i += 1) {
    await page.keyboard.press('Tab');
    const stop = await readStop(page);
    if (!stop || (stops.length > 0 && stop.id === stops[0].id)) break;
    stops.push(stop);
  }
  return stops;
}

// Visible, enabled controls that keyboard users must reach (one per radio group), in DOM order.
async function expectedControls(page: Page) {
  return page.evaluate(() => {
    const cf = (window as unknown as { __cf: Probe }).__cf;
    const radios = new Set<string>();
    return [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')]
      .filter((el) => {
        if (el.tabIndex < 0 || (el as HTMLButtonElement).disabled || (el as HTMLInputElement).type === 'hidden') return false;
        if (el.closest("[inert], [aria-hidden='true']") || getComputedStyle(el).visibility !== 'visible') return false;
        const r = el.getBoundingClientRect();
        if (el.getClientRects().length === 0 || r.width < 2 || r.height < 2) return false;
        if ((el as HTMLInputElement).type === 'radio') {
          if (radios.has((el as HTMLInputElement).name)) return false;
          radios.add((el as HTMLInputElement).name);
        }
        return true;
      })
      .map((el) => ({ path: cf.describe(el), id: cf.id(el) }));
  });
}

function keyboardFailures(where: string, stops: Stop[], expected: Array<{ path: string; id: number }>) {
  const failures: string[] = [];
  if (stops.length < 2) return [`${where}: Tab reaches fewer than two controls`];
  if (!stops[0].skip) failures.push(`${where}: the first Tab stop is ${stops[0].path}, not a skip link`);
  if (expected.length && expected[0].id !== stops[0].id) failures.push(`${where}: Tab skips the first control ${expected[0].path}`);
  const skips = stops.filter((s) => s.skip !== null);
  if (skips.length > 1) failures.push(`${where}: Tab meets ${skips.length} skip links (${skips.map((s) => s.skip).join(' | ')})`);
  stops.filter((s) => s.tabIndex > 0).forEach((s) => failures.push(`${where}: positive tabindex on ${s.path}`));
  stops.filter((s) => !s.indicator).forEach((s) => failures.push(`${where}: no visible focus indicator on ${s.path}`));
  const reached = new Set(stops.map((s) => s.id));
  expected.filter((c) => !reached.has(c.id)).forEach((c) => failures.push(`${where}: Tab never reaches ${c.path}`));
  // 2.4.3: Tab follows DOM order, which is the reading order of the shell and its screens.
  stops.forEach((s, i) => {
    if (i > 0 && s.back) failures.push(`${where}: Tab goes back to ${s.path} after ${stops[i - 1].path}`);
  });
  return failures;
}

// Text that the viewport edge cuts part-way, outside regions that scroll on their own (1.4.10 allows
// two-dimensional scrolling for data tables and maps), plus page-level horizontal scrolling.
async function reflowFailures(page: Page) {
  return page.evaluate(() => {
    const cf = (window as unknown as { __cf: Probe }).__cf;
    const found = new Set<string>();
    const doc = document.scrollingElement || document.documentElement;
    if (doc.scrollWidth > innerWidth + 1) found.add(`the page scrolls horizontally (${doc.scrollWidth}px wide)`);
    document.body.querySelectorAll<HTMLElement>('*').forEach((el) => {
      if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) return;
      if (el.closest("[aria-hidden='true'], [hidden]") || getComputedStyle(el).visibility !== 'visible') return;
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return;
      if (!((r.left < -1 && r.right > 1) || (r.right > innerWidth + 1 && r.left < innerWidth - 1))) return;
      for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const ox = getComputedStyle(a).overflowX;
        if ((ox === 'auto' || ox === 'scroll') && a.scrollWidth > a.clientWidth) return;
      }
      found.add(`text cut by the viewport at ${cf.describe(el)}`);
    });
    return [...found];
  });
}

// Text that becomes clipped once the WCAG 1.4.12 spacing is applied.
async function newlyClippedBySpacing(page: Page) {
  return page.evaluate(() => {
    const cf = (window as unknown as { __cf: Probe }).__cf;
    const texts = [...document.body.querySelectorAll<HTMLElement>('*')].filter((el) =>
      [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) &&
      !el.closest("[aria-hidden='true'], [hidden]"));
    const clipped = () => new Set(texts.filter((el) => {
      if (getComputedStyle(el).visibility !== 'visible') return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return false;
      for (let a: HTMLElement | null = el; a && a !== document.body; a = a.parentElement) {
        const s = getComputedStyle(a);
        const clipX = s.overflowX === 'hidden' || s.overflowX === 'clip';
        const clipY = s.overflowY === 'hidden' || s.overflowY === 'clip';
        if (a === el) {
          if ((clipX && a.scrollWidth > a.clientWidth + 1) || (clipY && a.scrollHeight > a.clientHeight + 1)) return true;
          continue;
        }
        const box = a.getBoundingClientRect();
        if ((clipX && (r.left < box.left - 1 || r.right > box.right + 1)) || (clipY && (r.top < box.top - 1 || r.bottom > box.bottom + 1))) return true;
        // Text a scroll container moves out of view can still be scrolled to, as the reflow check allows.
        if (/auto|scroll/.test(`${s.overflowX} ${s.overflowY}`)) break;
      }
      return false;
    }));
    const before = clipped();
    const style = document.createElement('style');
    style.textContent = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }';
    document.head.appendChild(style);
    const after = clipped();
    style.remove();
    return [...new Set([...after].filter((el) => !before.has(el)).map((el) => cf.describe(el)))];
  });
}

// Run screens concurrently across Playwright workers so conformance checks do not stall on one worker (#1305).
test.describe.configure({ mode: 'parallel' });

for (const [name, route] of CORE_SCREENS) {
  const screenId = `console-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  test(`conformance ${screenId}: keyboard-focus-order, focus-not-obscured, reflow-320, text-spacing`, async ({ page }) => {
    test.setTimeout(240_000);

    const keyboardProblems: string[] = [];
    const keyboardEvidence: Record<string, unknown> = {};
    const obscuredFailures: string[] = [];
    const obscuredEvidence: Record<string, number> = {};
    const spacingFailures: string[] = [];
    const reflowProblems: string[] = [];

    // Share one page load and one Tab walk per runtime variant across text-spacing, keyboard-focus-order
    // and focus-not-obscured: newlyClippedBySpacing removes its temporary <style> synchronously before Tab runs.
    for (const variant of RUNTIME) {
      await timed(`${screenId}/runtime/${variant.id}`, async () => {
        await open(page, variant, route);
        (await newlyClippedBySpacing(page)).forEach((p) =>
          spacingFailures.push(`${variant.id}: text clipped with 1.4.12 spacing at ${p}`)
        );
        const expected = WIDE_IDS.has(variant.id) ? await expectedControls(page) : null;
        const stops = await tabWalk(page);
        if (expected) {
          keyboardEvidence[variant.id] = {
            stops: stops.length,
            expected: expected.length,
            first: stops[0]?.path,
            skipLinks: stops.filter((s) => s.skip !== null).map((s) => s.skip),
          };
          keyboardProblems.push(...keyboardFailures(variant.id, stops, expected));
        }
        obscuredEvidence[variant.id] = stops.length;
        stops
          .filter((s) => s.hidden)
          .forEach((s) => obscuredFailures.push(`${variant.id}: focused ${s.path} is entirely hidden`));
      });
    }

    for (const variant of REFLOW) {
      await timed(`${screenId}/reflow-320/${variant.id}`, async () => {
        await open(page, variant, route);
        (await reflowFailures(page)).forEach((f) => reflowProblems.push(`${variant.id}: ${f}`));
      });
    }

    expectRecorded(screenId, 'keyboard-focus-order', keyboardProblems, keyboardEvidence);
    expectRecorded(screenId, 'focus-not-obscured', obscuredFailures, obscuredEvidence);
    expectRecorded(screenId, 'reflow-320', reflowProblems, { variants: REFLOW.map((v) => v.id) });
    expectRecorded(screenId, 'text-spacing', spacingFailures, { variants: RUNTIME.map((v) => v.id) });
  });
}

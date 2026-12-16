import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { WorkCountsStrip } from '@/modules/dashboard';
import { renderWithProviders } from '@/test/render';

const styles = resolve(dirname(fileURLToPath(import.meta.url)), '../../styles');
const css = ['base.css', 'components.css']
  .map((file) => readFileSync(resolve(styles, file), 'utf8'))
  .join('\n');

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each(['en', 'ar'] as const)('underlines the Dashboard work link before hover (%s)', async (locale) => {
  vi.spyOn(api, 'getNavigation').mockReturnValue({
    app: 'console',
    groups: [
      {
        id: 'operate',
        label: 'Operate',
        items: [
          { key: 'dispatch', label: 'Dispatch', route: '/operate/dispatch', icon: 'box', capability: null },
        ],
      },
    ],
  });

  const { container } = renderWithProviders(
    <>
      <style>{css}</style>
      <WorkCountsStrip />
    </>,
    { capabilities: ['all'], locale },
  );

  const hint = await screen.findByTestId('dashboard-work-view-only');
  const link = within(hint).getByRole('link');
  const selector = '.state__hint > a';
  expect(link.matches(selector)).toBe(true);
  expect(getComputedStyle(link).textDecoration).toContain('underline');

  // jsdom omits text-underline-offset from computed styles but preserves it on the parsed rule.
  const rules = container.querySelector('style')?.sheet?.cssRules ?? [];
  const rule = Array.from(rules).find(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === selector,
  );
  expect(rule?.style.getPropertyValue('color')).toBe('var(--accent-ink)');
  expect(rule?.style.getPropertyValue('text-decoration')).toBe('underline');
  expect(rule?.style.getPropertyValue('text-underline-offset')).toBe('2px');
});

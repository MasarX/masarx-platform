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

  renderWithProviders(
    <>
      <style>{css}</style>
      <WorkCountsStrip />
    </>,
    { capabilities: ['all'], locale },
  );

  const hint = await screen.findByTestId('dashboard-work-view-only');
  const link = within(hint).getByRole('link');
  const style = getComputedStyle(link);
  expect(style.textDecoration).toContain('underline');
  expect(style.textUnderlineOffset).toBe('2px');
});

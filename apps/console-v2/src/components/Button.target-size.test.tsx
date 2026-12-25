// Button.target-size.test.tsx — guards WCAG 2.2 SC 2.5.8 target size (>= 24x24px)
// for Console V2 .btn--sm without altering default .btn (#465).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { Button } from './Button';
import { PageHeader } from './PageHeader';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS = readFileSync(resolve(TEST_DIR, '../styles/tokens.css'), 'utf8');
const COMPONENTS_CSS = readFileSync(resolve(TEST_DIR, '../styles/components.css'), 'utf8');

function extractRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\r?\\n)${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS rule for ${selector}`).not.toBeNull();
  return match![1];
}

describe('Console V2 .btn--sm target size (#465)', () => {
  it('uses the 24px --s-6 token on .btn--sm without changing default .btn', () => {
    const tokenMatch = TOKENS_CSS.match(/--s-6:\s*(\d+)px;/);
    expect(tokenMatch).not.toBeNull();
    expect(Number(tokenMatch![1])).toBeGreaterThanOrEqual(24);

    const baseBtn = extractRule(COMPONENTS_CSS, '.btn');
    expect(baseBtn).toMatch(/padding:\s*5px 11px;/);
    expect(baseBtn).toMatch(/font-size:\s*12px;/);
    expect(baseBtn).toMatch(/border:\s*1px solid var\(--line-2\);/);
    expect(baseBtn).not.toMatch(/min-height:\s*var\(--s-6\);/);
    expect(baseBtn).not.toMatch(/min-width:\s*var\(--s-6\);/);

    const smallBtn = extractRule(COMPONENTS_CSS, '.btn--sm');
    expect(smallBtn).toMatch(/min-height:\s*var\(--s-6\);/);
    expect(smallBtn).toMatch(/min-width:\s*var\(--s-6\);/);
    expect(smallBtn).toMatch(/justify-content:\s*center;/);
    expect(smallBtn).toMatch(/padding:\s*3px 8px;/);
    expect(smallBtn).toMatch(/font-size:\s*11\.5px;/);
  });

  it('preserves the 24px minimum width for .btn--sm in phone page-header actions', () => {
    const phoneHeaderPos = COMPONENTS_CSS.indexOf('.page-header__actions .btn {');
    const lastPhoneMediaPos = COMPONENTS_CSS.lastIndexOf('@media (max-width: 720px)');
    expect(phoneHeaderPos).toBeGreaterThan(-1);
    expect(lastPhoneMediaPos).toBeGreaterThan(phoneHeaderPos);

    const lastPhoneMedia = COMPONENTS_CSS.slice(lastPhoneMediaPos);
    const smallHeaderRule = lastPhoneMedia.match(/\.page-header__actions\s+\.btn--sm\s*\{([^}]*)\}/);
    expect(smallHeaderRule).not.toBeNull();
    expect(smallHeaderRule![1]).toMatch(/min-width:\s*var\(--s-6\);/);
    expect(smallHeaderRule![1]).toMatch(/justify-content:\s*flex-start;/);
  });

  it('applies .btn--sm only to small buttons while keeping default Button unchanged', () => {
    renderWithProviders(
      <div>
        <Button label="Default action" />
        <Button size="sm" kind="ghost" label="Retry" />
        <Button size="sm" kind="ghost" iconName="refresh" ariaLabel="Refresh" />
      </div>,
      { locale: 'en', capabilities: ['all'] },
    );

    const defaultBtn = screen.getByRole('button', { name: 'Default action' });
    expect(defaultBtn).toHaveClass('btn');
    expect(defaultBtn).not.toHaveClass('btn--sm');

    const smallBtn = screen.getByRole('button', { name: 'Retry' });
    expect(smallBtn).toHaveClass('btn', 'btn--ghost', 'btn--sm');

    const iconSmallBtn = screen.getByRole('button', { name: 'Refresh' });
    expect(iconSmallBtn).toHaveClass('btn', 'btn--ghost', 'btn--sm');
  });

  it('renders small PageHeader actions cleanly in English (LTR) and Arabic (RTL)', () => {
    const { unmount } = renderWithProviders(
      <PageHeader
        moduleKey="shipments"
        actions={[<Button key="sm" size="sm" kind="primary" iconName="plus" label="New" />]}
      />,
      { locale: 'en', capabilities: ['all'] },
    );
    expect(document.documentElement).toHaveAttribute('dir', 'ltr');
    const enBtn = document.querySelector('.page-header__actions .btn--sm');
    expect(enBtn).not.toBeNull();
    unmount();

    renderWithProviders(
      <PageHeader
        moduleKey="shipments"
        actions={[<Button key="sm" size="sm" kind="primary" iconName="plus" label="جديد" />]}
      />,
      { locale: 'ar', capabilities: ['all'] },
    );
    expect(document.documentElement).toHaveAttribute('dir', 'rtl');
    const arBtn = document.querySelector('.page-header__actions .btn--sm');
    expect(arBtn).not.toBeNull();
    expect(findUntranslated(document.querySelector('.page-header')!)).toEqual([]);
  });
});

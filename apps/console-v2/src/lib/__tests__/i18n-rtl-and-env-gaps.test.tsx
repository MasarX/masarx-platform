import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Kbd } from '@/components/Kbd';
import { getGenericActionError, sanitizeOperatorMessage } from '@/components/operatorMessages';
import { clearToasts, getToasts, pushToast } from '@/components/toastStore';
import { cacheConsoleCatalog } from '@/lib/i18n-catalog';
import { ar } from '@/lib/seed-raw/i18n/ar';
import { en } from '@/lib/seed-raw/i18n/en';
import { KeyHints } from '@/modules/workflows/_review-queue/key-hints';
import { resolveConsoleEnvironmentLabel } from '@/shell/Statusbar';
import { renderWithProviders } from '@/test/render';

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), '../../styles');

function rulesFor(source: string, selector: string): string[] {
  const bodies: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(',').map((part) => part.trim());
    if (selectors.includes(selector)) bodies.push(match[2]!);
  }
  return bodies;
}

afterEach(() => {
  clearToasts();
  localStorage.removeItem('console-v2.locale');
});

describe('Console V2 Kbd RTL isolation (#1890)', () => {
  it('wraps keyboard hints in plain <bdi> without forcing direction: ltr', () => {
    const { container } = render(<Kbd>⌘/Ctrl+K</Kbd>);
    const kbd = container.querySelector('.kbd');
    const bdi = kbd?.querySelector('bdi');
    expect(kbd).not.toBeNull();
    expect(kbd).not.toHaveAttribute('dir');
    expect(bdi).not.toBeNull();
    expect(bdi).not.toHaveAttribute('dir');
    expect(bdi).toHaveTextContent('⌘/Ctrl+K');
  });

  it('removes forced direction: ltr from [dir="rtl"] .kbd while preserving code font', () => {
    const rtlCss = readFileSync(resolve(STYLES, 'rtl.css'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const declarations = rulesFor(rtlCss, '[dir="rtl"] .kbd').join(';');
    expect(declarations).toMatch(/font-family:\s*var\(--font-code\)/);
    expect(declarations).not.toMatch(/direction:\s*ltr/);
  });

  it('isolates review-queue key hints with plain <bdi> instead of forced dir="ltr"', () => {
    renderWithProviders(<KeyHints />, { locale: 'ar' });
    const footer = screen.getByTestId('wf-rq-keys');
    const bdis = [...footer.querySelectorAll('bdi')];
    expect(bdis.length).toBeGreaterThan(0);
    for (const bdi of bdis) {
      expect(bdi).not.toHaveAttribute('dir');
    }
  });
});

describe('Console V2 localized operator error fallback (#1665)', () => {
  it('uses Arabic catalog copy for technical and empty messages in pushToast when locale is ar', () => {
    cacheConsoleCatalog('en', structuredClone(en));
    cacheConsoleCatalog('ar', structuredClone(ar));
    localStorage.setItem('console-v2.locale', 'ar');

    expect(getGenericActionError('ar')).toBe(ar.states.genericActionError);
    expect(sanitizeOperatorMessage('supabase rpc failed: ui_list_resource_v1')).toBe(
      ar.states.genericActionError,
    );
    expect(sanitizeOperatorMessage('   ')).toBe(ar.states.genericActionError);

    pushToast('canonical backend readback failed', 'danger');
    expect(getToasts()).toHaveLength(1);
    expect(getToasts()[0]!.message).toBe(ar.states.genericActionError);
  });

  it('uses English catalog copy when locale is en', () => {
    cacheConsoleCatalog('en', structuredClone(en));
    localStorage.setItem('console-v2.locale', 'en');

    expect(getGenericActionError('en')).toBe(en.states.genericActionError);
    pushToast('rpc ui_mutation_v1 failed', 'danger');
    expect(getToasts()[0]!.message).toBe(en.states.genericActionError);
  });
});

describe('Console V2 Statusbar environment resolution', () => {
  it('resolves explicit environment overrides and Vite mode aliases instead of hardcoding dev', () => {
    expect(resolveConsoleEnvironmentLabel({ VITE_APP_ENV: 'stg', MODE: 'production' })).toBe('stg');
    expect(resolveConsoleEnvironmentLabel({ VITE_ENVIRONMENT: 'ci', MODE: 'development' })).toBe('ci');
    expect(resolveConsoleEnvironmentLabel({ MODE: 'production' })).toBe('prod');
    expect(resolveConsoleEnvironmentLabel({ MODE: 'staging' })).toBe('stg');
    expect(resolveConsoleEnvironmentLabel({ MODE: 'development' })).toBe('dev');
    expect(resolveConsoleEnvironmentLabel({ MODE: 'test' })).toBe('dev');
    expect(resolveConsoleEnvironmentLabel({})).toBe('dev');
  });
});

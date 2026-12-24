// auth-email.arabic.test.tsx: the auth-email page renders its own copy in Arabic (issue #302).
import { beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { AuthEmailModule } from '@/modules/platform/auth-email';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-auth-email';

function lookup(catalog: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('AuthEmailModule in Arabic', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/platform/auth-email');
  });

  it('renders the page copy in Arabic', async () => {
    renderWithProviders(<AuthEmailModule />, { locale: 'ar', capabilities: ['settings.read'] });

    const state = await screen.findByText(ar.platformAuthEmail.status.green);
    const page = state.closest('.page');
    expect(screen.getByText(ar.platformAuthEmail.authEmailModule.cannotEdit)).toBeInTheDocument();
    // Copy buttons name the address they copy, so the addresses are allowed data.
    const addresses = screen.getAllByText(/^https:/).map((node) => node.textContent ?? '');
    expect(findUntranslated(page!, addresses)).toEqual([]);
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<AuthEmailModule />, { locale: 'ar', capabilities: [] });
    expect(await screen.findByText(ar.platformAuthEmail.authEmailModule.youDoNotHave)).toBeInTheDocument();
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('platformAuthEmail.authEmailModule.cannotEdit')).toBe(
      'You cannot edit this list here. It changes with a release.',
    );
    expect(lookup(ar, 'platformAuthEmail.authEmailModule.cannotEdit')).toMatch(/[\u0600-\u06FF]/);
  });

  it.each([
    ['platformAuthEmail.summary.sourceFile', 'Source file: {value}'],
    ['platformAuthEmail.summary.environment', 'Environment: {value}'],
    ['platformAuthEmail.summary.auditStatus', 'Audit status: {value}'],
    ['platformAuthEmail.authEmailModule.lastReviewed', 'Last reviewed: {last_audit_at}'],
    ['platformAuthEmail.summary.callbackUrls', 'Callback URLs: {count}'],
    ['platformAuthEmail.summary.redirectUrls', 'Redirect URLs: {count}'],
  ])('keeps the English helper copy for %s and has Arabic', (key, english) => {
    expect(englishT(key)).toBe(english);
    expect(lookup(ar, key)).toMatch(/[\u0600-\u06FF]/);
  });
});

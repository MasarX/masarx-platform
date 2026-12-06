// #1446: the "seed the missing options" hint lists the missing lookup categories with
// the active locale's list pattern, so Arabic joins them with "و", not a Latin comma.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LookupsModule } from '@/modules/catalog/lookups';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getLookups: (category: string) =>
      category === 'owner_role' || category === 'approval_policy' ? [] : actual.getLookups(category),
  };
});

afterEach(() => localStorage.removeItem('console-v2.locale'));

describe('LookupsModule missing catalog options', () => {
  // Expected values are hand-written literals (QA ruling on #1446), never built with the helper.
  it.each([
    [
      'en',
      'New definition',
      'Seed the owner_role, approval_policy options before creating a new lookup definition.',
    ],
    ['ar', 'تعريف جديد', 'أضف خيارات owner_role وapproval_policy قبل إنشاء تعريف بحث جديد.'],
  ] as const)('%s lists the missing categories in the locale', async (locale, button, expected) => {
    const user = userEvent.setup();
    renderWithProviders(<LookupsModule />, { locale, capabilities: ['lookups.read', 'lookups.write'] });
    await user.click(await screen.findByRole('button', { name: button }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

// review-queue.arabic.test.tsx: the review queue renders its filters and empty states in Arabic; task ids and subjects stay as data.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { ReviewQueueModule } from '@/modules/workflows/review-queue';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/workflow-review-queue';
import * as api from '@/lib/api';
import * as toastStore from '@/components/toastStore';
import { ownViewKey } from '@/test/helpers/saved-view';

vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => null,
}));

function lookup(catalog: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('ReviewQueueModule in Arabic', () => {
  beforeEach(() => {
    window.localStorage.removeItem(ownViewKey('review-queue'));
    window.history.pushState(null, '', '/workflows/review-queue');
  });

  it('renders the filter chips in Arabic', async () => {
    renderWithProviders(<ReviewQueueModule />, {
      locale: 'ar',
      capabilities: ['tasks.read', 'tasks.write', 'tasks.complete', 'audit_log.read', 'console_metadata.read'],
    });

    await screen.findByRole('button', { name: new RegExp(ar.workflowReviewQueue.filters.mine) });
    expect(screen.getByRole('button', { name: new RegExp(ar.workflowReviewQueue.filters.breach) })).toBeInTheDocument();
    const chips = [...document.querySelectorAll('.wf-rq-filterchip:not(.wf-rq-filterchip--saved)')];
    expect(chips.length).toBe(5);
    expect(chips.flatMap((chip) => findUntranslated(chip))).toEqual([]);
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<ReviewQueueModule />, { locale: 'ar', capabilities: [] });
    expect(await screen.findByText(ar.workflowReviewQueue.reviewQueueModule.youDoNotHave)).toBeInTheDocument();
  });

  it.each([
    ['en' as const, 'A newer change to this setting is already in use. Refuse this request, then ask again if it is still needed.'],
    ['ar' as const, 'يوجد تغيير أحدث لهذا الإعداد قيد الاستخدام. ارفض هذا الطلب، ثم أرسل طلبًا جديدًا عند الحاجة.'],
  ])('says why an outdated settings request was not approved (%s)', async (locale, message) => {
    const transition = vi.spyOn(api, 'transition_task_v1').mockRejectedValueOnce(new Error('settings_change_superseded'));
    const toast = vi.spyOn(toastStore, 'pushToast');
    const user = userEvent.setup();
    try {
      window.history.pushState(null, '', '/workflows/review-queue?task=TSK-WH-DISPATCH-0476');
      renderWithProviders(<ReviewQueueModule />, {
        locale,
        capabilities: ['tasks.read', 'tasks.write', 'tasks.complete', 'audit_log.read', 'console_metadata.read'],
      });
      await user.click(await screen.findByRole('button', { name: locale === 'ar' ? /^الكل/ : /^All/ }));
      await user.click((await screen.findAllByRole('listitem')).find((row) => row.getAttribute('aria-label')?.includes('TSK-WH-DISPATCH-0476'))!);
      await user.click(await screen.findByTestId('wf-rq-action-resolve'));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(message, 'danger'));
    } finally {
      transition.mockRestore();
      toast.mockRestore();
    }
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('workflowReviewQueue.filters.mine')).toBe('Assigned to me');
    expect(englishT('workflowReviewQueue.reviewQueueModule.taskCount.other')).toBe('{count} tasks');
    expect(lookup(ar, 'workflowReviewQueue.filters.mine')).toBe('المُسندة إليّ');
    expect(lookup(ar, 'workflowReviewQueue.sortModes.sla_due')).toBe('موعد اتفاقية مستوى الخدمة');
  });
});

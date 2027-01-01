import { test, expect } from '@playwright/test';
import { gotoSurface, gotoSurfaceBySidebar } from './fixtures';

// SystemWork is intentionally exercised through the operator surface so the
// browser contract catches accidental raw-field rendering and missing reason
// capture in addition to the pgTAP authorization checks.
test('SystemWork shows only redacted DLQ fields and captures an action reason', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Provider health/i, '/integrations/health');
  await page.getByRole('button', { name: 'Queues', exact: true }).click();

  const dlq = page.getByRole('region', { name: 'Dead-letter queue' });
  await expect(dlq).toBeVisible();
  await expect(dlq).toContainText('Process received events');
  await expect(dlq).toContainText('The other system had an error');
  await expect(page.locator('body')).not.toContainText('reason_detail');
  await expect(page.locator('body')).not.toContainText('idempotency_key');
  await expect(page.locator('body')).not.toContainText('payload');

  await dlq
    .locator('tbody tr')
    .first()
    .getByRole('button', { name: /row actions/i })
    .click();
  const prompt = page.waitForEvent('dialog').then(async (dialog) => {
    await dialog.accept('E2E operator retry');
    return dialog;
  });
  const clickRetry = page.getByRole('option', { name: /^Retry\b/ }).click({ force: true });
  const [dialog] = await Promise.all([prompt, clickRetry]);
  expect(dialog.type()).toBe('prompt');
  expect(dialog.message()).toBe('Reason for this action');
});

test('tenant SystemWork read does not expose or call the projection writer', async ({ page }) => {
  const rpcCalls: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('/rest/v1/rpc/')) rpcCalls.push(url);
  });

  await gotoSurfaceBySidebar(page, /Provider health/i, '/integrations/health');
  await page.getByRole('button', { name: 'Queues', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Dead-letter queue' })).toBeVisible();

  expect(rpcCalls.some((url) => url.endsWith('/system_work_sync_queue_projection_v1'))).toBe(false);
  expect(await page.locator('body').textContent()).not.toContain('system_work_sync_queue_projection_v1');
});

test('SystemWork pause and resume change the worker control state', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Provider health/i, '/integrations/health');
  await page.getByRole('button', { name: 'Queues', exact: true }).click();

  const pause = page.getByRole('button', { name: 'Pause' });
  await expect(pause).toBeVisible();
  const pauseDialog = page.waitForEvent('dialog').then(async (dialog) => {
    expect(dialog.type()).toBe('prompt');
    await dialog.accept('E2E maintenance window');
  });
  await Promise.all([pauseDialog, pause.click()]);
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();

  const resume = page.getByRole('button', { name: 'Resume' });
  const resumeDialog = page.waitForEvent('dialog').then(async (dialog) => {
    expect(dialog.type()).toBe('prompt');
    await dialog.accept('E2E maintenance complete');
  });
  await Promise.all([resumeDialog, resume.click()]);
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
});

test('Arabic queue filters and tenant limits survive a fresh read in RTL', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('console-v2.locale', 'ar'));
  await gotoSurface(page, '/integrations/health?tab=system');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const main = page.getByRole('main');
  await main.getByLabel('المؤسسة', { exact: true }).selectOption('org_rashed');
  await main.getByLabel('القائمة', { exact: true }).selectOption('events_received');
  await main.getByLabel('الحالة', { exact: true }).selectOption('dlq');
  await expect(page.getByRole('region', { name: 'قائمة المهام المتعذرة' })).toBeVisible();
  const edit = main.getByRole('button', { name: 'حدود قائمة الانتظار' });
  await edit.click();
  const dialog = page.getByRole('dialog');
  const scope = dialog.getByLabel('تطبيق الحدود على');
  await expect(scope).toHaveValue('org_rashed');
  await expect(scope.locator('option')).toHaveCount(2);
  const concurrent = dialog.getByLabel('أقصى عدد للمهام المتزامنة');
  await concurrent.fill('9');
  await dialog.getByLabel('أقصى عدد للمهام في الدقيقة').fill('30');
  await dialog.getByLabel('سبب هذا الإجراء').fill('تخفيف الضغط');
  await dialog.getByRole('button', { name: 'حفظ' }).click();
  await expect(dialog).toBeHidden();
  await edit.click();
  await expect(concurrent).toHaveValue('9');
  await expect(dialog.getByLabel('سبب هذا الإجراء')).toHaveValue('');
});

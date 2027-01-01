import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { fillTenantSignupForm, LANDING_TURNSTILE_DUMMY_TOKEN, mockTurnstile } from '../landing-e2e/helpers';
import { apps } from './apps';
import { signInToPortal } from './sender';

const language = process.env.JOURNEY_LOCALE as 'en' | 'ar';
const arabic = language === 'ar';

test(`only the verified signup owner sees automatic approval (${language})`, async ({ page, context, request }) => {
  const { applicant, sender } = JSON.parse(readFileSync(process.env.JOURNEY_FIXTURE_FILE!, 'utf8'))[language];
  const backend = new URL(process.env.SUPABASE_URL!);
  const connectionString = process.env.DATABASE_URL!;
  if ([backend, new URL(connectionString)].some(url => url.hostname !== '127.0.0.1')) throw new Error('Disposable backend required');
  const intake = new URL('/functions/v1/tenant-signup-intake', backend).href;
  const portal = new URL('/api/tenant-signup-status', apps.portal).href;
  const db: {
    connect(): Promise<void>;
    query<Row = { status: string }>(sql: string, params: string[]): Promise<{ rows: Row[] }>;
    end(): Promise<void>;
  } = new (require('pg').Client)({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000 });

  async function submit(tab: Page) {
    await mockTurnstile(tab, LANDING_TURNSTILE_DUMMY_TOKEN);
    await tab.goto(apps.landing + (arabic ? '/ar/' : '/') + '?motion=off');
    await fillTenantSignupForm(tab, applicant.email);
    await expect(tab.locator('[data-contact-form] input[name="cf-turnstile-response"]')).toHaveValue(LANDING_TURNSTILE_DUMMY_TOKEN);
    const reply = tab.waitForResponse(r => r.url() === intake && r.request().method() === 'POST');
    await tab.locator('[data-tenant-signup-submit]').click();
    const body = await (await reply).json();
    expect(body.status).toBe('pending');
    expect(body.auto_approve).toBe(true);
    expect(typeof body.status_token).toBe('string');
    await expect(tab.locator('[data-tenant-status-badge]')).toHaveText(arabic ? 'قيد المراجعة' : 'Under review');
    await expect(tab.locator('[data-tenant-status-refresh]')).toBeEnabled();
    return { action: 'status', request_id: body.request_id, token: body.status_token };
  }

  await db.connect();
  try {
    const fresh = await submit(page);
    await expect.poll(async () => (await db.query(
      "SELECT status FROM public.tenant_signup_requests WHERE id=$1 AND approved_auth_user_id=$2",
      [fresh.request_id, applicant.id])).rows[0]?.status).toBe('approved');
    const duplicate = await submit(await context.newPage());
    expect(duplicate.request_id).not.toBe(fresh.request_id);
    expect((await db.query("SELECT outcome AS status FROM public.public_tracking_access_events WHERE id=$1 AND action_name='tenant_signup' AND metadata->>'request_id'=$2",
      [duplicate.request_id, fresh.request_id])).rows[0]?.status).toBe('deduped');
    const publicRead = (data: object) => request.post(intake, {
      headers: { origin: apps.landing, apikey: process.env.SUPABASE_ANON_KEY! }, data,
    });
    for (const data of [fresh, duplicate]) {
      const result = await publicRead(data);
      expect(result.status()).toBe(200);
      expect((await result.json()).status).toBe('pending');
    }
    for (const data of [{ ...fresh, token: undefined }, { ...fresh, token: duplicate.token },
      { ...fresh, email: applicant.email }]) expect((await publicRead(data)).status()).toBe(403);
    const check = () => context.request.post(portal, { headers: { origin: apps.landing }, data: fresh });
    expect((await check()).status()).toBe(401);
    const login = await context.newPage();
    await signInToPortal(login, apps.portal, language, sender);
    await expect.poll(async () => (await check()).status()).toBe(200);
    expect((await (await check()).json()).status).toBe('pending');
    // Exhaust the sender's allowance before the owner refreshes through the same Portal server.
    const { rows: [limit] } = await db.query<{ max_requests: number }>(
      "SELECT max_requests FROM public.public_tracking_rate_limit_state_v1(public.tenant_signup_policy_v1(), 'tenant_signup_status', $1)",
      [applicant.id]);
    for (let used = 2; used < limit.max_requests; used++) expect((await check()).status()).toBe(200);
    expect((await check()).status()).toBe(429);
    await login.close();
    await context.clearCookies();
    const popup = context.waitForEvent('page');
    await page.locator('[data-tenant-sign-in]').click();
    const owner = await popup;
    await owner.waitForURL(apps.portal + '/');
    await signInToPortal(owner, apps.portal, language, applicant);
    await expect.poll(async () => (await check()).status()).toBe(200);
    const matched = await context.request.post(portal, { headers: { origin: apps.landing }, data: duplicate });
    expect((await matched.json()).status).toBe('pending');
    const refresh = page.locator('[data-tenant-status-refresh]');
    await refresh.click();
    await expect(page.locator('[data-tenant-status-badge]')).toHaveText(arabic ? 'تمت الموافقة' : 'Approved');
    await expect(page.locator('[data-tenant-link="team"]')).toHaveAttribute('href', apps.portal + '/account/team');
    await expect(page.locator('[data-tenant-activation-actions]')).toBeVisible();
    await db.query("UPDATE public.public_tracking_access_events SET created_at = public.workflow_now() - interval '48 hours' WHERE id=$1 AND action_name='tenant_signup_receipt'",
      [fresh.token.split('.')[0]]);
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(page.locator('[data-tenant-status-badge]')).toBeEmpty();
    await expect(page.locator('[data-tenant-activation-actions]')).toBeHidden();
    expect((await check()).status()).toBe(403);
  } finally {
    await db.end();
  }
});

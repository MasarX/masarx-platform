'use strict';

const { randomUUID } = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { loopback, origin, ports } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const { startJourneyRouteFixture } = require('./journey-route-fixture.cjs');
const { activationChecklistDismissalKey } = require('../../packages/ui/src/onboarding/activation-checklist.ts');

const locale = process.env.SWEEP_LOCALE ?? '';
if (locale !== 'en' && locale !== 'ar') throw new Error('Set SWEEP_LOCALE to en or ar');
const arabic = locale === 'ar';
const portalBell = require('../../packages/config/messages/' + locale + '.json').ui.notificationCenter;
const portalCard = require('../../apps/portal/messages/areas/' + locale + '/home.json').activation;
const consoleArea = (area) => require('../../apps/console-v2/src/lib/seed-raw/i18n/areas/' + locale + '/' + area + '.ts').default[area];
const shell = consoleArea('shell');
const published = '2026-01-05T10:00:00Z';
const readAt = '2026-01-06T10:00:00Z';
let fixture;

test.beforeAll(async () => {
  fixture = await startJourneyRouteFixture();
});
test.afterAll(async () => fixture?.close());

// A release is shared across scopes. The alert identifies the organization whose inbox loaded.
function organization(name, readiness) {
  return { id: randomUUID(), name, alert: randomUUID(), readiness };
}

function homeAccount(org, release) {
  const reads = new Map();
  /** @type {{ org: typeof org, readiness: {p_scope_type: string, p_scope_id: string}[], mutations: string[] }} */
  const state = { org, readiness: [], mutations: [] };
  const inbox = () => {
    const { alert, name } = state.org;
    return [
      {
        ...release, id: 'upgrade:' + release.id, type: 'upgrade', resource_type: 'platform_releases',
        resource_id: release.id, body: release.summary, body_ar: release.summary_ar,
        route_console: '/platform/releases?focus=' + release.id, route_portal: '/releases?focus=' + release.id,
      },
      {
        id: 'ops_alert:' + alert, type: 'ops_alert', resource_type: 'ops_alerts', resource_id: alert,
        title: 'Operations alert', title_ar: 'تنبيه تشغيلي', body: name, body_ar: name,
        route_console: '/platform/alerts?focus=' + alert, route_portal: '/resources/ops_alerts?id=' + alert,
      },
    ].map(row => ({
      ...row, created_at: published, read_at: reads.get(state.org.id)?.has(row.id) ? readAt : null,
    }));
  };
  const account = fixture.session('dispatcher', 'empty', undefined, {
    rpcs: {
      ui_me_v1: (_, identity) => ({
        ...identity, org: { id: state.org.id, name: state.org.name },
        capabilities: [...identity.capabilities, 'workflows.read', 'workflow_runs.read', 'alerts.read'],
      }),
      ui_dashboard_config_v1: () => ({}),
      ui_dashboard_metrics_v1: () => ({ metrics: [{ resource: 'shipments', total: 0 }] }),
      ui_get_onboarding_readiness_v1: (args) => {
        state.readiness.push(args);
        return {
          scope_type: 'tenant', scope_id: state.org.id,
          settings_defaults: { healthy: true },
          ...state.org.readiness,
        };
      },
      ui_list_workflow_bindings_v1: () => ({ items: [], scope_id: state.org.id }),
      ui_list_workflow_events_v1: () => [],
      list_releases_v1: () => ({ releases: [release], total: 1 }),
      mark_releases_seen_v1: () => ({ ok: true, seen_at: readAt }),
      list_notifications_v1: () => {
        const items = inbox();
        return { items, unread_count: items.filter(row => !row.read_at).length };
      },
      mark_notification_read_v1: ({ p_notification_id: id }) => {
        state.mutations.push(id);
        const ids = reads.get(state.org.id) ?? new Set();
        ids.add(id);
        reads.set(state.org.id, ids);
        return { ok: true, notification_id: id };
      },
      mark_all_notifications_read_v1: () => {
        state.mutations.push('all');
        reads.set(state.org.id, new Set(inbox().map(row => row.id)));
        return { ok: true, read_at: readAt };
      },
    },
  });
  return { ...account, state };
}

for (const app of ['portal', 'console-v2']) {
  const portal = app === 'portal';
  const baseURL = origin(ports[app]);
  const home = portal ? '/overview' : '/';
  const card = portal ? portalCard : consoleArea('dashboard').activation;
  const title = portal ? portalBell.title : shell.notifications;
  const markAll = portal ? portalBell.markAllRead : shell.notifs.markAllRead;

  test.describe(() => {
    test.use({ baseURL, locale, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });

    async function journey(context, run) {
      const ready = { status: 'ready', blocking_count: 0 };
      const missing = { status: 'missing', blocking_count: 1 };
      const first = organization('North depot', { workflow_bindings: missing, integration_plugins: ready });
      const second = organization('South depot', {
        workflow_bindings: ready, integration_plugins: missing, label_design: ready,
      });
      const release = {
        id: randomUUID(), version: '1.2.3', title: 'New routing tools', title_ar: 'أدوات التوجيه الجديدة',
        summary: 'Plan stops', summary_ar: 'تخطيط المحطات', published_at: published, changes: [],
      };
      const alice = homeAccount(first, release);
      const bob = homeAccount(first, release);
      let page;

      // Keep the same browser storage when changing users. A tenant change refreshes
      // ui_me for the same signed-in session, as opposed to creating another user.
      async function signIn(account, oldDismissal) {
        await page?.close();
        page = await context.newPage();
        if (oldDismissal) {
          await page.addInitScript(key => localStorage.setItem(key, '1'), oldDismissal);
        }
        if (portal) {
          await context.addCookies([
            { url: baseURL, name: 'masarx-portal-locale', value: locale },
            { url: baseURL, name: 'sb-' + loopback.split('.')[0] + '-auth-token',
              value: 'base64-' + Buffer.from(JSON.stringify(account.session)).toString('base64url') },
          ]);
        } else {
          await page.addInitScript(({ session, lang }) => {
            localStorage.setItem('masarx-console-v2-auth', JSON.stringify(session));
            localStorage.setItem('console-v2.locale', lang);
          }, { session: account.session, lang: locale });
        }
        await openHome(account);
        return page;
      }

      async function openHome(account, org = account.state.org) {
        account.state.org = org;
        account.state.readiness = [];
        const [notifications] = await Promise.all([
          page.waitForResponse(response => response.request().method() === 'POST' &&
            response.url() === origin(ports.fixture) + '/rest/v1/rpc/list_notifications_v1'),
          page.goto(home, { waitUntil: 'domcontentloaded' }),
        ]);
        expect(notifications.status()).toBe(200);
        await expect(page).toHaveURL(baseURL + home);
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await expect(page.locator('html')).toHaveAttribute('dir', arabic ? 'rtl' : 'ltr');
        await expect(portal ? page.getByTestId('portal-app-shell-account-open') : page.locator('.topbar .user-btn')).toBeVisible();
        await expect(portal ? page.getByTestId('portal-dashboard-ready') : page.locator('main .dash-toolbar')).toBeVisible();
        await expect.poll(() => account.state.readiness).toContainEqual({ p_scope_type: 'tenant', p_scope_id: org.id });
        await expect(page.getByTestId(/activation-checklist-error$/)).toHaveCount(0);
      }

      try {
        await run({ signIn, openHome, alice, bob, first, second, release });
      } finally {
        alice.dispose();
        bob.dispose();
      }
    }

    test([app, locale, 'notification deep link and durable single and bulk reads stay scoped'].join(' '), async ({ context }) => {
      await journey(context, async ({ signIn, openHome, alice, bob, first, second, release }) => {
        const releaseTitle = arabic ? release.title_ar : release.title;
        expect(markAll).toEqual(expect.any(String));
        const mark = page => page.getByRole('button', { name: markAll, exact: true });
        async function inbox(page, org, count) {
          const trigger = portal ? page.getByRole('button', { name: new RegExp('^' + title) }) : page.locator('#notifs-trigger');
          if (portal && count) await expect(trigger).toHaveText(String(count));
          await trigger.click();
          const upgrade = page.getByRole('button').filter({ hasText: releaseTitle });
          const alert = page.getByRole('button').filter({ hasText: org.name });
          await expect(upgrade).toBeVisible();
          await expect(alert).toBeVisible();
          await expect(page.getByRole('button').filter({ hasText: org === first ? second.name : first.name })).toHaveCount(0);
          if (portal) {
            await expect(trigger).toHaveText(count ? String(count) : '');
          } else {
            await expect(trigger.locator('.bell-dot')).toHaveCount(count ? 1 : 0);
          }
          const unread = portal ? /bg-ui-accent\/5/ : /is-unread/;
          if (count === 2) await expect(upgrade).toHaveClass(unread);
          else await expect(upgrade).not.toHaveClass(unread);
          if (count) {
            await expect(alert).toHaveClass(unread);
            await expect(mark(page)).toBeVisible();
          } else {
            await expect(alert).not.toHaveClass(unread);
            await expect(mark(page)).toHaveCount(0);
          }
          return upgrade;
        }

        const page = await signIn(alice);
        const item = await inbox(page, first, 2);
        await item.click();
        const path = portal ? '/releases' : '/platform/releases';
        await expect(page).toHaveURL(baseURL + path + '?focus=' + release.id);
        await expect(page.getByTestId(portal ? 'portal-release' : 'release-' + release.id)).toContainText(releaseTitle);
        await expect.poll(() => alice.state.mutations).toEqual(['upgrade:' + release.id]);
        await openHome(alice);
        await inbox(page, first, 1);
        await mark(page).click();
        await expect(mark(page)).toHaveCount(0);
        expect(alice.state.mutations).toEqual(['upgrade:' + release.id, 'all']);
        await openHome(alice);
        await inbox(page, first, 0);
        await openHome(alice, second);
        await inbox(page, second, 2);
        await openHome(alice, first);
        await inbox(page, first, 0);
        await inbox(await signIn(bob), first, 2);
      });
    });

    test([app, locale, 'only incomplete steps link out and dismissal follows user, organization and version'].join(' '), async ({ context }) => {
      await journey(context, async ({ signIn, openHome, alice, bob, first, second }) => {
        const checklist = page => page.getByTestId(portal ? 'portal-activation-checklist' : 'activation-checklist');
        const current = activationChecklistDismissalKey(alice.session.user.id, first.id);
        const previous = activationChecklistDismissalKey(alice.session.user.id, first.id, 'previous');
        const page = await signIn(alice, previous);
        const panel = checklist(page);
        await expect(panel.getByRole('heading', { name: card.title })).toBeVisible();
        async function checkSteps(keys, pending) {
          const progress = card.progress.replace('{done}', String(keys.length - 1)).replace('{total}', String(keys.length));
          await expect(panel).toContainText(progress);
          const steps = panel.getByRole('listitem');
          await expect(steps).toHaveCount(keys.length);
          for (const key of keys) {
            const step = steps.filter({ hasText: card.steps[key] });
            await expect(step).toBeVisible();
            await expect(step.getByRole(portal ? 'link' : 'button')).toHaveCount(key === pending ? 1 : 0);
          }
          return steps.filter({ hasText: card.steps[pending] }).getByRole(portal ? 'link' : 'button');
        }
        const workflows = await checkSteps(['settings', 'workflows', 'connections'], 'workflows');
        await workflows.click();
        await expect(page).toHaveURL(baseURL + '/workflows/bindings');
        await expect(page.getByTestId(portal ? 'portal-workflow-bindings-ready' : 'wf-bindings-tabs')).toBeVisible();
        await openHome(alice);
        await panel.getByRole('button', { name: card.hide, exact: true }).click();
        await expect(panel).toHaveCount(0);
        expect(await page.evaluate(key => localStorage.getItem(key), current)).toBe('1');
        await openHome(alice);
        await expect(panel).toHaveCount(0);
        await openHome(alice, second);
        await checkSteps(['settings', 'workflows', 'connections', 'labels'], 'connections');
        await openHome(alice, first);
        await expect(panel).toHaveCount(0);
        await expect(checklist(await signIn(bob))).toBeVisible();
      });
    });
  });
}

import en from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/en/insights-audit-reporting';
import ar from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/ar/insights-audit-reporting';

const ACTIONS = [
  'billing_plan_published',
  'billing_entitlement_changed',
  'billing_subscription_changed',
  'billing_subscription_event_created',
  'billing_subscription_event_changed',
  'billing_subscription_event_deleted',
  'billing_credit_changed',
  'billing_payment_changed',
  'developer_api_key_created',
  'developer_api_key_rotated',
  'developer_api_key_revoked',
  'integrations_oauth_connection_activated',
  'integrations_plugin_activated',
] as const;

describe('AUD-03 audit action copy', () => {
  it('provides English and Arabic labels for every structured action', () => {
    for (const action of ACTIONS) {
      expect(en.insightsAudit.event[action]).toEqual(expect.any(String));
      expect(ar.insightsAudit.event[action]).toEqual(expect.any(String));
      expect(ar.insightsAudit.event[action]).toMatch(/[\u0600-\u06FF]/);
    }
  });

  it('keeps the Arabic catalog shape identical to the English catalog', () => {
    expect(Object.keys(ar.insightsAudit.event).sort()).toEqual(Object.keys(en.insightsAudit.event).sort());
  });
});

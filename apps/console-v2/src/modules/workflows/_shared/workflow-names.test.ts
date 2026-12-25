import { beforeAll, describe, expect, it } from 'vitest';
import { englishT, loadConsoleCatalog, translateCatalog, type Translate } from '@/lib/i18n-catalog';
import { businessActionName, businessStageName, workflowName } from './workflow-names';

let arabicT: Translate;
beforeAll(async () => {
  const [, arabic] = await Promise.all([loadConsoleCatalog('en'), loadConsoleCatalog('ar')]);
  arabicT = (path, fallback) => translateCatalog(arabic, path, fallback);
});

describe('workflow names', () => {
  it('turns saved codes into words and leaves typed names alone', () => {
    const name = (value: unknown) => workflowName(value, englishT, 'en');
    expect(name('workflow_binding.tenant_signup.review_requested.global.v1')).toBe(
      'Tenant Signup - Review Requested',
    );
    expect(name('route_plan_apply_v1')).toBe('Apply a route plan');
    expect(name('route_plan_apply_v3')).toBe('Apply a route plan, version 3');
    expect(name('Late delivery follow-up')).toBe('Late delivery follow-up');
    expect(name('')).toBe('—');
  });

  it('never shows the id a copy or an unnamed workflow carries', () => {
    const id = '3f0c1a2b-0000-4000-8000-00000000000a';
    expect(workflowName(`route_plan_apply_v1__tenant__${id.replaceAll('-', '')}`, englishT, 'en')).toBe(
      'Apply a route plan',
    );
    expect(workflowName(id, englishT, 'en')).toBe('Workflow without a name');
  });

  it('has no English words in Arabic, even for an event the catalog does not know', () => {
    const latin = /[A-Za-z]/;
    expect(
      workflowName('workflow_binding.tenant_signup.review_requested.global.v1', arabicT, 'ar'),
    ).not.toMatch(latin);
    expect(businessActionName('brand_new_event', arabicT, 'ar', 'Brand new event')).not.toMatch(latin);
    expect(businessStageName('brand_new_step', arabicT, 'ar', 'Brand new step')).not.toMatch(latin);
  });
});

import { describe, expect, it } from 'vitest';
import {
  ACTIVATION_CHECKLIST_VERSION,
  activationChecklistDismissalKey,
  activationChecklistItems,
} from '../../../../packages/ui/src/onboarding/activation-checklist';
import type { UiOnboardingReadiness } from '@masarx/api';

const readiness = (overrides: Partial<UiOnboardingReadiness> = {}): UiOnboardingReadiness => ({
  scope_type: 'tenant',
  scope_id: 'org-a',
  healthy: false,
  settings_defaults: { healthy: true },
  workflow_bindings: { status: 'pending', required_count: 1, present_count: 0 },
  integration_plugins: { healthy: false, blocking_count: 1 },
  ...overrides,
});

describe('activation checklist model', () => {
  it('maps server readiness states to actionable steps and omits unavailable optional labels', () => {
    expect(activationChecklistItems(readiness())).toEqual([
      { key: 'settings', completed: true },
      { key: 'workflows', completed: false },
      { key: 'connections', completed: false },
    ]);
    expect(activationChecklistItems(readiness({ label_design: { healthy: true } }))).toContainEqual({
      key: 'labels',
      completed: true,
    });
  });

  it('isolates dismissal keys by user, organization, and checklist version', () => {
    const first = activationChecklistDismissalKey('user-a', 'org-a');
    expect(first).toBe(`masarx_activation_checklist:${ACTIVATION_CHECKLIST_VERSION}:user-a:org-a`);
    expect(activationChecklistDismissalKey('user-b', 'org-a')).not.toBe(first);
    expect(activationChecklistDismissalKey('user-a', 'org-b')).not.toBe(first);
    expect(activationChecklistDismissalKey('user-a', 'org-a', 'activation-v2')).not.toBe(first);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  clearExternalIntakeSourceToken,
  consumeExternalIntakeSourceToken,
  peekExternalIntakeSourceToken,
  pruneExternalIntakeSourceTokensForOwner,
  stashExternalIntakeSourceToken,
} from './external-intake-token-handoff';

const OWNER_A = { user_id: 'user_a', organization_id: 'org_a' };
const OWNER_B = { user_id: 'user_b', organization_id: 'org_a' };
const OWNER_A_ORG_B = { user_id: 'user_a', organization_id: 'org_b' };

describe('external intake token handoff', () => {
  afterEach(() => {
    sessionStorage.clear();
  });

  it('stores a source token with its owner for one target and consumes it once', () => {
    expect(
      stashExternalIntakeSourceToken('api-gateway', {
        token: ' source-token ',
        source_id: 'whs_123',
        source_name: 'API source',
        ...OWNER_A,
      }),
    ).toBe(true);

    expect(consumeExternalIntakeSourceToken('webhook-tester', OWNER_A)).toBeNull();
    expect(consumeExternalIntakeSourceToken('api-gateway', OWNER_A)).toMatchObject({
      token: 'source-token',
      source_id: 'whs_123',
      source_name: 'API source',
      ...OWNER_A,
    });
    expect(consumeExternalIntakeSourceToken('api-gateway', OWNER_A)).toBeNull();
  });

  it('supports render-safe peek before explicit clear for the matching owner', () => {
    expect(
      stashExternalIntakeSourceToken('api-gateway', {
        token: ' source-token ',
        source_id: 'whs_123',
        source_name: 'API source',
        ...OWNER_A,
      }),
    ).toBe(true);

    expect(peekExternalIntakeSourceToken('api-gateway', OWNER_A)).toMatchObject({
      token: 'source-token',
      source_id: 'whs_123',
      source_name: 'API source',
      ...OWNER_A,
    });
    expect(peekExternalIntakeSourceToken('api-gateway', OWNER_A)).toMatchObject({
      token: 'source-token',
    });

    clearExternalIntakeSourceToken('api-gateway');
    expect(peekExternalIntakeSourceToken('api-gateway', OWNER_A)).toBeNull();
  });

  it('rejects stale, empty, or unowned handoffs', () => {
    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: '',
        source_id: 'whs_empty',
        ...OWNER_A,
      }),
    ).toBe(false);

    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'source-token',
        source_id: 'whs_no_owner',
        user_id: '',
        organization_id: 'org_a',
      }),
    ).toBe(false);
    expect(sessionStorage.length).toBe(0);

    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'source-token',
        source_id: 'whs_no_org',
        user_id: 'user_a',
        organization_id: '   ',
      }),
    ).toBe(false);
    expect(sessionStorage.length).toBe(0);

    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'source-token',
        source_id: 'whs_stale',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(
      consumeExternalIntakeSourceToken('webhook-tester', OWNER_A, Date.now() + 11 * 60 * 1000),
    ).toBeNull();
  });

  it('clears cached handoffs when a later stash has no token', () => {
    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'source-token',
        source_id: 'whs_stale',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(sessionStorage.length).toBe(1);

    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: '   ',
        source_id: 'whs_empty',
        ...OWNER_A,
      }),
    ).toBe(false);
    expect(peekExternalIntakeSourceToken('webhook-tester', OWNER_A)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('clears stale handoffs on peek so expired source tokens are not retained', () => {
    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'source-token',
        source_id: 'whs_stale',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(sessionStorage.length).toBe(1);

    expect(
      peekExternalIntakeSourceToken('webhook-tester', OWNER_A, Date.now() + 11 * 60 * 1000),
    ).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('refuses and deletes handoff tokens when user_id or organization_id does not match', () => {
    expect(
      stashExternalIntakeSourceToken('api-gateway', {
        token: 'secret-token-a',
        source_id: 'whs_a',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(peekExternalIntakeSourceToken('api-gateway', OWNER_B)).toBeNull();
    expect(sessionStorage.length).toBe(0);

    expect(
      stashExternalIntakeSourceToken('webhook-tester', {
        token: 'secret-token-a',
        source_id: 'whs_a',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(peekExternalIntakeSourceToken('webhook-tester', OWNER_A_ORG_B)).toBeNull();
    expect(sessionStorage.length).toBe(0);

    expect(
      stashExternalIntakeSourceToken('api-gateway', {
        token: 'secret-token-a',
        source_id: 'whs_a',
        ...OWNER_A,
      }),
    ).toBe(true);
    expect(consumeExternalIntakeSourceToken('api-gateway', OWNER_B)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('refuses and deletes legacy unowned handoff payloads in sessionStorage', () => {
    sessionStorage.setItem(
      'masarx.external-intake.source-token-handoff.v1.webhook-tester',
      JSON.stringify({
        token: 'legacy-unowned-token',
        source_id: 'whs_legacy',
        created_at: Date.now(),
      }),
    );

    expect(peekExternalIntakeSourceToken('webhook-tester', OWNER_A)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('prunes only handoff tokens that do not belong to the active owner', () => {
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'token-for-a',
      source_id: 'whs_a',
      ...OWNER_A,
    });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'token-for-b',
      source_id: 'whs_b',
      ...OWNER_B,
    });

    pruneExternalIntakeSourceTokensForOwner(OWNER_A);

    expect(peekExternalIntakeSourceToken('api-gateway', OWNER_A)).toMatchObject({
      token: 'token-for-a',
      ...OWNER_A,
    });
    expect(sessionStorage.getItem('masarx.external-intake.source-token-handoff.v1.webhook-tester')).toBeNull();
  });
});

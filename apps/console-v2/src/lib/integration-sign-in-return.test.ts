import { beforeEach, describe, expect, it } from 'vitest';
import { captureProviderReturn, SIGN_IN_RETURN_PATH, takeProviderReturn } from './integration-sign-in-return';

const visit = (address: string) => {
  window.history.replaceState(null, '', address);
  captureProviderReturn();
};

describe('provider sign-in return', () => {
  beforeEach(() => {
    takeProviderReturn();
  });

  it('takes the code out of the address and hands it over once', () => {
    visit(`${SIGN_IN_RETURN_PATH}?state=one&code=two`);
    expect(window.location.pathname + window.location.search).toBe(SIGN_IN_RETURN_PATH);
    expect(takeProviderReturn()).toEqual({ state: 'one', code: 'two' });
    expect(takeProviderReturn()).toBeNull();
  });

  it('reports a refusal without the provider text', () => {
    visit(`${SIGN_IN_RETURN_PATH}?state=one&error=access_denied&error_description=private`);
    expect(window.location.search).toBe('');
    expect(takeProviderReturn()).toEqual({ state: 'one' });
  });

  it.each(['?code=two', '?state=one', '?state=one&state=three&code=two', '?state=one&code=two&code=three'])(
    'drops an incomplete or repeated return %s',
    (search) => {
      visit(SIGN_IN_RETURN_PATH + search);
      expect(window.location.search).toBe('');
      expect(takeProviderReturn()).toBeNull();
    },
  );

  it('leaves the Console sign-in address alone', () => {
    visit('/auth/callback?code=console');
    expect(window.location.search).toBe('?code=console');
    expect(takeProviderReturn()).toBeNull();
  });
});

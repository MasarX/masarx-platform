import * as React from 'react';
import { screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import { createUiServerClient } from '@masarx/api/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { MarketplaceContractRoomPage } from '../../packages/ui/src/marketplace-contract-room-page';
import { MarketplaceRequestWorkspacePage } from '../../packages/ui/src/marketplace-request-workspace-page';
import { MarketplaceProviderWorkboardPage } from '../../packages/ui/src/marketplace-provider-workboard-page';
import { renderWithIntl } from './test-utils';

// #1527: a refused marketplace reply shows translated copy, an opaque reference and a way back,
// never the server's own message or code. On origin/main each state printed error.message or error.code.

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: { common: Tree; marketplace: Record<'contractRoom' | 'requestWorkspace' | 'providerWorkboard', Tree> } };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('@masarx/auth/server', () => ({ createServerReachableFetch: jest.fn(), getVerifiedAccessToken: jest.fn() }));

// Pages render a stub that records each action form's props, so the server actions can be called directly.
const actionForms: Array<Record<string, unknown>> = [];
jest.mock('../../packages/ui/src/marketplace-action-form', () => ({
  MarketplaceActionForm: (props: Record<string, unknown>) => {
    actionForms.push(props);
    return null;
  },
}));

const RAW_MESSAGE = 'Synthetic backend detail for row 42';
const RAW_CODE = 'SYNTHETIC_INTERNAL_CODE';
const REFERENCE = '0f8fad5b-d9cb-469f-a165-70867728950e';
const refused = { ok: false, error: { message: RAW_MESSAGE, code: RAW_CODE, correlation_id: REFERENCE } };

const client = {
  marketplaceContractRoom: jest.fn(),
  marketplaceOpenDispute: jest.fn(),
  marketplaceSettlementFinalize: jest.fn(),
  marketplaceSettlementReverse: jest.fn(),
  marketplaceRequestWorkspace: jest.fn(),
  marketplaceRequestRelease: jest.fn(),
  marketplaceOfferCounter: jest.fn(),
  marketplaceAwardOffer: jest.fn(),
  marketplaceProviderWorkboard: jest.fn(),
  marketplaceAvailabilityUpsert: jest.fn(),
  marketplaceSubmitOffer: jest.fn(),
  marketplaceRespondToAward: jest.fn(),
  marketplaceCompleteWorkPackage: jest.fn(),
  listLookupValues: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  actionForms.length = 0;
  (createUiServerClient as jest.Mock).mockReturnValue(client);
  client.listLookupValues.mockImplementation(async (category: string) => {
    const value = { currency: 'SAR', service_level: 'standard', marketplace_rate_basis: 'route' }[category];
    return value ? [{ value, label: value, is_default: true }] : [];
  });
});

const locales = [
  { name: 'English', locale: 'en', catalog: en, messages: undefined },
  { name: 'Arabic', locale: 'ar', catalog: ar, messages: arMessages },
] as const;

async function inLocale(locale: string, run: () => Promise<void>) {
  const original = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = original;
  }
}

const text = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;
type Action = (state: unknown, data: FormData) => Promise<unknown>;
const formData = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};
const formById = (id: string) => actionForms.find((props) => props.testIdPrefix === id)?.action as Action;

describe.each(locales)('$name marketplace server errors', ({ locale, catalog, messages }) => {
  const cr = catalog.ui.marketplace.contractRoom;
  const rw = catalog.ui.marketplace.requestWorkspace;
  const pw = catalog.ui.marketplace.providerWorkboard;
  const render = (ui: React.ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });
  // The shared formatter isolates the reference inside Arabic text.
  const reference = text(catalog.ui.common, 'errorReference')
    .replace('{id}', locale === 'ar' ? `⁦${REFERENCE}⁩` : REFERENCE);
  const failure = (tree: Tree, key: string) => ({ status: 'error', message: `${text(tree, key)} ${reference}` });

  function expectSafeUnavailable(container: HTMLElement, tree: Tree, href: string) {
    expect(container.textContent).toContain(text(tree, 'unavailable.fallback'));
    expect(container.textContent).toContain(REFERENCE);
    expect(container.textContent).not.toContain(RAW_MESSAGE);
    expect(container.textContent).not.toContain(RAW_CODE);
    expect(screen.getByRole('link', { name: text(tree, 'unavailable.back') })).toHaveAttribute('href', href);
  }

  test('contract room unavailable state and actions hide the server text', () => inLocale(locale, async () => {
    const props = { appBasePath: '/portal', contractId: 'contract-1', contractsHref: '/portal/marketplace/contracts', testIdPrefix: 'cr' };
    client.marketplaceContractRoom.mockResolvedValue(refused);
    const unavailable = render(await MarketplaceContractRoomPage(props));
    expectSafeUnavailable(unavailable.container, cr, props.contractsHref);
    unavailable.unmount();

    client.marketplaceContractRoom.mockResolvedValue({
      ok: true, contract: { id: 'contract-1' }, request: { title: 'Request A' }, work_packages: [{ id: 'wp-1' }],
    });
    render(await MarketplaceContractRoomPage(props)).unmount();
    const data = formData({ work_package_id: 'wp-1' });
    for (const [rpc, id, key] of [
      [client.marketplaceOpenDispute, 'cr-dispute', 'disputes.failed'],
      [client.marketplaceSettlementFinalize, 'cr-finalize-wp-1', 'finalize.failed'],
      [client.marketplaceSettlementReverse, 'cr-reverse-wp-1', 'reverse.failed'],
    ] as const) {
      rpc.mockResolvedValueOnce(refused);
      await expect(formById(id)({ status: 'idle' }, data)).resolves.toEqual(failure(cr, key));
    }
  }));

  test('request workspace unavailable state and actions hide the server text', () => inLocale(locale, async () => {
    const props = { appBasePath: '/portal', requestsHref: '/portal/marketplace/requests', requestId: 'request-1', testIdPrefix: 'ws' };
    client.marketplaceRequestWorkspace.mockResolvedValue(refused);
    const unavailable = render(await MarketplaceRequestWorkspacePage(props));
    expectSafeUnavailable(unavailable.container, rw, props.requestsHref);
    unavailable.unmount();

    client.marketplaceRequestWorkspace.mockResolvedValue({
      ok: true, request: { id: 'request-1', title: 'Request A' }, offers: [{ id: 'offer-1' }],
    });
    render(await MarketplaceRequestWorkspacePage(props)).unmount();
    const [release, counter, award] = actionForms.map((form) => form.action as Action);
    const data = formData({ release_state: 'public', offer_id: 'offer-1' });
    for (const [rpc, action, key] of [
      [client.marketplaceRequestRelease, release, 'release.failed'],
      [client.marketplaceOfferCounter, counter, 'counter.failed'],
      [client.marketplaceAwardOffer, award, 'award.failed'],
    ] as const) {
      rpc.mockResolvedValueOnce(refused);
      await expect(action({ status: 'idle' }, data)).resolves.toEqual(failure(rw, key));
    }
  }));

  test('provider workboard actions hide the server text', () => inLocale(locale, async () => {
    client.marketplaceProviderWorkboard.mockResolvedValue({
      visible_requests: [{ id: 'request-1', status: 'code_a' }],
      awards: [{ id: 'award-1', status: 'code_b' }],
      contracts: [{ id: 'contract-1', status: 'code_c' }],
      work_packages: [{ id: 'wp-1', status: 'code_d' }],
    });
    render(await MarketplaceProviderWorkboardPage({ appBasePath: '/portal', baseHref: '/portal/marketplace/provider', testIdPrefix: 'pw' })).unmount();
    for (const [rpc, id, fields, key] of [
      [client.marketplaceAvailabilityUpsert, 'pw-availability', {}, 'errors.availabilityFailed'],
      [client.marketplaceSubmitOffer, 'pw-offer-request-1',
        { pricing_amount: '10', pricing_currency: 'SAR', rate_basis: 'route', service_level: 'standard' }, 'errors.offerFailed'],
      [client.marketplaceRespondToAward, 'pw-award-accept-award-1', { award_id: 'award-1' }, 'errors.awardResponseFailed'],
      [client.marketplaceCompleteWorkPackage, 'pw-complete-wp-1', { proof_quality: '5', feedback_score: '5' }, 'errors.completionFailed'],
    ] as const) {
      rpc.mockResolvedValueOnce(refused);
      await expect(formById(id)({ status: 'idle' }, formData(fields))).resolves.toEqual(failure(pw, key));
    }
  }));
});

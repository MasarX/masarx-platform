import * as React from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import { createUiServerClient } from '@masarx/api/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { MarketplaceProviderWorkboardPage } from '../../packages/ui/src/marketplace-provider-workboard-page';
import { MarketplaceContractRoomPage } from '../../packages/ui/src/marketplace-contract-room-page';
import { MarketplaceParticipantReviewForm } from '../../packages/ui/src/marketplace-participant-review-form';
import { ManualReviewResolveForm } from '../../packages/ui/src/manual-review-resolve-form';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Ns = 'providerWorkboard' | 'contractRoom' | 'actionForm' | 'participantReview' | 'requestWorkspace';
type Catalog = { ui: { marketplace: Record<Ns, Tree>; manualReview: { form: Tree } } };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

let formState: { status: 'idle' | 'error' | 'success'; message?: string } = { status: 'idle' };
let mockPending = false;
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return { ...actual, useActionState: () => [formState, '/submit', mockPending] };
});
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('../../packages/ui/src/reporting', () => ({
  ...jest.requireActual('../../packages/ui/src/reporting'),
  reportUiEvent: jest.fn(),
}));
const mockToast = jest.fn();
jest.mock('../../packages/ui/src/use-toast', () => ({
  ...jest.requireActual('../../packages/ui/src/use-toast'),
  useToast: () => ({ toast: mockToast }),
}));
let mockUnsavedWarning = '';
jest.mock('../../packages/ui/src/use-unsaved-changes', () => ({
  useUnsavedChangesGuard: ({ warningMessage }: { warningMessage: string }) => {
    mockUnsavedWarning = warningMessage;
  },
}));

// Pages render a stub that records its props; the action form itself is tested through requireActual.
const actionForms: Array<Record<string, unknown>> = [];
jest.mock('../../packages/ui/src/marketplace-action-form', () => ({
  MarketplaceActionForm: (props: Record<string, unknown>) => {
    actionForms.push(props);
    return null;
  },
}));
const { MarketplaceActionForm } = jest.requireActual('../../packages/ui/src/marketplace-action-form');

const client = {
  marketplaceProviderWorkboard: jest.fn(),
  listLookupValues: jest.fn(),
  marketplaceAvailabilityUpsert: jest.fn(),
  marketplaceSubmitOffer: jest.fn(),
  marketplaceRespondToAward: jest.fn(),
  marketplaceCompleteWorkPackage: jest.fn(),
  marketplaceContractRoom: jest.fn(),
  marketplaceOpenDispute: jest.fn(),
  marketplaceSettlementFinalize: jest.fn(),
  marketplaceSettlementReverse: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  formState = { status: 'idle' };
  mockPending = false;
  actionForms.length = 0;
  (createUiServerClient as jest.Mock).mockReturnValue(client);
  client.listLookupValues.mockResolvedValue([]);
});

const locales = [
  { name: 'English', locale: 'en', catalog: en, messages: undefined },
  { name: 'Arabic', locale: 'ar', catalog: ar, messages: arMessages },
] as const;
type Locale = (typeof locales)[number];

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

const leaves = (tree: Tree): string[] =>
  Object.values(tree).flatMap((value) => (typeof value === 'string' ? [value] : leaves(value)));
const text = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;

// No English text of the namespace (not the same in both catalogs) may show in Arabic.
function expectNoEnglish(container: HTMLElement, ns: Ns) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  const same = new Set(leaves(ar.ui.marketplace[ns]));
  const english = leaves(en.ui.marketplace[ns]).filter((value) => !same.has(value));
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

type Action = (state: unknown, data: FormData) => Promise<unknown>;
const formById = (id: string) => actionForms.find((props) => props.testIdPrefix === id) as Record<string, unknown>;
const labelsOf = (id: string) => (formById(id).fields as Array<{ label?: string }>).map((field) => field.label).filter(Boolean);
const formData = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};

// Each RPC: a refused result and a thrown call give the failure text, an accepted result the success text.
async function expectRpcMessages(rpc: jest.Mock, action: Action, data: FormData, failed: string, done: string) {
  rpc.mockResolvedValueOnce({ ok: false });
  await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'error', message: failed });
  rpc.mockRejectedValueOnce(new Error('network'));
  await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'error', message: expect.stringContaining(failed) });
  rpc.mockResolvedValueOnce({ ok: true });
  await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'success', message: done });
}

const lookups: Record<string, Array<{ value: string; label: string; is_default?: boolean }>> = Object.fromEntries(
  [['currency', 'SAR'], ['service_level', 'standard'], ['marketplace_rate_basis', 'route']].map(([category, value]) => [category, [{ value, label: value, is_default: true }]]));

describe.each(locales)('$name marketplace provider and contracts', ({ locale, catalog, messages }: Locale) => {
  const pw = catalog.ui.marketplace.providerWorkboard;
  const cr = catalog.ui.marketplace.contractRoom;
  const af = catalog.ui.marketplace.actionForm;
  const rv = catalog.ui.marketplace.participantReview;
  const mr = catalog.ui.manualReview.form;
  const rw = catalog.ui.marketplace.requestWorkspace;
  const render = (ui: React.ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });
  const workboardProps = { appBasePath: '/portal', baseHref: '/portal/marketplace/provider', testIdPrefix: 'pw' };
  const workboard = {
    participant_profile: {},
    // Badges show status codes through labelFromKey; synthetic codes keep them clear of catalog words.
    visible_requests: [{ id: 'request-1', status: 'code_a' }],
    awards: [{ id: 'award-1', status: 'code_b' }],
    contracts: [{ id: 'contract-1', status: 'code_c' }],
    work_packages: [{ id: 'wp-1', status: 'code_d' }],
    availability_windows: [],
  };

  test('provider workboard text comes from the catalog', () => inLocale(locale, async () => {
    client.marketplaceProviderWorkboard.mockResolvedValue(workboard);
    const view = render(await MarketplaceProviderWorkboardPage(workboardProps));
    for (const key of ['title', 'description', 'availability.title', 'availability.empty', 'requests.title',
      'awards.title', 'awards.noReason', 'work.title']) {
      expect(view.container.textContent).toContain(text(pw, key));
    }
    for (const key of ['noSummary', 'contracts.open']) {
      expect(view.container.textContent).toContain(text(rw, key));
    }
    expect(formById('pw-availability')).toMatchObject({
      submitLabel: text(pw, 'availability.submit'),
      fields: [{ label: text(pw, 'fields.startsAt') }, { label: text(pw, 'fields.endsAt') },
        { label: text(pw, 'fields.status'), options: [{ label: text(pw, 'availability.statusAvailable') },
          { label: text(pw, 'availability.statusUnavailable') }, { label: text(pw, 'availability.statusReserved') }] },
        { label: text(pw, 'fields.capacityJson') }],
    });
    expect(formById('pw-offer-request-1')).toMatchObject({ submitLabel: text(pw, 'requests.submitOffer'),
      // Without lookups, main renders the hidden request id, the message and the two JSON fallbacks.
      fields: [{ name: 'request_id', kind: 'hidden' },
        { name: 'message', label: text(pw, 'fields.message'), placeholder: text(pw, 'fields.messagePlaceholder') },
        { name: 'terms_json', label: text(pw, 'fields.termsJson') }, { name: 'pricing_json', label: text(pw, 'fields.pricingJson') }] });
    expect(labelsOf('pw-offer-request-1')).toEqual([text(pw, 'fields.message'), text(pw, 'fields.termsJson'), text(pw, 'fields.pricingJson')]);
    expect(formById('pw-award-accept-award-1').submitLabel).toBe(text(pw, 'awards.accept'));
    expect(formById('pw-award-reject-award-1').submitLabel).toBe(text(pw, 'awards.reject'));
    expect(formById('pw-complete-wp-1').submitLabel).toBe(text(pw, 'work.markComplete'));
    expect(labelsOf('pw-complete-wp-1')).toEqual([text(pw, 'fields.proofJson')]);
    if (locale === 'ar') expectNoEnglish(view.container, 'providerWorkboard');
    view.unmount();

    actionForms.length = 0;
    client.listLookupValues.mockImplementation(async (category: string) => lookups[category] ?? []);
    render(await MarketplaceProviderWorkboardPage(workboardProps)).unmount();
    expect(labelsOf('pw-offer-request-1')).toEqual(['message', 'amount', 'currency', 'rateBasis', 'serviceLevel',
      'proofRequirements', 'termsNotes'].map((key) => text(pw, `fields.${key}`)));
    expect(labelsOf('pw-complete-wp-1')).toEqual(['proofRequirements', 'proofQuality', 'feedbackScore', 'completionNotes']
      .map((key) => text(pw, `fields.${key}`)));

    client.marketplaceProviderWorkboard.mockResolvedValue({});
    const empty = render(await MarketplaceProviderWorkboardPage(workboardProps));
    for (const key of ['requests.empty', 'awards.empty', 'work.noContracts', 'work.noWorkPackages']) {
      expect(empty.container.textContent).toContain(text(pw, key));
    }
    if (locale === 'ar') expectNoEnglish(empty.container, 'providerWorkboard');
    empty.unmount();
  }));

  test('an offer starts in the currency the organization set, or in none', () => inLocale(locale, async () => {
    client.marketplaceProviderWorkboard.mockResolvedValue(workboard);
    const settingValue = jest.fn().mockResolvedValueOnce({ iso_code: 'AED' }).mockRejectedValueOnce(new Error('denied'));
    Object.assign(client, { settingValue });
    try {
      for (const currency of ['AED', '']) {
        actionForms.length = 0;
        render(await MarketplaceProviderWorkboardPage(workboardProps)).unmount();
        const pricing = formById('pw-offer-request-1').fields.find((field) => field.name === 'pricing_json');
        expect(JSON.parse(String(pricing?.defaultValue))).toEqual({ amount: 0, currency });
      }
      expect(settingValue).toHaveBeenCalledWith('tenant_currency');
    } finally {
      Reflect.deleteProperty(client, 'settingValue');
    }
  }));

  test('provider workboard action messages come from the catalog', () => inLocale(locale, async () => {
    client.marketplaceProviderWorkboard.mockResolvedValue(workboard);
    client.listLookupValues.mockImplementation(async (category: string) => lookups[category] ?? []);
    render(await MarketplaceProviderWorkboardPage(workboardProps)).unmount();
    const action = (id: string) => formById(id).action as Action;
    const error = (key: string) => ({ status: 'error', message: text(pw, key) });

    await expectRpcMessages(client.marketplaceAvailabilityUpsert, action('pw-availability'), formData({}),
      text(pw, 'errors.availabilityFailed'), text(pw, 'success.availabilitySaved'));

    const offer = action('pw-offer-request-1');
    const validOffer = { pricing_amount: '10', pricing_currency: 'SAR', rate_basis: 'route', service_level: 'standard' };
    await expect(offer({ status: 'idle' }, formData({ ...validOffer, pricing_amount: '-1' }))).resolves.toEqual(error('errors.invalidPrice'));
    await expect(offer({ status: 'idle' }, formData({ ...validOffer, pricing_currency: 'XXX' }))).resolves.toEqual(error('errors.invalidLookups'));
    await expectRpcMessages(client.marketplaceSubmitOffer, offer, formData(validOffer),
      text(pw, 'errors.offerFailed'), text(pw, 'success.offerSubmitted'));

    await expectRpcMessages(client.marketplaceRespondToAward, action('pw-award-accept-award-1'), formData({ award_id: 'award-1' }),
      text(pw, 'errors.awardResponseFailed'), text(pw, 'success.awardRecorded'));

    const complete = action('pw-complete-wp-1');
    await expect(complete({ status: 'idle' }, formData({ proof_quality: '6', feedback_score: '5' }))).resolves.toEqual(error('errors.proofQualityMax'));
    await expect(complete({ status: 'idle' }, formData({ proof_quality: '0', feedback_score: '5' }))).resolves.toEqual(error('errors.proofQualityRange'));
    await expect(complete({ status: 'idle' }, formData({ proof_quality: '5', feedback_score: '0' }))).resolves.toEqual(error('errors.feedbackRange'));
    await expectRpcMessages(client.marketplaceCompleteWorkPackage, complete, formData({ proof_quality: '5', feedback_score: '5' }),
      text(pw, 'errors.completionFailed'), text(pw, 'success.completionRecorded'));
  }));

  const roomProps = { appBasePath: '/portal', contractId: 'contract-1', contractsHref: '/portal/marketplace/contracts', testIdPrefix: 'cr' };
  const room = {
    ok: true,
    contract: { id: 'contract-1' },
    request: { title: 'Request A' },
    work_packages: [{ id: 'wp-1' }],
    disputes: [{ id: 'dispute-1' }],
    settlements: [{ id: 'settlement-1' }],
    finance_events: [],
  };

  test('contract room text comes from the catalog', () => inLocale(locale, async () => {
    client.marketplaceContractRoom.mockResolvedValue(room);
    const view = render(await MarketplaceContractRoomPage(roomProps));
    for (const key of ['description', 'statusFallback', 'sections.summary', 'sections.workPackages',
      'sections.disputes', 'sections.ledger', 'workPackages.statusFallback',
      'ledger.batches', 'ledger.batchStatusFallback', 'ledger.financeEvents', 'ledger.noFinanceEvents']) {
      expect(view.container.textContent).toContain(text(cr, key));
    }
    expect(view.container.textContent).toContain(text(pw, 'awards.noReason'));
    for (const key of ['disputes.statusFallback', 'disputes.untitled', 'disputes.noDescription']) {
      expect(view.container.textContent).toContain(text(rw, key));
    }
    expect(formById('cr-finalize-wp-1').submitLabel).toBe(text(cr, 'finalize.submit'));
    expect(formById('cr-reverse-wp-1')).toMatchObject({
      submitLabel: text(cr, 'reverse.submit'),
      fields: [{}, { label: text(cr, 'reverse.reasonLabel'), placeholder: text(cr, 'reverse.reasonPlaceholder') }],
    });
    expect(formById('cr-dispute')).toMatchObject({
      submitLabel: text(cr, 'disputes.submit'),
      fields: [{}, { label: text(cr, 'disputes.titleLabel'), placeholder: text(cr, 'disputes.titlePlaceholder') },
        { label: text(cr, 'disputes.categoryLabel'), options: ['general', 'proof', 'capacity', 'pricing']
          .map((value) => ({ value, label: text(cr, `disputes.categories.${value}`) })) },
        { label: text(cr, 'disputes.descriptionLabel'), placeholder: text(cr, 'disputes.descriptionPlaceholder') }],
    });
    if (locale === 'ar') expectNoEnglish(view.container, 'contractRoom');
    view.unmount();

    client.marketplaceContractRoom.mockResolvedValue({ ...room, work_packages: [], disputes: [], settlements: [] });
    const empty = render(await MarketplaceContractRoomPage(roomProps));
    for (const key of ['workPackages.empty', 'disputes.empty', 'ledger.noBatches']) {
      expect(empty.container.textContent).toContain(text(cr, key));
    }
    empty.unmount();

    client.marketplaceContractRoom.mockResolvedValue({ ok: false });
    const unavailable = render(await MarketplaceContractRoomPage(roomProps));
    for (const key of ['unavailable.title', 'unavailable.description', 'unavailable.section', 'unavailable.fallback']) {
      expect(unavailable.container.textContent).toContain(text(cr, key));
    }
    if (locale === 'ar') expectNoEnglish(unavailable.container, 'contractRoom');
    unavailable.unmount();
  }));

  test('contract room action messages come from the catalog', () => inLocale(locale, async () => {
    client.marketplaceContractRoom.mockResolvedValue(room);
    render(await MarketplaceContractRoomPage(roomProps)).unmount();
    const data = formData({ work_package_id: 'wp-1' });
    await expectRpcMessages(client.marketplaceOpenDispute, formById('cr-dispute').action as Action, data,
      text(cr, 'disputes.failed'), text(cr, 'disputes.opened'));
    await expectRpcMessages(client.marketplaceSettlementFinalize, formById('cr-finalize-wp-1').action as Action, data,
      text(cr, 'finalize.failed'), text(cr, 'finalize.done'));
    await expectRpcMessages(client.marketplaceSettlementReverse, formById('cr-reverse-wp-1').action as Action, data,
      text(cr, 'reverse.failed'), text(cr, 'reverse.done'));
  }));

  test('marketplace action form status text comes from the catalog', () => inLocale(locale, async () => {
    const props = { action: jest.fn(), submitLabel: 'Submit', testIdPrefix: 'af', fields: [] };
    mockPending = true;
    const saving = render(<MarketplaceActionForm {...props} />);
    expect(screen.getByTestId('af-submit')).toHaveTextContent(text(af, 'saving'));
    saving.unmount();
    mockPending = false;
    formState = { status: 'error' };
    const failed = render(<MarketplaceActionForm {...props} />);
    expect(screen.getByTestId('af-error')).toHaveTextContent(text(af, 'failed'));
    failed.unmount();
    formState = { status: 'success' };
    const applied = render(<MarketplaceActionForm {...props} />);
    expect(screen.getByTestId('af-success')).toHaveTextContent(text(af, 'applied'));
    applied.unmount();
  }));

  test('participant review form text comes from the catalog', () => inLocale(locale, async () => {
    const props = { action: jest.fn(), requestId: 'request-1', testIdPrefix: 'rv' };
    const view = render(<MarketplaceParticipantReviewForm {...props} participantTypeKey="freelancer_driver" />);
    for (const key of ['decision', 'selectDecision', 'approve', 'reject', 'requestDocuments', 'reason', 'inviteRedirect',
      'inviteRequired', 'apply']) {
      expect(view.container.textContent).toContain(text(rv, key));
    }
    expect(screen.getByTestId('rv-reason')).toHaveAttribute('placeholder', text(rv, 'reasonPlaceholder'));
    expect(screen.getByTestId('rv-invite-redirect')).toHaveAttribute('placeholder', text(rv, 'inviteRedirectPlaceholder'));
    fireEvent.change(screen.getByTestId('rv-decision'), { target: { value: 'request_additional_docs' } });
    expect(view.container.textContent).toContain(text(rv, 'documents'));
    expect(view.container.textContent).toContain(text(rv, 'documentsHint'));
    if (locale === 'ar') expectNoEnglish(view.container, 'participantReview');
    view.unmount();

    mockPending = true;
    formState = { status: 'error' };
    const failed = render(<MarketplaceParticipantReviewForm {...props} disabled />);
    for (const key of ['inviteOptional', 'blocked', 'applying', 'failed']) {
      expect(failed.container.textContent).toContain(text(rv, key));
    }
    failed.unmount();
    mockPending = false;
    formState = { status: 'success' };
    const updated = render(<MarketplaceParticipantReviewForm {...props} />);
    expect(screen.getByTestId('rv-success')).toHaveTextContent(text(rv, 'updated'));
    updated.unmount();
  }));

  test('manual review form warning and toasts come from the catalog', () => inLocale(locale, async () => {
    const props = { action: jest.fn(), taskId: 'task-1', testIdPrefix: 'mr' };
    const view = render(<ManualReviewResolveForm {...props} />);
    expect(mockUnsavedWarning).toBe(text(mr, 'unsavedWarning'));
    formState = { status: 'success' };
    view.rerender(<ManualReviewResolveForm {...props} />);
    expect(mockToast).toHaveBeenLastCalledWith({ tone: 'success', title: text(mr, 'toast.submitted') });
    formState = { status: 'error' };
    view.rerender(<ManualReviewResolveForm {...props} />);
    expect(mockToast).toHaveBeenLastCalledWith({ tone: 'error', title: text(mr, 'toast.failed') });
  }));
});

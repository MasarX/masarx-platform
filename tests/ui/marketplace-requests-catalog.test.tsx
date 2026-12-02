import * as React from 'react';
import { screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import { createUiServerClient } from '@masarx/api/server';
import { createServerReachableFetch, getVerifiedAccessToken } from '@masarx/auth/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { MarketplaceRequestCreatePage } from '../../packages/ui/src/marketplace-request-create-page';
import { MarketplaceRequestCreateForm } from '../../packages/ui/src/marketplace-request-create-form';
import { MarketplaceRequestWorkspacePage } from '../../packages/ui/src/marketplace-request-workspace-page';
import { MarketplaceParticipantRequestsPage } from '../../packages/ui/src/marketplace-participant-requests-page';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: { marketplace: Record<'requestCreate' | 'requestWorkspace' | 'participantRequests', Tree> } };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

let formState: { status: 'idle' | 'error' | 'success'; message?: string } = { status: 'idle' };
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return { ...actual, useActionState: () => [formState, '/submit', false] };
});
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('@masarx/auth/server', () => ({ createServerReachableFetch: jest.fn(), getVerifiedAccessToken: jest.fn() }));

const actionForms: Array<Record<string, unknown>> = [];
jest.mock('../../packages/ui/src/marketplace-action-form', () => ({
  MarketplaceActionForm: (props: Record<string, unknown>) => {
    actionForms.push(props);
    return null;
  },
}));

let resourcePageProps: Record<string, unknown> = {};
let detail: Record<string, unknown> = {};
jest.mock('../../packages/ui/src/resource-page', () => ({
  ResourcePage: (props: Record<string, unknown>) => {
    resourcePageProps = props;
    const footer = props.renderDetailFooter as (args: { detail: unknown; detailId: string }) => React.ReactNode;
    return <div>{footer({ detail, detailId: 'request-1' })}</div>;
  },
}));

let reviewFormProps: Record<string, unknown> = {};
jest.mock('../../packages/ui/src/marketplace-participant-review-form', () => ({
  MarketplaceParticipantReviewForm: (props: Record<string, unknown>) => {
    reviewFormProps = props;
    return null;
  },
}));

const client = {
  me: jest.fn(),
  marketplaceRequestKindCatalog: jest.fn(),
  listResource: jest.fn(),
  marketplaceCreateRequest: jest.fn(),
  marketplacePublishRequest: jest.fn(),
  marketplaceRequestWorkspace: jest.fn(),
  marketplaceRequestRelease: jest.fn(),
  marketplaceOfferCounter: jest.fn(),
  marketplaceAwardOffer: jest.fn(),
  listLookupValues: jest.fn(),
};
const reviewFetch = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  formState = { status: 'idle' };
  actionForms.length = 0;
  detail = {};
  (createUiServerClient as jest.Mock).mockReturnValue(client);
  client.me.mockResolvedValue({ org: { id: 'org-1' }, capabilities: [] });
  client.marketplaceRequestKindCatalog.mockResolvedValue({ request_kinds: [{ kind_key: 'kind_a', label: 'Kind A' }] });
  client.listResource.mockResolvedValue({ items: [{ organization_id: 'org-2', display_name: 'Supplier B' }] });
  client.listLookupValues.mockResolvedValue([]);
  (createServerReachableFetch as jest.Mock).mockReturnValue(reviewFetch);
  (getVerifiedAccessToken as jest.Mock).mockResolvedValue({ accessToken: 'synthetic-token', error: null });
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
const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((acc, [key, value]) => acc.replace(`{${key}}`, String(value)), template);

// No English text of the namespace (without ICU arguments, and not the same in both catalogs) may show in Arabic.
function expectNoEnglish(container: HTMLElement, ns: keyof Catalog['ui']['marketplace']) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  const same = new Set(leaves(ar.ui.marketplace[ns]));
  const english = leaves(en.ui.marketplace[ns]).filter((value) => !value.includes('{') && !same.has(value));
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

function findElement(node: React.ReactNode, type: unknown): React.ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, type);
      if (match) return match;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  if (node.type === type) return node;
  return findElement((node.props as { children?: React.ReactNode }).children ?? null, type);
}

const formData = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};

describe.each(locales)('$name marketplace requests', ({ locale, catalog, messages }: Locale) => {
  const rc = catalog.ui.marketplace.requestCreate;
  const rw = catalog.ui.marketplace.requestWorkspace;
  const pr = catalog.ui.marketplace.participantRequests;
  const render = (ui: React.ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });
  const createProps = { appBasePath: '/portal', requestsHref: '/portal/marketplace/requests', testIdPrefix: 'create' };

  test('request create page and form text comes from the catalog', () => inLocale(locale, async () => {
    const view = render(await MarketplaceRequestCreatePage(createProps));
    for (const key of ['title', 'description', 'sectionTitle', 'sectionDescription', 'form.kind', 'form.title',
      'form.summary', 'form.privatePoolIds', 'form.payload', 'form.publishNow', 'form.submit', 'form.fieldsHint']) {
      expect(view.container.textContent).toContain(text(rc, key));
    }
    expect(screen.getByTestId('create-summary')).toHaveAttribute('placeholder', text(rc, 'form.summaryPlaceholder'));
    expect(screen.getByTestId('create-private-pool')).toHaveAttribute('placeholder', text(rc, 'form.privatePoolIdsPlaceholder'));
    if (locale === 'ar') expectNoEnglish(view.container, 'requestCreate');
    view.unmount();

    const lookup = render(await MarketplaceRequestCreatePage({ ...createProps, privatePoolLookup: true }));
    expect(screen.getByText(text(rc, 'form.privatePool'))).toBeInTheDocument();
    lookup.unmount();

    client.marketplaceRequestKindCatalog.mockResolvedValue({ request_kinds: [] });
    const empty = render(await MarketplaceRequestCreatePage(createProps));
    expect(screen.getByTestId('create-empty')).toHaveTextContent(text(rc, 'form.empty'));
    empty.unmount();
  }));

  test('request create form fallback messages come from the catalog', () => inLocale(locale, async () => {
    const props = { action: jest.fn(), requestKinds: [{ kindKey: 'kind_a', label: 'Kind A' }], testIdPrefix: 'create' };
    formState = { status: 'error' };
    const failed = render(<MarketplaceRequestCreateForm {...props} />);
    expect(screen.getByTestId('create-error')).toHaveTextContent(text(rc, 'errors.failed'));
    failed.unmount();
    formState = { status: 'success' };
    const saved = render(<MarketplaceRequestCreateForm {...props} />);
    expect(screen.getByTestId('create-success')).toHaveTextContent(text(rc, 'success.created'));
    saved.unmount();
  }));

  test('request create action messages come from the catalog', () => inLocale(locale, async () => {
    const actionOf = async (privatePoolLookup = false) =>
      (findElement(await MarketplaceRequestCreatePage({ ...createProps, privatePoolLookup }), MarketplaceRequestCreateForm)!
        .props as React.ComponentProps<typeof MarketplaceRequestCreateForm>).action;
    const plain = await actionOf();
    const lookup = await actionOf(true);
    const base = { request_kind_key: 'kind_a', title: 'Request A' };
    const error = (message: string) => ({ status: 'error', message });

    await expect(plain({ status: 'idle' }, formData({}))).resolves.toEqual(error(text(rc, 'errors.kindRequired')));
    await expect(plain({ status: 'idle' }, formData({ request_kind_key: 'kind_a' }))).resolves.toEqual(error(text(rc, 'errors.titleRequired')));
    await expect(plain({ status: 'idle' }, formData({ ...base, payload_json: '[]' }))).resolves.toEqual(error(text(rc, 'errors.payloadNotObject')));
    await expect(lookup({ status: 'idle' }, formData({ ...base, private_pool_csv: 'org-2' }))).resolves.toEqual(error(text(rc, 'errors.poolNotCanonical')));
    await expect(lookup({ status: 'idle' }, formData({ ...base, private_pool_json: '[1]' }))).resolves.toEqual(error(text(rc, 'errors.poolInvalid')));
    await expect(lookup({ status: 'idle' }, formData({ ...base, private_pool_json: '["org-9"]' }))).resolves.toEqual(error(text(rc, 'errors.poolNotCanonical')));

    client.marketplaceCreateRequest.mockRejectedValueOnce(new Error('network'));
    await expect(plain({ status: 'idle' }, formData(base))).resolves.toEqual(error(text(rc, 'errors.unreachable')));
    client.marketplaceCreateRequest.mockResolvedValueOnce({ ok: false });
    await expect(plain({ status: 'idle' }, formData(base))).resolves.toEqual(error(text(rc, 'errors.failed')));
    client.marketplaceCreateRequest.mockResolvedValueOnce({ ok: true, id: 'request-1', status: 'draft' });
    await expect(plain({ status: 'idle' }, formData(base))).resolves.toMatchObject({ status: 'success', message: text(rc, 'success.created') });
    client.marketplaceCreateRequest.mockResolvedValueOnce({ ok: true, id: 'request-1', status: 'draft' });
    client.marketplacePublishRequest.mockResolvedValueOnce({ status: 'published' });
    await expect(plain({ status: 'idle' }, formData({ ...base, publish_after_create: '1' })))
      .resolves.toMatchObject({ status: 'success', message: text(rc, 'success.published') });
  }));

  const workspaceProps = { appBasePath: '/portal', requestsHref: '/portal/marketplace/requests', requestId: 'request-1', testIdPrefix: 'ws' };
  const workspace = {
    ok: true,
    request: { id: 'request-1', title: 'Request A' },
    offers: [{ id: 'offer-1' }],
    contracts: [{ id: 'contract-1' }],
    work_packages: [{ id: '00000000-0000-4000-8000-000000002222' }],
    disputes: [{ id: 'dispute-1' }],
    private_pool_memberships: [{}],
  };

  test('request workspace text comes from the catalog', () => inLocale(locale, async () => {
    client.marketplaceRequestWorkspace.mockResolvedValue(workspace);
    const view = render(await MarketplaceRequestWorkspacePage(workspaceProps));
    for (const key of ['description', 'unknownStatus', 'noSummary', 'sections.overview', 'sections.privatePool', 'sections.offers',
      'sections.contracts', 'sections.disputes', 'privatePool.supplierOrganization', 'privatePool.unknownSupplier',
      'offers.statusFallback', 'offers.noMessage', 'contracts.heading', 'contracts.statusFallback', 'contracts.open',
      'workPackages.heading', 'workPackages.statusFallback', 'disputes.statusFallback', 'disputes.untitled', 'disputes.noDescription']) {
      expect(view.container.textContent).toContain(text(rw, key));
    }
    expect(view.container.textContent).toContain(fill(text(rw, 'workPackages.reference'), { reference: 'REF-00002222' }));
    const [release, counter, award] = actionForms;
    expect(release).toMatchObject({ submitLabel: text(rw, 'release.submit'), fields: [{ label: text(rw, 'release.stateLabel') }] });
    expect(counter).toMatchObject({
      submitLabel: text(rw, 'counter.submit'),
      fields: [{}, { label: text(rw, 'counter.messageLabel'), placeholder: text(rw, 'counter.messagePlaceholder') },
        { label: text(rw, 'counter.termsLabel') }, { label: text(rw, 'counter.pricingLabel') }],
    });
    expect(award).toMatchObject({
      submitLabel: text(rw, 'award.submit'),
      fields: [{}, { label: text(rw, 'award.reasonLabel'), placeholder: text(rw, 'award.reasonPlaceholder') }, { label: text(rw, 'award.termsLabel') }],
    });
    if (locale === 'ar') expectNoEnglish(view.container, 'requestWorkspace');
    view.unmount();

    client.marketplaceRequestWorkspace.mockResolvedValue({ ...workspace, offers: [], contracts: [], work_packages: [{}], disputes: [], private_pool_memberships: [] });
    const empty = render(await MarketplaceRequestWorkspacePage(workspaceProps));
    for (const key of ['privatePool.empty', 'offers.empty', 'contracts.empty', 'workPackages.label', 'disputes.empty']) {
      expect(empty.container.textContent).toContain(text(rw, key));
    }
    empty.unmount();

    client.marketplaceRequestWorkspace.mockResolvedValue({ ok: false });
    const unavailable = render(await MarketplaceRequestWorkspacePage(workspaceProps));
    for (const key of ['unavailable.title', 'unavailable.description', 'unavailable.section', 'unavailable.fallback']) {
      expect(unavailable.container.textContent).toContain(text(rw, key));
    }
    if (locale === 'ar') expectNoEnglish(unavailable.container, 'requestWorkspace');
    unavailable.unmount();
  }));

  test('request workspace action messages come from the catalog', () => inLocale(locale, async () => {
    client.marketplaceRequestWorkspace.mockResolvedValue(workspace);
    render(await MarketplaceRequestWorkspacePage(workspaceProps)).unmount();
    type Action = (state: unknown, data: FormData) => Promise<unknown>;
    const [release, counter, award] = actionForms.map((props) => props.action as Action);
    const data = formData({ release_state: 'public', offer_id: 'offer-1' });
    const cases: Array<[jest.Mock, Action, string, string]> = [
      [client.marketplaceRequestRelease, release, 'release.failed', fill(text(rw, 'release.updated'), { releaseState: 'public' })],
      [client.marketplaceOfferCounter, counter, 'counter.failed', text(rw, 'counter.submitted')],
      [client.marketplaceAwardOffer, award, 'award.failed', text(rw, 'award.awarded')],
    ];
    for (const [rpc, action, failedKey, success] of cases) {
      rpc.mockResolvedValueOnce({ ok: false });
      await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'error', message: text(rw, failedKey) });
      rpc.mockRejectedValueOnce(new Error('network'));
      await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'error', message: text(rw, failedKey) });
      rpc.mockResolvedValueOnce({ ok: true });
      await expect(action({ status: 'idle' }, data)).resolves.toEqual({ status: 'success', message: success });
    }
  }));

  const participantProps = { appKey: 'console' as const, searchParams: {}, appBasePath: '/console', baseHref: '/console/marketplace/participant-requests', testIdPrefix: 'pr' };

  test('participant request review text comes from the catalog', () => inLocale(locale, async () => {
    detail = {
      status: 'rejected', review_decision: 'request_additional_docs', requested_documents: ['Document A'],
      reviewed_at: '2026-12-01', reviewed_by: 'reviewer-1', last_error_code: 'E1',
    };
    const view = render(await MarketplaceParticipantRequestsPage(participantProps));
    expect(resourcePageProps.description).toBe(text(pr, 'description'));
    for (const key of ['reviewStatus', 'requestedDocuments', 'provisioningError', 'applyReview', 'capabilityRequired']) {
      expect(view.container.textContent).toContain(text(pr, key));
    }
    expect(view.container.textContent).toContain(fill(text(pr, 'reviewedAtBy'), { at: '2026-12-01', by: 'reviewer-1' }));
    expect(view.container.textContent).toContain(fill(text(pr, 'errorCode'), { code: 'E1' }));
    if (locale === 'ar') expectNoEnglish(view.container, 'participantRequests');
    view.unmount();

    client.me.mockResolvedValue({ capabilities: ['marketplace_participant_requests.review'] });
    for (const [extra, expected] of [
      [{ reviewed_at: '2026-12-01' }, fill(text(pr, 'reviewedAt'), { at: '2026-12-01' })],
      [{ reviewed_by: 'reviewer-1' }, fill(text(pr, 'reviewedBy'), { by: 'reviewer-1' })],
    ] as const) {
      detail = { status: 'approved', ...extra };
      const reviewed = render(await MarketplaceParticipantRequestsPage(participantProps));
      expect(reviewed.container.textContent).toContain(expected);
      expect(reviewFormProps.disabledMessage).toBe(text(pr, 'alreadyProcessed'));
      reviewed.unmount();
    }

    client.me.mockRejectedValue(new Error('network'));
    detail = { status: 'pending' };
    const failed = render(await MarketplaceParticipantRequestsPage(participantProps));
    expect(failed.container.textContent).toContain(text(pr, 'meError'));
    failed.unmount();
  }));

  test('participant request review action messages come from the catalog', () => inLocale(locale, async () => {
    detail = { status: 'pending' };
    client.me.mockResolvedValue({ capabilities: ['marketplace_participant_requests.review'] });
    render(await MarketplaceParticipantRequestsPage(participantProps)).unmount();
    const action = reviewFormProps.action as (state: unknown, data: FormData) => Promise<unknown>;
    const id = '550e8400-e29b-41d4-a716-446655440001';
    const submit = (fields: Record<string, string>) => action({ status: 'idle' }, formData({ request_id: id, ...fields }));
    const error = (key: string, values?: Record<string, string | number>) =>
      ({ status: 'error', message: values ? fill(text(pr, key), values) : text(pr, key) });
    const respond = (status: number, body: unknown) => reviewFetch.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });

    await expect(submit({ request_id: 'bad' })).resolves.toEqual(error('errors.invalidId'));
    await expect(submit({ decision: 'maybe' })).resolves.toEqual(error('errors.invalidDecision'));
    await expect(submit({ decision: 'request_additional_docs', requested_documents: 'x'.repeat(101) })).resolves.toEqual(error('errors.documentTooLong'));
    await expect(submit({ decision: 'approved', invite_redirect_to: 'http://localhost/cb' })).resolves.toEqual(error('errors.invalidRedirect'));
    await expect(submit({ decision: 'approved', participant_type_key: 'freelancer_driver' })).resolves.toEqual(error('errors.redirectRequired'));

    (getVerifiedAccessToken as jest.Mock).mockResolvedValueOnce({ accessToken: null, error: null });
    await expect(submit({ decision: 'rejected' })).resolves.toEqual(error('errors.sessionRequired'));
    reviewFetch.mockRejectedValueOnce(new Error('network'));
    await expect(submit({ decision: 'rejected' })).resolves.toEqual(error('errors.unreachable'));
    respond(500, {});
    await expect(submit({ decision: 'rejected' })).resolves.toEqual(error('errors.failedStatus', { status: 500 }));
    respond(200, { ok: true, result: { ok: true, status: 'approved' } });
    await expect(submit({ decision: 'request_additional_docs', requested_documents: 'Document A' })).resolves.toEqual(error('errors.documentsNotConfirmed'));

    const success = (key: string) => ({ status: 'success', message: text(pr, key) });
    respond(200, { ok: true });
    await expect(submit({ decision: 'approved' })).resolves.toEqual(success('success.approved'));
    respond(200, { ok: true });
    await expect(submit({ decision: 'rejected' })).resolves.toEqual(success('success.rejected'));
    respond(200, { ok: true, result: { ok: true, status: 'pending', decision: 'request_additional_docs' } });
    await expect(submit({ decision: 'request_additional_docs', requested_documents: 'Document A' })).resolves.toEqual(success('success.documentsRequested'));
  }));
});

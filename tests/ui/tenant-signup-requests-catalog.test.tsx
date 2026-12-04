import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { getPublicConfig, unwrapMessagesImport } from '@masarx/config';
import { createUiServerClient } from '@masarx/api/server';
import { createServerReachableFetch, getVerifiedAccessToken } from '@masarx/auth/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import { ResourcePage } from '../../packages/ui/src/resource-page';
import { TenantSignupReviewForm } from '../../packages/ui/src/tenant-signup-review-form';
import {
  TenantSignupRequestCreateForm,
  type TenantSignupRequestCreateState,
} from '../../packages/ui/src/tenant-signup-request-create-form';
import { TenantSignupRequestsPage } from '../../packages/ui/src/tenant-signup-requests-page';

type MessagesImport = Record<string, unknown> | { default: Record<string, unknown> };
type Tree = { [key: string]: string | Tree };
const signupCopy = (raw: MessagesImport) =>
  (unwrapMessagesImport(raw) as { ui: { tenantSignup: { createForm: Tree; page: Tree } } }).ui.tenantSignup;
const en = signupCopy(enRaw as MessagesImport);
const ar = signupCopy(arRaw as MessagesImport);
const form = ar.createForm as Record<string, string>;
const formFields = ar.createForm.fields as Record<string, string>;
const page = ar.page as Record<string, Record<string, string>>;
const fill = (template: string, values: Record<string, string>) =>
  Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, value), template);

function flatten(tree: Tree, prefix = ''): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string' ? [[`${prefix}${key}`, value] as [string, string]] : flatten(value, `${prefix}${key}.`));
}

let formState: TenantSignupRequestCreateState = { status: 'idle' };
let pending = false;
jest.mock('react', () => ({ ...jest.requireActual('react'), useActionState: () => [formState, '/', pending] }));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('@masarx/auth/server', () => ({ createServerReachableFetch: jest.fn(), getVerifiedAccessToken: jest.fn() }));
jest.mock('@masarx/config', () => ({ ...jest.requireActual('@masarx/config'), getPublicConfig: jest.fn() }));
jest.mock('../../packages/ui/src/resource-page', () => ({ ResourcePage: () => null }));
jest.mock('../../packages/ui/src/tenant-signup-review-form', () => ({ TenantSignupReviewForm: () => null }));

const requestId = '00000000-0000-4000-8000-000000000306';
const fetchReview = jest.fn();
const rpc = jest.fn();
const me = jest.fn();

beforeEach(() => {
  jest.resetAllMocks();
  formState = { status: 'idle' };
  pending = false;
  me.mockResolvedValue({ access_scope: { scope_type: 'platform' }, capabilities: ['tenant_signup_requests.review'] });
  (createUiServerClient as jest.Mock).mockReturnValue({ me, rpc });
  (getPublicConfig as jest.Mock).mockReturnValue({ supabaseUrl: 'https://example.test', locale: 'ar' });
  (getVerifiedAccessToken as jest.Mock).mockResolvedValue({ accessToken: 'synthetic-session' });
  (createServerReachableFetch as jest.Mock).mockReturnValue(fetchReview);
});

const loadPage = () => TenantSignupRequestsPage({
  appKey: 'console', searchParams: {}, appBasePath: '/console',
  baseHref: '/console/organizations/requests', testIdPrefix: 'requests',
});

function find<P>(node: React.ReactNode, type: unknown): React.ReactElement<P> | null {
  if (!React.isValidElement(node)) return null;
  if (node.type === type) return node as React.ReactElement<P>;
  for (const child of React.Children.toArray((node.props as { children?: React.ReactNode }).children)) {
    const found = find<P>(child, type);
    if (found) return found;
  }
  return null;
}

async function footer(detail: Record<string, unknown>) {
  const resource = find<React.ComponentProps<typeof ResourcePage>>(await loadPage(), ResourcePage);
  return resource!.props.renderDetailFooter!({
    resourceKey: 'tenant_signup_requests', detail, detailError: null, detailId: requestId,
    downloadHref: null, baseHref: '/console/organizations/requests', resource: undefined,
  });
}

async function reviewAction() {
  const reviewForm = find<React.ComponentProps<typeof TenantSignupReviewForm>>(await footer({ status: 'pending' }), TenantSignupReviewForm);
  return (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({ request_id: requestId, decision: 'rejected', ...fields })) data.set(key, value);
    return reviewForm!.props.action({ status: 'idle' }, data);
  };
}

async function createAction() {
  const createForm = find<React.ComponentProps<typeof TenantSignupRequestCreateForm>>(await loadPage(), TenantSignupRequestCreateForm);
  return (fields: Record<string, string> = {}) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({ email: 'person@example.test', full_name: 'Synthetic Person', organization_name: 'Synthetic Org', ...fields })) data.set(key, value);
    return createForm!.props.action({ status: 'idle' }, data);
  };
}

test('every create form and page string has its own Arabic catalog value', () => {
  const english = new Map([...flatten(en.createForm, 'createForm.'), ...flatten(en.page, 'page.')]);
  const arabic = new Map([...flatten(ar.createForm, 'createForm.'), ...flatten(ar.page, 'page.')]);
  expect([...arabic.keys()].sort()).toEqual([...english.keys()].sort());
  expect([...english].filter(([key, value]) => !arabic.get(key)?.trim() || arabic.get(key) === value)).toEqual([]);
});

describe('create form in Arabic', () => {
  test('legend, field labels, notes, submit and note', () => {
    render(<TenantSignupRequestCreateForm action={jest.fn()} testIdPrefix="create" />);
    for (const label of [form.legend, form.notes, form.note, ...Object.values(formFields)]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByTestId('create-submit')).toHaveTextContent(form.submit);
  });

  test('pending button and success link', () => {
    pending = true;
    formState = { status: 'success', requestHref: '/console/organizations/requests?id=1' };
    render(<TenantSignupRequestCreateForm action={jest.fn()} testIdPrefix="create" />);
    expect(screen.getByTestId('create-submit')).toHaveTextContent(form.queuing);
    expect(screen.getByRole('link', { name: form.viewRequest })).toBeInTheDocument();
  });
});

describe('requests page in Arabic', () => {
  test('create section and queue description', async () => {
    const tree = await loadPage();
    render(tree);
    expect(screen.getByText(page.create.title)).toBeInTheDocument();
    expect(screen.getByText(page.create.description)).toBeInTheDocument();
    expect(find<React.ComponentProps<typeof ResourcePage>>(tree, ResourcePage)!.props.description).toBe(ar.page.description);
  });

  test('review footer labels, statuses and history', async () => {
    render(await footer({
      status: 'rejected', review_decision: 'rejected', reviewed_by: 'reviewer-306', reviewed_at: '2026-01-01T00:00:00Z',
      invite_email_sent_at: '2026-01-02T00:00:00Z', review_reason: 'synthetic-reason', last_error_message: 'Backend raw payload',
    }));
    for (const text of [
      page.review.title, page.review.description, page.review.status,
      fill(page.review.reviewer, { value: 'reviewer-306' }),
      fill(page.review.reviewedAt, { value: '2026-01-01T00:00:00Z' }),
      fill(page.review.inviteSent, { value: '2026-01-02T00:00:00Z' }),
      fill(page.review.reason, { value: 'synthetic-reason' }),
      fill(page.review.lastAttempt, { message: page.review.lastAttemptFallback }),
    ]) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getAllByText(page.statuses.rejected)).toHaveLength(2);
  });

  test.each([
    ['not pending', 'approved', () => undefined, () => page.blocked.notPending],
    ['no permission', 'pending', () => me.mockResolvedValue({ capabilities: [] }), () => page.blocked.noPermission],
    ['profile error', 'pending', () => me.mockRejectedValue(new Error('Backend profile failure')),
      () => fill(page.blocked.reviewerContext, { error: page.errors.profile })],
  ] as const)('blocked notice: %s', async (_name, status, arrange, expected) => {
    arrange();
    const reviewForm = find<React.ComponentProps<typeof TenantSignupReviewForm>>(await footer({ status }), TenantSignupReviewForm);
    expect(reviewForm!.props.disabledMessage).toBe(expected());
  });

  test('review action messages', async () => {
    const submit = await reviewAction();
    expect((await submit({ request_id: 'bad' })).message).toBe(page.errors.invalidRequestId);
    expect((await submit({ decision: 'maybe' })).message).toBe(page.errors.invalidDecision);
    expect((await submit({ decision: 'approved', invite_redirect_to: 'http://localhost/callback' })).message).toBe(page.errors.inviteRedirectInvalid);
    expect((await submit({ decision: 'approved' })).message).toBe(page.errors.inviteRedirectRequired);
    (getVerifiedAccessToken as jest.Mock).mockResolvedValueOnce({ error: new Error('expired') });
    expect((await submit({})).message).toBe(page.errors.signInAgain);
    fetchReview.mockRejectedValueOnce(new Error('Backend network failure'));
    expect((await submit({})).message).toBe(page.errors.sendFailed);
    for (const [status, message] of [[401, page.errors.signInAgain], [403, page.errors.reviewForbidden], [500, page.errors.reviewFailed]] as const) {
      fetchReview.mockResolvedValueOnce({ ok: false, status, json: async () => ({ ok: false }) });
      expect((await submit({})).message).toBe(message);
    }
    fetchReview.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    expect((await submit({})).message).toBe(page.messages.rejected);
    expect((await submit({ decision: 'approved', invite_redirect_to: 'https://portal.example.test/auth/callback' })).message).toBe(page.messages.approved);
    (getPublicConfig as jest.Mock).mockReturnValue({ supabaseUrl: '', locale: 'ar' });
    expect((await submit({})).message).toBe(page.errors.serviceUnavailable);
  });

  // The reused message is an ICU select in Arabic; rendering it waits on the formatter mock from #1424.
  test('create action messages', async () => {
    const create = await createAction();
    expect((await create({ email: 'invalid' })).message).toBe(page.errors.createInvalid);
    (getVerifiedAccessToken as jest.Mock).mockResolvedValueOnce({ error: new Error('expired') });
    expect((await create()).message).toBe(page.errors.createSession);
    rpc.mockResolvedValueOnce({ ok: false });
    expect((await create()).message).toBe(page.errors.createFailed);
    rpc.mockRejectedValueOnce(new Error('Backend insert failure'));
    expect((await create()).message).toBe(page.errors.creationFailed);
    rpc.mockResolvedValueOnce({ ok: true, id: requestId, status: 'pending' });
    expect((await create()).message).toBe(page.messages.queued);
  });
});

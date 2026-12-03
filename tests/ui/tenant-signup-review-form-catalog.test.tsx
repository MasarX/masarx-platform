import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import { TenantSignupReviewForm, type TenantSignupReviewState } from '../../packages/ui/src/tenant-signup-review-form';

type MessagesImport = Record<string, unknown> | { default: Record<string, unknown> };
type Copy = Record<string, string>;
const reviewCopy = (raw: MessagesImport) =>
  (unwrapMessagesImport(raw) as { ui: { tenantSignup: { reviewForm: Copy } } }).ui.tenantSignup.reviewForm;

let formState: TenantSignupReviewState = { status: 'idle' };
let pending = false;
const toast = jest.fn();
const guard = jest.fn();

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return { ...actual, useActionState: () => [formState, '/', pending] };
});
jest.mock('../../packages/ui/src/reporting', () => ({
  ...jest.requireActual('../../packages/ui/src/reporting'),
  reportUiEvent: jest.fn(),
}));
jest.mock('../../packages/ui/src/use-toast', () => ({ useToast: () => ({ toast }) }));
jest.mock('../../packages/ui/src/use-unsaved-changes', () => ({
  useUnsavedChangesGuard: (options: unknown) => guard(options),
}));

const locales = [
  { name: 'English', locale: 'en', copy: reviewCopy(enRaw as MessagesImport) },
  { name: 'Arabic', locale: 'ar', copy: reviewCopy(arRaw as MessagesImport) },
] as const;
const english = Object.values(reviewCopy(enRaw as MessagesImport));

// No English string of the namespace may appear in an Arabic render.
function expectNoEnglish(container: HTMLElement) {
  const placeholders = Array.from(container.querySelectorAll('[placeholder]')).map((el) => el.getAttribute('placeholder') ?? '');
  const rendered = [container.textContent ?? '', ...placeholders].join('\n');
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

const renderForm = (props: Partial<React.ComponentProps<typeof TenantSignupReviewForm>> = {}) =>
  render(<TenantSignupReviewForm action={jest.fn()} requestId="00000000-0000-4000-8000-000000000302" testIdPrefix="review" {...props} />);

describe.each(locales)('tenant sign-up review form copy in $name', ({ locale, copy }) => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  beforeEach(() => {
    jest.clearAllMocks();
    formState = { status: 'idle' };
    pending = false;
    process.env.NEXT_PUBLIC_LOCALE = locale;
  });
  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test('labels, fallback options, placeholder, button, note and blocked notice', () => {
    const { container } = renderForm({ disabled: true });
    for (const key of ['decision', 'reason', 'inviteRedirect', 'approvalNote']) {
      expect(screen.getByText(copy[key])).toBeInTheDocument();
    }
    for (const key of ['selectDecision', 'approve', 'reject']) {
      expect(screen.getByRole('option', { name: copy[key] })).toBeInTheDocument();
    }
    expect(screen.getByPlaceholderText(copy.reasonPlaceholder)).toBeInTheDocument();
    expect(screen.getByTestId('review-submit')).toHaveTextContent(copy.apply);
    expect(screen.getByTestId('review-blocked')).toHaveTextContent(copy.blocked);
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ warningMessage: copy.unsavedWarning }));
    if (locale === 'ar') expectNoEnglish(container);
  });

  test('pending button', () => {
    pending = true;
    renderForm();
    expect(screen.getByTestId('review-submit')).toHaveTextContent(copy.applying);
  });

  // The toast fires when the state changes after the first render.
  const renderWithState = (state: TenantSignupReviewState) => {
    const view = renderForm();
    formState = state;
    view.rerender(<TenantSignupReviewForm action={jest.fn()} requestId="00000000-0000-4000-8000-000000000302" testIdPrefix="review" />);
    return view;
  };

  test('error fallback and toast', () => {
    const { container } = renderWithState({ status: 'error' });
    expect(screen.getByTestId('review-error')).toHaveTextContent(copy.failed);
    expect(toast).toHaveBeenCalledWith({ tone: 'error', title: copy.toastFailed });
    if (locale === 'ar') expectNoEnglish(container);
  });

  test('success fallback and toast', () => {
    const { container } = renderWithState({ status: 'success' });
    expect(screen.getByTestId('review-success')).toHaveTextContent(copy.updated);
    expect(toast).toHaveBeenCalledWith({ tone: 'success', title: copy.toastSubmitted });
    if (locale === 'ar') expectNoEnglish(container);
  });
});

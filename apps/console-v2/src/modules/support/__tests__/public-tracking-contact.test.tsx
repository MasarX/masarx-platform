// public-tracking-contact.test.tsx — #412: operators read support requests and masked courier
// messages that customers send from a verified tracking page, in English and Arabic, with no raw
// source keys, request types or actor keys on screen.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as ds from '@/lib/data-source';
import { englishT } from '@/lib/i18n';
import en from '@/lib/seed-raw/i18n/areas/en/support-cases';
import ar from '@/lib/seed-raw/i18n/areas/ar/support-cases';
import { SupportCasesModule } from '../cases';
import {
  publicTrackingContactInfo,
  supportCaseSubject,
  supportMessageAuthorName,
} from '../public-tracking-contact';

const REAL_LIST = ds.ui_list_resource_v1;
const OPENED_AT = '2026-12-17T07:00:00Z';
const TRACKING = 'MX4120001';

function contactCase(id: string, requestType: string, subject: string | null, openedAt: string) {
  return {
    id,
    organization_id: 'org_rashed',
    client_id: 'cl_examplemart_ksa',
    sender_id: 'snd_examplemart_ruh_dc',
    resource_type: 'shipment',
    resource_id: 'shp_412',
    subject,
    status: 'open',
    priority: 'medium',
    channel: 'in_app',
    assigned_to: null,
    opened_at: openedAt,
    closed_at: null,
    sla_due_at: null,
    sla_breached: false,
    last_message_at: openedAt,
    message_count: 1,
    tags: [],
    request_source: 'public_tracking_contact',
    request_type_key: requestType,
    tracking_number: TRACKING,
    metadata: { tracking_number: TRACKING },
  };
}

const COURIER_CASE = contactCase('case_contact_courier', 'courier_message', null, '2026-12-17T07:30:00Z');
const SUPPORT_CASE = contactCase('case_contact_support', 'contact_support', 'Where is my parcel?', OPENED_AT);

function inboundMessage(id: string, caseId: string, body: string) {
  return {
    id,
    support_case_id: caseId,
    direction: 'inbound',
    channel: 'in_app',
    body,
    sent_at: OPENED_AT,
    created_at: OPENED_AT,
    author_user_id: null,
    author_role: 'customer',
    author_name: 'public_tracking',
    attachments: [],
  };
}

const MESSAGES = [
  inboundMessage('msg_courier', COURIER_CASE.id, 'Please leave it with the guard.'),
  inboundMessage('msg_support', SUPPORT_CASE.id, 'The parcel is late.'),
];
const MESSAGE_DIRECTORY = MESSAGES.map((m) => ({
  id: m.id,
  support_case_id: m.support_case_id,
  direction: 'inbound',
  channel: 'in_app',
  sent_at: OPENED_AT,
  author_user_id: null,
  author_role: 'customer',
  author_label: 'public_tracking',
  has_artifact: false,
}));

// A customer change request from tracking (not a contact case) keeps its review panel, which now loads on demand.
const REVIEW_CASE = {
  ...contactCase('case_tracking_review', 'reschedule_date', 'Reschedule request', '2026-12-17T06:00:00Z'),
  request_source: 'public_tracking',
  request_outcome: 'pending_review',
  metadata: { tracking_number: TRACKING, request_outcome: 'pending_review' },
};

const ROWS: Record<string, Array<Record<string, unknown>>> = {
  support_cases: [COURIER_CASE, SUPPORT_CASE, REVIEW_CASE],
  support_case_directory: [],
  support_messages: MESSAGES,
  support_message_directory: MESSAGE_DIRECTORY,
  support_case_events: [],
};

function mockContactCases() {
  vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    const rows = ROWS[resource as string];
    if (!rows) return REAL_LIST(resource, opts);
    return { rows: rows as never[], total: rows.length, page: 0, page_size: rows.length || 1 };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.removeItem('console-v2.locale');
});

const RAW_KEYS = /public_tracking|courier_message|contact_support|in_app|driver_user_id|route_run_id/;

describe.each([
  { locale: 'en', catalog: en },
  { locale: 'ar', catalog: ar },
] as const)('support cases from public tracking contact ($locale)', ({ locale, catalog }) => {
  const copy = catalog.supportCases.publicTrackingContact;

  it('names the courier case, marks it in the queue and explains the masked channel', async () => {
    vi.stubEnv('VITE_USE_SEED', 'true');
    mockContactCases();
    renderWithProviders(<SupportCasesModule />, { locale, capabilities: ['all'] });

    const row = await screen.findByTestId(`queue-row-${COURIER_CASE.id}`);
    expect(within(row).getByText(copy.subjectCourier)).toBeInTheDocument();
    expect(within(row).getByText(copy.kindCourier)).toBeInTheDocument();
    fireEvent.click(row);

    const thread = await screen.findByTestId('support-thread');
    expect(within(thread).getByTestId('support-thread-subject')).toHaveTextContent(copy.subjectCourier);
    const panel = await within(thread).findByTestId('public-tracking-contact-panel');
    expect(panel).toHaveAttribute('data-contact-kind', 'courier');
    expect(within(panel).getByText(copy.title)).toBeInTheDocument();
    expect(within(panel).getByText(copy.deliveryCourier)).toBeInTheDocument();
    const tracking = within(panel).getByText(TRACKING);
    expect(tracking.tagName).toBe('BDI');
    expect(within(thread).getByText('Please leave it with the guard.')).toBeInTheDocument();
    expect(within(thread).getAllByText(copy.customerAuthor).length).toBeGreaterThan(0);
    expect(thread.textContent).not.toMatch(RAW_KEYS);
    if (locale === 'ar') expect(findUntranslated(panel, [TRACKING])).toEqual([]);
  });

  it('keeps the customer subject on a support case and labels it as a support request', async () => {
    vi.stubEnv('VITE_USE_SEED', 'true');
    mockContactCases();
    renderWithProviders(<SupportCasesModule />, { locale, capabilities: ['all'] });

    const row = await screen.findByTestId(`queue-row-${SUPPORT_CASE.id}`);
    expect(within(row).getByText('Where is my parcel?')).toBeInTheDocument();
    expect(within(row).getByText(copy.kindSupport)).toBeInTheDocument();
    fireEvent.click(row);

    const thread = await screen.findByTestId('support-thread');
    expect(within(thread).getByTestId('support-thread-subject')).toHaveTextContent('Where is my parcel?');
    const panel = await within(thread).findByTestId('public-tracking-contact-panel');
    expect(panel).toHaveAttribute('data-contact-kind', 'support');
    expect(within(panel).getByText(copy.deliverySupport)).toBeInTheDocument();
    expect(thread.textContent).not.toMatch(RAW_KEYS);
  });
});

describe('public tracking review panel', () => {
  it('still shows the change request review on a public tracking case and no contact panel', async () => {
    vi.stubEnv('VITE_USE_SEED', 'true');
    mockContactCases();
    renderWithProviders(<SupportCasesModule />, { locale: 'en', capabilities: ['all'] });

    fireEvent.click(await screen.findByTestId(`queue-row-${REVIEW_CASE.id}`));
    const thread = await screen.findByTestId('support-thread');
    const review = await within(thread).findByTestId('public-tracking-review-panel');
    expect(within(review).getByText(TRACKING)).toBeInTheDocument();
    expect(within(review).getByTestId('public-tracking-review-actions')).toBeInTheDocument();
    expect(within(thread).queryByTestId('public-tracking-contact-panel')).toBeNull();
  });
});

describe('public tracking contact helpers', () => {
  it('reads the kind from generated columns or the metadata they derive from', () => {
    expect(publicTrackingContactInfo(COURIER_CASE)).toEqual({ kind: 'courier', trackingNumber: TRACKING });
    expect(
      publicTrackingContactInfo({
        metadata: { source: 'public_tracking_contact', request_type: 'contact_support' },
      }),
    ).toEqual({ kind: 'support', trackingNumber: null });
  });

  it('ignores change requests and unknown contact types', () => {
    expect(
      publicTrackingContactInfo({ request_source: 'public_tracking', request_type_key: 'reschedule_date' }),
    ).toBeNull();
    expect(
      publicTrackingContactInfo({ request_source: 'public_tracking_contact', request_type_key: 'other' }),
    ).toBeNull();
    expect(publicTrackingContactInfo(null)).toBeNull();
  });

  it('falls back to a named subject only for contact cases without one', () => {
    expect(supportCaseSubject(COURIER_CASE, englishT)).toBe('Customer message to the courier');
    expect(
      supportCaseSubject({ ...COURIER_CASE, request_type_key: 'contact_support', subject: '  ' }, englishT),
    ).toBe('Customer support request');
    expect(supportCaseSubject({ subject: null }, englishT)).toBe('');
  });

  it('shows the tracking customer by role instead of the actor key', () => {
    expect(supportMessageAuthorName('public_tracking', englishT)).toBe('Customer (tracking page)');
    expect(supportMessageAuthorName('Layla Haddad', englishT)).toBe('Layla Haddad');
  });

  it('has Arabic for every contact key', () => {
    const enKeys = Object.keys(en.supportCases.publicTrackingContact).sort();
    expect(Object.keys(ar.supportCases.publicTrackingContact).sort()).toEqual(enKeys);
    for (const value of Object.values(ar.supportCases.publicTrackingContact)) expect(value).toMatch(/[؀-ۿ]/);
  });
});

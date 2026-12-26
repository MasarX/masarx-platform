// invoice-tax.test.tsx: the client's VAT number, and what the invoice document claims about tax.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as source from '@/lib/data-source/invoice-tax';
import { InvoiceDocumentTab } from '@/modules/finance/_invoice-document';
import { ClientTaxNumber } from '@/modules/customers/ClientTaxNumber';
import { pushToast } from '@/components/toastStore';

vi.mock('@/components/toastStore', async (original) => ({
  ...(await original<typeof import('@/components/toastStore')>()),
  pushToast: vi.fn(),
}));

const INVOICE: source.InvoiceDocument = {
  id: 'inv-1',
  invoice_number: 'INV-1',
  status: 'issued',
  currency: 'SAR',
  issuer_name: 'Example Carrier',
  client_name: 'Example Client',
  sender_name: null,
  seller_tax_number: '300000000000003',
  buyer_tax_number: '311111111111113',
  subtotal: 100,
  tax_total: 15,
  total: 115,
  period_start_at: null,
  period_end_at: null,
  issued_at: '2026-04-25T09:12:00Z',
  due_at: '2026-05-15',
  lines: [],
};
beforeEach(() => localStorage.setItem('console-v2.locale', 'en'));
afterEach(() => vi.restoreAllMocks());

describe('invoice document', () => {
  it('shows both numbers and the tax, and prints', async () => {
    vi.spyOn(source, 'readInvoiceDocument').mockResolvedValue(INVOICE);
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    renderWithProviders(<InvoiceDocumentTab invoiceId="inv-1" status="issued" />);
    const paper = await screen.findByRole('article', { name: 'INV-1' });
    expect(paper).toHaveTextContent('VAT number: 300000000000003');
    expect(paper).toHaveTextContent('VAT number: 311111111111113');
    expect(within(paper).getByRole('row', { name: /^VAT/ })).toHaveTextContent('15');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Print or save as PDF' }));
    expect(print).toHaveBeenCalledOnce();
  });

  it('claims nothing that is not recorded, in Arabic', async () => {
    vi.spyOn(source, 'readInvoiceDocument').mockResolvedValue({
      ...INVOICE,
      status: 'draft',
      issuer_name: 'ناقل',
      client_name: 'عميل',
      seller_tax_number: null,
      buyer_tax_number: null,
      subtotal: 0,
      tax_total: 0,
    });
    renderWithProviders(<InvoiceDocumentTab invoiceId="inv-1" status="draft" />, { locale: 'ar' });
    const paper = await screen.findByRole('article');
    expect(paper).not.toHaveTextContent('الرقم الضريبي');
    expect(paper).not.toHaveTextContent('ضريبة');
    expect(screen.getByText('تُضاف الأرقام الضريبية عند إرسال الفاتورة.')).toBeInTheDocument();
    expect(findUntranslated(document.body, ['INV', 'PDF'])).toEqual([]);
  });
});

describe("the client's VAT number", () => {
  it('saves a number and points out an unusual one without refusing it', async () => {
    vi.spyOn(source, 'readClientTaxNumber').mockResolvedValue(null);
    const save = vi.spyOn(source, 'saveClientTaxNumber').mockResolvedValue('100000000000003');
    const user = userEvent.setup();
    renderWithProviders(<ClientTaxNumber clientId="c-1" />, {
      capabilities: ['clients.read', 'clients.write'],
    });
    await user.click(await screen.findByTitle('Click to edit'));
    await user.type(screen.getByRole('textbox'), '100000000000003{Enter}');
    await waitFor(() => expect(save).toHaveBeenCalledWith('c-1', '100000000000003'));
    expect(await screen.findByRole('note')).toHaveTextContent('start and end with 3');
  });

  it('says when the server refused the number', async () => {
    vi.spyOn(source, 'readClientTaxNumber').mockResolvedValue('300000000000003');
    vi.spyOn(source, 'saveClientTaxNumber').mockRejectedValue(new Error('tax_number:invalid'));
    const user = userEvent.setup();
    renderWithProviders(<ClientTaxNumber clientId="c-1" />, {
      capabilities: ['clients.read', 'clients.write'],
    });
    await user.click(await screen.findByTitle('Click to edit'));
    await user.clear(screen.getByRole('textbox'));
    await user.type(screen.getByRole('textbox'), '!{Enter}');
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('This is not a valid VAT number.', 'danger'));
  });

  it('cannot be edited without clients.write', async () => {
    vi.spyOn(source, 'readClientTaxNumber').mockResolvedValue('300000000000003');
    renderWithProviders(<ClientTaxNumber clientId="c-1" />, { capabilities: ['clients.read'] });
    expect(await screen.findByText('300000000000003')).toBeInTheDocument();
    expect(screen.queryByTitle('Click to edit')).toBeNull();
  });
});

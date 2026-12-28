// The All records pages: the index, one list, its panel, editing, ordering, refusals and Arabic.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import * as records from '@/lib/data-source/records';
import * as savedViews from '@/lib/data-source/saved-views';
import { RecordsIndexModule } from '@/modules/platform/records/index-page';
import { RecordsListModule } from '@/modules/platform/records/list';
import { ReferenceInput } from '@/modules/platform/records/record-edit';
import { FIELD_NAMES, RESOURCE_NAMES_AR } from '@/modules/platform/records/words';
import { Route as LegacyResourceRoute } from '@/routes/console/resources/$resource';
import { renderWithProviders } from '@/test/render';

const DOCS = 'vehicle_documents';
const ID = 'vdoc_van118_registration';

const registry = {
  steps: {
    relation: 'public.workflow_template_steps',
    label: 'Steps',
    capability_read: 'workflows.read',
    capability_write: 'workflows.write',
    reorder: { order_column: 'sequence_order', group_column: 'template_id', capability: 'workflows.write' },
    columns: [
      { key: 'name', label: 'Name' },
      { key: 'template_id', label: 'Template' },
      { key: 'sequence_order', label: 'Order' },
    ],
  },
};

function visit(search = '') {
  window.history.replaceState(null, '', `/platform/records/${DOCS}${search}`);
}

beforeEach(() => {
  localStorage.clear();
  visit();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('records index', () => {
  it('lists only what the person can read, links to own screens, and narrows by search', async () => {
    renderWithProviders(<RecordsIndexModule />, { capabilities: ['fleet.read'] });
    const item = await screen.findByTestId(`records-item-${DOCS}`);
    expect(within(item).getAllByRole('link')[0]).toHaveAttribute('href', `/platform/records/${DOCS}`);
    expect(screen.queryByTestId('records-item-settlement_batches')).not.toBeInTheDocument();
    const vehicles = screen.getByTestId('records-item-vehicles');
    expect(vehicles.querySelector('a[href="/operate/fleet/vehicles"]')).not.toBeNull();

    fireEvent.change(screen.getByTestId('records-search'), { target: { value: 'no such thing' } });
    expect(await screen.findByText('Nothing matches')).toBeInTheDocument();
  });

  it('says so when nothing is readable', () => {
    renderWithProviders(<RecordsIndexModule />, { capabilities: ['none'] });
    expect(screen.getByText('You cannot read any records yet.')).toBeInTheDocument();
  });
});

describe('records list', () => {
  it('debounces reference searches before reading matching names', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'getReadRegistry').mockReturnValue({
      organizations: {
        relation: 'public.organizations',
        capability_read: 'organizations.read',
        columns: [{ key: 'name', type: 'text' }],
      },
    });
    const list = vi.spyOn(records, 'listRecords').mockResolvedValue({
      rows: [],
      total: 0,
      isEstimate: false,
    });
    renderWithProviders(
      <ReferenceInput
        id="organization"
        value=""
        shown=""
        source={{ resource: 'organizations', names: ['name'] }}
        onChange={() => undefined}
      />,
      { capabilities: ['all'] },
    );
    const search = screen.getByRole('searchbox');
    expect(list).toHaveBeenCalledTimes(1);
    list.mockClear();

    fireEvent.change(search, { target: { value: 'a' } });
    fireEvent.change(search, { target: { value: 'ac' } });
    fireEvent.change(search, { target: { value: 'acm' } });
    expect(list).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('organizations', {
      filters: [{ op: 'or', rules: [{ key: 'name', op: 'ilike', value: '%acm%' }] }],
      limit: 25,
    });
    vi.useRealTimers();
  });

  it('asks the server for the sort, the filters and the search in the address', async () => {
    const list = vi.spyOn(records, 'listRecords');
    visit(`?f=${encodeURIComponent(JSON.stringify([{ key: 'status', op: 'eq', value: 'verified' }]))}`);
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    await screen.findAllByTestId('record-row');
    expect(list).toHaveBeenCalledWith(
      DOCS,
      expect.objectContaining({
        filters: expect.arrayContaining([{ key: 'status', op: 'eq', value: 'verified' }]) as unknown,
      }),
    );

    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: 'Issued by' }));
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        DOCS,
        expect.objectContaining({ sort: { key: 'issuer', dir: 'asc' } }),
      ),
    );
    expect(screen.getByRole('columnheader', { name: /Issued by/ })).toHaveAttribute('aria-sort', 'ascending');

    fireEvent.click(screen.getByRole('button', { name: /^Remove filter/ }));
    await waitFor(() => expect(window.location.search).toBe(''));
  });

  it('saves the filters, sort and columns as a view, and opens with the chosen one', async () => {
    const save = vi.spyOn(savedViews, 'saveListView');
    vi.spyOn(window, 'prompt').mockReturnValue('Verified');
    visit(`?f=${encodeURIComponent(JSON.stringify([{ key: 'status', op: 'eq', value: 'verified' }]))}`);
    const first = renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    const tab = await screen.findByRole('button', { name: 'Verified', pressed: true });
    expect(save).toHaveBeenCalledWith(`console:records.${DOCS}`, {
      name: 'Verified',
      config: expect.objectContaining({
        filters: [{ key: 'status', op: 'eq', value: 'verified' }],
      }) as unknown,
    });
    expect(window.location.search).toBe('');
    expect(tab).toBeInTheDocument();
    first.unmount();

    const { views } = await savedViews.listSavedViews(`console:records.${DOCS}`);
    await savedViews.setDefaultListView(`console:records.${DOCS}`, views[0]!.id);
    const list = vi.spyOn(records, 'listRecords');
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    expect(await screen.findByRole('button', { name: 'Verified', pressed: true })).toBeInTheDocument();
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        DOCS,
        expect.objectContaining({
          filters: expect.arrayContaining([{ key: 'status', op: 'eq', value: 'verified' }]) as unknown,
        }),
      ),
    );
  });

  it('shows a refusal, a missing list and a failed read as themselves', async () => {
    const denied = renderWithProviders(<RecordsListModule resourceKey={DOCS} />, {
      capabilities: ['shipments.read'],
    });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText(/fleet/i)).toBeInTheDocument();
    denied.unmount();

    const missing = renderWithProviders(<RecordsListModule resourceKey="nope" />, { capabilities: ['all'] });
    expect(screen.getAllByText('No such list').length).toBeGreaterThan(0);
    missing.unmount();

    vi.spyOn(records, 'listRecords').mockRejectedValue(new Error('down'));
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('saves only the changed field from the panel', async () => {
    visit(`?focus=${ID}`);
    const save = vi.spyOn(records, 'saveRecord').mockResolvedValue({ id: ID });
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByTestId('record-edit-open'));
    const form = screen.getByTestId('record-edit');
    fireEvent.change(within(form).getByLabelText('Issued by'), { target: { value: 'Another office' } });
    fireEvent.click(screen.getByTestId('record-save'));
    await waitFor(() => expect(save).toHaveBeenCalledWith(DOCS, ID, { issuer: 'Another office' }));
    await waitFor(() => expect(screen.queryByTestId('record-edit')).not.toBeInTheDocument());
  });

  it('keeps the form open and says why when the server refuses', async () => {
    visit(`?focus=${ID}`);
    vi.spyOn(records, 'saveRecord').mockRejectedValue(new Error('ui_update_resource_v1 capability denied'));
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByTestId('record-edit-open'));
    fireEvent.change(within(screen.getByTestId('record-edit')).getByLabelText('Issued by'), {
      target: { value: 'X' },
    });
    fireEvent.click(screen.getByTestId('record-save'));
    expect(await screen.findByText('You do not have permission to make this change.')).toBeInTheDocument();
    expect(screen.getByTestId('record-edit')).toBeInTheDocument();
  });

  it('offers no edit without the write permission', async () => {
    visit(`?focus=${ID}`);
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { capabilities: ['fleet.read'] });
    expect(await screen.findByText('Related records')).toBeInTheDocument();
    expect(screen.queryByTestId('record-edit-open')).not.toBeInTheDocument();
  });

  it('offers no edit for a resource whose fields are not marked editable', async () => {
    renderWithProviders(<RecordsListModule resourceKey="vehicle_maintenance_windows" />, {
      capabilities: ['all'],
    });
    fireEvent.click((await screen.findAllByTestId('record-row'))[0]!);
    expect(await screen.findByText('Related records')).toBeInTheDocument();
    expect(screen.queryByTestId('record-edit-open')).not.toBeInTheDocument();
  });

  it('saves a new order for the whole group', async () => {
    const rows = [
      { id: 'a', name: 'First', template_id: 't', sequence_order: 1 },
      { id: 'b', name: 'Second', template_id: 't', sequence_order: 2 },
    ];
    vi.spyOn(api, 'getReadRegistry').mockReturnValue(registry);
    vi.spyOn(records, 'listRecords').mockResolvedValue({ rows, total: 2, isEstimate: false });
    vi.spyOn(records, 'exportRecords').mockResolvedValue({ rows, isCut: false });
    vi.spyOn(records, 'getRecord').mockResolvedValue(rows[0]!);
    vi.spyOn(records, 'listRelatedResources').mockResolvedValue([]);
    const reorder = vi.spyOn(records, 'reorderRecords').mockResolvedValue();
    visit('?focus=a');
    renderWithProviders(<RecordsListModule resourceKey="steps" />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByTestId('record-order-open'));
    fireEvent.click(await screen.findByRole('button', { name: 'Move First down' }));
    fireEvent.click(screen.getByTestId('record-order-save'));
    await waitFor(() => expect(reorder).toHaveBeenCalledWith('steps', ['b', 'a']));
  });

  it('reads in Arabic', async () => {
    visit(`?focus=${ID}`);
    renderWithProviders(<RecordsListModule resourceKey={DOCS} />, { locale: 'ar', capabilities: ['all'] });
    const table = await screen.findByRole('table', { hidden: true });
    for (const header of within(table).getAllByRole('columnheader', { hidden: true }))
      expect(header.textContent).toMatch(/[\u0600-\u06ff]/);
    expect(await screen.findByText('السجلات المرتبطة')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('platformRecords.');
  });
});

it('names every resource and field in Arabic', () => {
  const missing = Object.entries(RESOURCE_NAMES_AR)
    .filter(([, name]) => !/[\u0600-\u06ff]/.test(name))
    .map(([key]) => key);
  const fields = Object.entries(FIELD_NAMES)
    .filter(([, [en, ar]]) => !en || !/[\u0600-\u06ff]/.test(ar))
    .map(([key]) => key);
  expect(missing).toEqual([]);
  expect(fields).toEqual([]);
});

describe('old resource address', () => {
  const open = (resource: string, searchStr = '') => {
    const beforeLoad = LegacyResourceRoute.options.beforeLoad as unknown as (context: unknown) => void;
    try {
      beforeLoad({
        location: { pathname: `/console/resources/${resource}`, searchStr, hash: '' },
        params: { resource },
      });
    } catch (thrown) {
      return thrown as { options?: { href?: string }; isNotFound?: boolean };
    }
    return undefined;
  };

  it('opens the records list, on the same record, when the registry holds it', () => {
    expect(open('unknown-e2e-resource')?.isNotFound).toBe(true);
    expect(open('driver_documents', '?id=r1')?.options?.href).toBe(
      '/platform/records/driver_documents?focus=r1',
    );
  });
});

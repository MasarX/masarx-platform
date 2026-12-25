import { describe, it, expect, vi } from 'vitest';
import {
  installLabelsMocks,
  REAL_GET_LOOKUPS,
  REAL_UI_LIST_RESOURCE,
  mockLabelRenderStatusLookups,
  labelTypeRows,
} from './labels.fixtures';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';

describe('LabelsModule', () => {
  installLabelsMocks();

  it('requests a route-run label and shows label_jobs plus label_artifacts readback without reloading', async () => {
    mockLabelRenderStatusLookups();
    let queued = false;
    let reprintQueued = false;
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const clipboardWriteSpy = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteSpy },
    });
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1').mockResolvedValue({
      ok: true,
      url: '/signed/labels/route-target-visible.pdf',
      expires_at: '2026-05-23T03:17:00Z',
    });
    const requestSpy = vi.spyOn(api, 'ui_request_label_generation_target_v1').mockImplementation(async () => {
      queued = true;
      return {
        ok: true,
        label_job_id: 'lj_route_target_visible',
        target_type: 'route_run',
        target_id: 'run_target_visible',
        label_type: 'route',
        status: 'pending',
        job: null,
      };
    });
    const reprintSpy = vi.spyOn(api, 'request_label_reprint').mockImplementation(async () => {
      reprintQueued = true;
      return {
        ok: true,
        label_id: 'lart_route_target_visible',
        reason: 'operator_request',
        label_job_id: 'lj_route_target_reprint_visible',
        new_version_id: null,
      };
    });
    vi.spyOn(api, 'getLookups').mockImplementation((category) => {
      if (category === 'label_reprint_reason') {
        return [{ value: 'operator_request', label: 'Operator request', is_default: true, rank: 10 }];
      }
      if (category === 'label_render_job_status') {
        return [
          {
            value: 'queued',
            label: 'Queued',
            is_default: true,
            rank: 10,
            metadata: { backend_values: ['pending', 'queued'] },
          },
          {
            value: 'completed',
            label: 'Completed',
            is_default: false,
            rank: 20,
            metadata: { backend_values: ['succeeded'] },
          },
          {
            value: 'failed',
            label: 'Failed',
            is_default: false,
            rank: 30,
            metadata: { backend_values: ['failed'] },
          },
        ];
      }
      return REAL_GET_LOOKUPS(category);
    });
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'lookup_values') {
        const rows = labelTypeRows().map((row) => ({
          ...row,
          category: 'label_type',
          sort_order: row.rank,
          status: 'active',
        }));
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'route_run_directory') {
        return Promise.resolve({
          rows: [
            {
              id: 'run_target_visible',
              organization_id: 'org_route_label',
              run_display_id: 'RUN-TARGET',
              branch_label: 'Main branch',
              status: 'planned',
              stop_count: 3,
              created_at: '2026-05-23T03:00:00Z',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        const rows = [
          ...(queued
            ? [
                {
                  id: 'lj_route_target_visible',
                  organization_id: 'org_route_label',
                  target_type: 'route_run',
                  target_id: 'run_target_visible',
                  label_type: 'route',
                  status: 'pending',
                  queued_at: '2026-05-23T03:01:00Z',
                },
              ]
            : []),
          ...(reprintQueued
            ? [
                {
                  id: 'lj_route_target_reprint_visible',
                  organization_id: 'org_route_label',
                  target_type: 'route_run',
                  target_id: 'run_target_visible',
                  label_type: 'route',
                  status: 'queued',
                  job_purpose: 'reprint',
                  reprint_reason: 'operator_request',
                  queued_at: '2026-05-23T03:03:00Z',
                  target_metadata: {
                    source_label_artifact_id: 'lart_route_target_visible',
                    source_label_job_id: 'lj_route_target_visible',
                    reprint_reason: 'operator_request',
                  },
                },
              ]
            : []),
        ];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_artifacts') {
        const rows = queued
          ? [
              {
                id: 'lart_route_target_visible',
                organization_id: 'org_route_label',
                target_type: 'route_run',
                target_id: 'run_target_visible',
                label_type: 'shipping',
                file_url: 'org_route_label/labels/lj_route_target_visible.pdf',
                source_label_job_id: 'lj_route_target_visible',
                generated_at: '2026-05-23T03:02:00Z',
              },
            ]
          : [];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_template_directory') {
        return Promise.resolve({ rows: [{ id: 'tpl_route_target', template_key: 'route' }], total: 1 });
      }
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, {
      identity: {
        user: {
          id: 'usr_route_label',
          organization_id: 'org_route_label',
          access_scope_type: 'tenant' as const,
          access_scope_id: null,
        },
        scope: { tenant: { id: 'org_route_label', label: 'Route Label Tenant', rank: 2 as const } },
        capabilities: ['labels.read', 'labels.reprint', 'labels.download'],
      },
    });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-targets'));

    const workbench = await screen.findByTestId('route-run-label-workbench');
    expect(await within(workbench).findByText('RUN-TARGET - Main branch - planned')).toBeInTheDocument();
    expect(within(workbench).getByLabelText(/Target label type/i)).toHaveValue('route');
    expect(within(workbench).queryByRole('option', { name: 'Shipping' })).not.toBeInTheDocument();
    const generateButton = within(workbench).getByRole('button', { name: /Generate target label/i });
    await waitFor(() => expect(generateButton).toBeEnabled());
    await user.click(generateButton);

    await waitFor(() => {
      expect(requestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: 'org_route_label',
          target_type: 'route_run',
          target_id: 'run_target_visible',
          label_type: 'route',
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getAllByText('Print request lj_route_target_visible').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Saved label lart_route_target_visible').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('lart_route_target_visible')).toBeInTheDocument();
    expect(screen.getAllByText('Route run').length).toBeGreaterThan(0);

    const artifactCard = screen.getByText('lart_route_target_visible').closest('.card');
    expect(artifactCard).toBeTruthy();
    await user.click(within(artifactCard as HTMLElement).getByRole('button', { name: /Open label/i }));
    await waitFor(() => {
      expect(resolverSpy).toHaveBeenCalledWith({
        resource: 'label_artifacts',
        id: 'lart_route_target_visible',
        expires_seconds: 900,
      });
    });
    expect(openSpy).toHaveBeenCalledWith(
      '/signed/labels/route-target-visible.pdf',
      '_blank',
      'noopener,noreferrer',
    );
    const handoff = await screen.findByTestId('label-download-handoff-readback');
    expect(handoff).toHaveTextContent('Status ready');
    expect(handoff).toHaveTextContent('Saved label');
    expect(handoff).toHaveTextContent('Reference lart_route_target_visible');
    expect(handoff).toHaveTextContent('Secure link ready');
    expect(handoff).toHaveTextContent('Pop-up blocked');
    expect(clipboardWriteSpy).not.toHaveBeenCalled();

    await user.click(within(artifactCard as HTMLElement).getByRole('button', { name: /Reprint label/i }));
    const composer = within(await screen.findByTestId('reprint-composer'));
    expect(composer.getByText('lart_route_target_visible')).toBeInTheDocument();
    await user.click(composer.getByRole('button', { name: /^Reprint$/ }));

    await waitFor(() => {
      expect(reprintSpy).toHaveBeenCalledWith('lart_route_target_visible', { reason: 'operator_request' });
    });
    expect(
      (await screen.findAllByText('Print request lj_route_target_reprint_visible')).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('Saved label pending').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Previous saved label lart_route_target_visible').length).toBeGreaterThan(0);
    await user.click(screen.getByTestId('labels-tab-queue'));
    expect(await screen.findByText('lj_route_target_reprint_visible')).toBeInTheDocument();
  });

  it('requests a warehouse-transfer label through the same target-label workbench', async () => {
    mockLabelRenderStatusLookups();
    let queued = false;
    const requestSpy = vi.spyOn(api, 'ui_request_label_generation_target_v1').mockImplementation(async () => {
      queued = true;
      return {
        ok: true,
        label_job_id: 'lj_transfer_target_visible',
        target_type: 'warehouse_transfer',
        target_id: 'wtr_target_visible',
        label_type: 'transfer',
        status: 'pending',
        job: null,
      };
    });
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'lookup_values') {
        const rows = labelTypeRows().map((row) => ({
          ...row,
          category: 'label_type',
          sort_order: row.rank,
          status: 'active',
        }));
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'route_run_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'handling_units') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'warehouse_transfer_summary') {
        return Promise.resolve({
          rows: [
            {
              id: 'wtr_target_visible',
              organization_id: 'org_transfer_label',
              transfer_code: 'WTR-TARGET',
              status: 'in_transit',
              item_count: 4,
              updated_at: '2026-05-23T03:10:00Z',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        const rows = queued
          ? [
              {
                id: 'lj_transfer_target_visible',
                organization_id: 'org_transfer_label',
                target_type: 'warehouse_transfer',
                target_id: 'wtr_target_visible',
                label_type: 'transfer',
                status: 'pending',
                queued_at: '2026-05-23T03:11:00Z',
              },
            ]
          : [];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_artifacts') {
        const rows = queued
          ? [
              {
                id: 'lart_transfer_target_visible',
                organization_id: 'org_transfer_label',
                target_type: 'warehouse_transfer',
                target_id: 'wtr_target_visible',
                label_type: 'transfer',
                file_url: 'org_transfer_label/labels/lj_transfer_target_visible.pdf',
                source_label_job_id: 'lj_transfer_target_visible',
                generated_at: '2026-05-23T03:12:00Z',
              },
            ]
          : [];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_template_directory') {
        return Promise.resolve({ rows: [{ id: 'tpl_transfer_target', template_key: 'transfer' }], total: 1 });
      }
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, {
      identity: {
        user: {
          id: 'usr_transfer_label',
          organization_id: 'org_transfer_label',
          access_scope_type: 'tenant' as const,
          access_scope_id: null,
        },
        scope: { tenant: { id: 'org_transfer_label', label: 'Transfer Label Tenant', rank: 2 as const } },
        capabilities: ['labels.read', 'labels.reprint'],
      },
    });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-targets'));

    const workbench = await screen.findByTestId('route-run-label-workbench');
    await user.selectOptions(within(workbench).getByLabelText(/Label target type/i), 'warehouse_transfer');
    expect(await within(workbench).findByText('WTR-TARGET - in transit - 4 items')).toBeInTheDocument();
    await waitFor(() => {
      expect(within(workbench).getByRole('button', { name: /Generate target label/i })).toBeEnabled();
    });
    await user.click(within(workbench).getByRole('button', { name: /Generate target label/i }));

    await waitFor(() => {
      expect(requestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: 'org_transfer_label',
          target_type: 'warehouse_transfer',
          target_id: 'wtr_target_visible',
          label_type: 'transfer',
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getAllByText('Print request lj_transfer_target_visible').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Saved label lart_transfer_target_visible').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('lart_transfer_target_visible')).toBeInTheDocument();
  });

  it('requests a handling-unit label through the same target-label workbench', async () => {
    mockLabelRenderStatusLookups();
    let queued = false;
    const requestSpy = vi.spyOn(api, 'ui_request_label_generation_target_v1').mockImplementation(async () => {
      queued = true;
      return {
        ok: true,
        label_job_id: 'lj_unit_target_visible',
        target_type: 'handling_unit',
        target_id: 'hu_target_visible',
        label_type: 'container',
        status: 'pending',
        job: null,
      };
    });
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'lookup_values') {
        const rows = labelTypeRows().map((row) => ({
          ...row,
          category: 'label_type',
          sort_order: row.rank,
          status: 'active',
        }));
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'route_run_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'warehouse_transfer_summary') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'handling_units') {
        return Promise.resolve({
          rows: [
            {
              id: 'hu_target_visible',
              organization_id: 'org_unit_label',
              code: 'HU-TARGET',
              unit_type: 'bag',
              status: 'open',
              branch_id: 'branch_unit_label',
              created_at: '2026-05-23T03:20:00Z',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        const rows = queued
          ? [
              {
                id: 'lj_unit_target_visible',
                organization_id: 'org_unit_label',
                target_type: 'handling_unit',
                target_id: 'hu_target_visible',
                label_type: 'container',
                status: 'pending',
                queued_at: '2026-05-23T03:21:00Z',
              },
            ]
          : [];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_artifacts') {
        const rows = queued
          ? [
              {
                id: 'lart_unit_target_visible',
                organization_id: 'org_unit_label',
                target_type: 'handling_unit',
                target_id: 'hu_target_visible',
                label_type: 'container',
                file_url: 'org_unit_label/labels/lj_unit_target_visible.pdf',
                source_label_job_id: 'lj_unit_target_visible',
                generated_at: '2026-05-23T03:22:00Z',
              },
            ]
          : [];
        return Promise.resolve({ rows, total: rows.length });
      }
      if (resource === 'label_template_directory') {
        return Promise.resolve({ rows: [{ id: 'tpl_unit_target', template_key: 'container' }], total: 1 });
      }
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, {
      identity: {
        user: {
          id: 'usr_unit_label',
          organization_id: 'org_unit_label',
          access_scope_type: 'tenant' as const,
          access_scope_id: null,
        },
        scope: { tenant: { id: 'org_unit_label', label: 'Unit Label Tenant', rank: 2 as const } },
        capabilities: ['labels.read', 'labels.reprint'],
      },
    });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-targets'));

    const workbench = await screen.findByTestId('route-run-label-workbench');
    await user.selectOptions(within(workbench).getByLabelText(/Label target type/i), 'handling_unit');
    expect(await within(workbench).findByText('HU-TARGET - bag - open')).toBeInTheDocument();
    await waitFor(() => {
      expect(within(workbench).getByRole('button', { name: /Generate target label/i })).toBeEnabled();
    });
    await user.click(within(workbench).getByRole('button', { name: /Generate target label/i }));

    await waitFor(() => {
      expect(requestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: 'org_unit_label',
          target_type: 'handling_unit',
          target_id: 'hu_target_visible',
          label_type: 'container',
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getAllByText('Print request lj_unit_target_visible').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Saved label lart_unit_target_visible').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('lart_unit_target_visible')).toBeInTheDocument();
  });
});

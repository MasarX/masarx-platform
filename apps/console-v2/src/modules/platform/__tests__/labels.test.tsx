import { describe, it, expect, vi } from 'vitest';
import { installLabelsMocks, REAL_GET_LOOKUPS, REAL_UI_LIST_RESOURCE, mockLabelRenderStatusLookups } from './labels.fixtures';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { LabelsModule, labelReprintDisabledReason, resolveLabelReprintTarget } from '@/modules/platform/labels';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';

describe('LabelsModule', () => {
  installLabelsMocks();

  it.each(['label_jobs', 'labels'])('shows the print request for a focused %s record', async (resource) => {
    const previousUrl = window.location.href;
    const job = { id: 'focused-print-request', label_id: 'focused-label', status: 'queued' };
    const id = resource === 'label_jobs' ? job.id : job.label_id;
    window.history.replaceState(null, '', `/platform/labels?legacy_resource=${resource}&legacy_focus=${id}`);
    const getResource = vi.spyOn(api, 'ui_get_resource_v1').mockImplementation(async (key, recordId) => (
      key === 'label_jobs' && recordId === job.id ? job as never : null
    ));
    const listResources = vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (key, options) => {
      if (key === 'label_jobs' && options?.filter?.label_id === job.label_id) {
        return { rows: [job], total: 1, page: 0, page_size: 1 } as never;
      }
      return REAL_UI_LIST_RESOURCE(key, options);
    });

    try {
      renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

      expect(await screen.findByRole('cell', { name: job.id })).toBeInTheDocument();
      if (resource === 'label_jobs') expect(getResource).toHaveBeenCalledWith('label_jobs', job.id);
      else expect(listResources).toHaveBeenCalledWith('label_jobs', { filter: { label_id: job.label_id } });
    } finally {
      window.history.replaceState(null, '', previousUrl);
    }
  });

  it('renders the print queue section with status filter chips', async () => {
    mockLabelRenderStatusLookups();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    expect(await screen.findByTestId('labels-status-all')).toBeInTheDocument();
    expect(screen.getByTestId('labels-status-queued')).toBeInTheDocument();
    expect(screen.getByTestId('labels-status-completed')).toBeInTheDocument();
    expect(screen.getByTestId('labels-status-failed')).toBeInTheDocument();
  });

  it('clicking a status filter highlights it', async () => {
    mockLabelRenderStatusLookups();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    const completed = await screen.findByTestId('labels-status-completed');
    fireEvent.click(completed);
    expect(completed.className).toContain('is-active');
  });

  it('does not surface a synthetic-id "Reprint (synthetic)" header CTA (W38 closure)', async () => {
    // W38-PLATFORM closure: the previous "Reprint (synthetic)" header
    // Button — which fired openReprint(['lbl_synth']) with a hardcoded
    // synthetic label_id — was removed because it could not bind to a
    // real label_job at click time. Per-row Reprint flows already exist
    // in the rowActions wired to the canonical r.id (single-row +
    // bulk-selection). This regression guard keeps the synthetic-id CTA
    // from coming back.
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.write', 'all'] });
    expect(
      screen.queryByRole('button', { name: /Reprint \(synthetic\)/i }),
    ).toBeNull();
  });

  it('filters completed label render jobs using the canonical succeeded backend status', async () => {
    mockLabelRenderStatusLookups();
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [
            { id: 'job_pending', status: 'pending', target_type: 'shipment', target_id: 'shp_pending' },
            { id: 'job_succeeded', status: 'succeeded', target_type: 'shipment', target_id: 'shp_succeeded' },
          ],
          total: 2,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

    expect(await screen.findByText('job_succeeded')).toBeInTheDocument();
    await user.click(screen.getByTestId('labels-status-completed'));

    expect(screen.getByText('job_succeeded')).toBeInTheDocument();
    expect(screen.queryByText('job_pending')).toBeNull();
    expect(screen.getByText('1/2')).toBeInTheDocument();
  });

  it('refreshes active print queue jobs from backend completion without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockLabelRenderStatusLookups();
    let labelJobReads = 0;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        labelJobReads += 1;
        return Promise.resolve({
          rows: [{
            id: 'ljob_plugin_render_live_refresh',
            status: labelJobReads > 1 ? 'succeeded' : 'pending',
            target_type: 'shipment',
            target_id: 'shp_plugin_render_live_refresh',
            output_file_url: labelJobReads > 1 ? '08d59e17/labels/ljob_plugin_render_live_refresh.pdf' : null,
            completed_at: labelJobReads > 1 ? '2026-05-22T20:05:00Z' : null,
          }],
          total: 1,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const liveJobCell = await screen.findByText('ljob_plugin_render_live_refresh');
    expect(liveJobCell).toBeInTheDocument();
    const liveJobRow = liveJobCell.closest('tr');
    expect(liveJobRow).toBeTruthy();
    const pollAdvanceMs = 2_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollAdvanceMs);
    });
    await waitFor(() => {
      expect(within(liveJobRow as HTMLElement).getByText('Completed')).toBeInTheDocument();
    }, { timeout: 3_500 - pollAdvanceMs });
    expect(labelJobReads).toBeGreaterThan(1);
  });

  it('resolves print-queue reprints to canonical labels.id, not label_jobs.id', () => {
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_direct', label_id: 'lbl_direct', shipment_id: 'shp_1' },
        [{ id: 'lbl_direct', shipment_id: 'shp_1', active_version_id: 'lv_direct' }],
      )?.labelId,
    ).toBe('lbl_direct');
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_lookup', target_id: 'shp_2' },
        [{ id: 'lbl_lookup', shipment_id: 'shp_2', active_version_id: 'lv_active' }],
      )?.labelId,
    ).toBe('lbl_lookup');
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_manifest', target_id: 'run_2845', target_metadata: { manifest_kind: 'partner_handover' } },
        [{ id: 'lbl_wrong', shipment_id: 'run_2845', active_version_id: 'lv_wrong' }],
      ),
    ).toBeNull();
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_canonical_transfer', target_type: 'warehouse_transfer', target_id: 'wtr_1' },
        [{ id: 'lbl_wrong_transfer', shipment_id: 'wtr_1', active_version_id: 'lv_wrong_transfer' }],
      ),
    ).toBeNull();
  });

  it('does not resolve reprint targets without an active label version', () => {
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_direct_inactive', label_id: 'lbl_inactive', shipment_id: 'shp_1' },
        [{ id: 'lbl_inactive', shipment_id: 'shp_1', active_version_id: null }],
      ),
    ).toBeNull();
    expect(
      resolveLabelReprintTarget(
        { id: 'lj_lookup_inactive', target_id: 'shp_2' },
        [{ id: 'lbl_lookup_inactive', shipment_id: 'shp_2', active_version_id: null }],
      ),
    ).toBeNull();
    expect(
      labelReprintDisabledReason(
        { id: 'lj_direct_inactive', label_id: 'lbl_inactive', shipment_id: 'shp_1' },
        [{ id: 'lbl_inactive', shipment_id: 'shp_1', active_version_id: null }],
      ),
    ).toBe('Label lbl_inactive has no active version');
    expect(
      labelReprintDisabledReason(
        { id: 'lj_lookup_inactive', target_id: 'shp_2' },
        [{ id: 'lbl_lookup_inactive', shipment_id: 'shp_2', active_version_id: null }],
      ),
    ).toBe('Shipment shp_2 labels have no active version');
  });

  it('print-queue Reprint calls request_label_reprint with the resolved shipment label id', async () => {
    const spy = vi.spyOn(api, 'request_label_reprint').mockResolvedValue({
      ok: true,
      label_id: 'lbl_shp_9381247_1',
      reason: 'operator_request',
      label_job_id: 'ljob_reprint_test',
      new_version_id: null,
    });
    vi.spyOn(api, 'getLookups').mockImplementation((category) => (
      category === 'label_reprint_reason'
        ? [{ value: 'operator_request', label: 'Operator request', is_default: true, rank: 10 }]
        : REAL_GET_LOOKUPS(category)
    ));
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.reprint', 'all'] });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-queue'));

    const jobCell = await screen.findByText('lj_8821');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    await user.click(await screen.findByRole('option', { name: /Reprint/i }));

    expect(await screen.findByTestId('reprint-composer')).toBeInTheDocument();
    expect(screen.getByText('lbl_shp_9381247_1')).toBeInTheDocument();
    const composer = within(screen.getByTestId('reprint-composer'));
    expect((composer.getByRole('combobox') as HTMLSelectElement).value).toBe('operator_request');
    const submit = composer.getByRole('button', { name: /^Reprint$/ });
    expect(submit).not.toBeDisabled();
    submit.click();

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('lbl_shp_9381247_1', { reason: 'operator_request' });
    });
  });

  it('shows the backend-refreshed reprint job in the same screen after submit', async () => {
    let reprintQueued = false;
    vi.spyOn(api, 'getLookups').mockImplementation((category) => {
      if (category === 'label_reprint_reason') {
        return [{ value: 'operator_request', label: 'Operator request', is_default: true, rank: 10 }];
      }
      if (category === 'label_render_job_status') {
        return [
          { value: 'queued', label: 'Queued', is_default: true, rank: 10, metadata: { backend_values: ['pending'] } },
          { value: 'completed', label: 'Completed', is_default: false, rank: 20, metadata: { backend_values: ['succeeded'] } },
          { value: 'failed', label: 'Failed', is_default: false, rank: 30, metadata: { backend_values: ['failed'] } },
        ];
      }
      return REAL_GET_LOOKUPS(category);
    });
    vi.spyOn(api, 'request_label_reprint').mockImplementation(async () => {
      reprintQueued = true;
      return {
        ok: true,
        label_id: 'lbl_shp_9381247_1',
        reason: 'operator_request',
        label_job_id: 'lj_reprint_visible',
        new_version_id: null,
      };
    });
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'labels') {
        return Promise.resolve({
          rows: [{ id: 'lbl_shp_9381247_1', shipment_id: 'shp_9381247', active_version_id: 'lv_active' }],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        const rows = [
          {
            id: 'lj_8821',
            label_id: 'lbl_shp_9381247_1',
            target_type: 'shipment',
            target_id: 'shp_9381247',
            source_label_version_id: 'lv_original_reprint_source',
            status: 'completed',
            queued_at: '2026-05-12T00:00:00Z',
            completed_at: '2026-05-12T00:01:00Z',
          },
          ...(reprintQueued
            ? [{
              id: 'lj_reprint_visible',
              label_id: 'lbl_shp_9381247_1',
              target_type: 'shipment',
              target_id: 'shp_9381247',
              source_label_version_id: 'lv_reprint_source_visible',
              status: 'queued',
              queued_at: '2026-05-12T00:02:00Z',
              target_metadata: { reprint_reason: 'operator_request' },
            }]
            : []),
        ];
        return Promise.resolve({ rows, total: rows.length });
      }
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.reprint'] });

    expect(await screen.findByText('lj_8821')).toBeInTheDocument();
    expect(screen.queryByText('lj_reprint_visible')).not.toBeInTheDocument();
    const jobRow = screen.getByText('lj_8821').closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    await user.click(await screen.findByRole('option', { name: /Reprint/i }));
    await user.click(within(await screen.findByTestId('reprint-composer')).getByRole('button', { name: /^Reprint$/ }));

    const reprintJobCell = await screen.findByText('lj_reprint_visible');
    expect(reprintJobCell).toBeInTheDocument();
    const reprintJobRow = reprintJobCell.closest('tr');
    expect(reprintJobRow).toBeTruthy();
    expect(within(reprintJobRow as HTMLElement).getByText('queued')).toBeInTheDocument();
    expect(within(reprintJobRow as HTMLElement).getByText('Source version lv_reprint_source_visible')).toBeInTheDocument();
  });

  it('label open action opens the completed label URL', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const clipboardWriteSpy = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteSpy },
    });
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1').mockResolvedValue({
      ok: true,
      url: '/signed/labels/shp_9381247-1.pdf',
      expires_at: '2026-05-12T00:15:00Z',
    });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const latestCard = await screen.findByTestId('label-print-handoff-latest-job');
    await waitFor(() => expect(latestCard).toHaveTextContent(/Latest completed label/));

    const jobCell = await screen.findByText('lj_8821');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    await user.click(await screen.findByRole('option', { name: /Open label/i }));

    await waitFor(() => {
      expect(resolverSpy).toHaveBeenCalledWith({
        resource: 'label_jobs',
        id: 'lj_8821',
        expires_seconds: 900,
      });
    });
    expect(openSpy).toHaveBeenCalledWith('/signed/labels/shp_9381247-1.pdf', '_blank', 'noopener,noreferrer');
    const handoff = await screen.findByTestId('label-download-handoff-readback');
    expect(handoff).toHaveAttribute('data-handoff-resource', 'label_jobs');
    expect(handoff).toHaveTextContent('Status ready');
    expect(handoff).toHaveTextContent('Print request');
    expect(handoff).toHaveTextContent('Reference lj_8821');
    expect(handoff).toHaveTextContent('Secure link ready');
    expect(handoff).toHaveTextContent('Pop-up blocked');
    expect(clipboardWriteSpy).not.toHaveBeenCalled();
  });

  it('opens the latest completed label from the visible print-queue handoff card', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1').mockResolvedValue({
      ok: true,
      url: '/signed/labels/shp_9381247-1.pdf',
      expires_at: '2026-05-12T00:15:00Z',
    });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const latestCard = await screen.findByTestId('label-print-handoff-latest-job');
    await user.click(within(latestCard).getByRole('button', { name: /Open label/i }));

    await waitFor(() => {
      expect(resolverSpy).toHaveBeenCalledWith({
        resource: 'label_jobs',
        id: 'lj_8818',
        expires_seconds: 900,
      });
    });
    expect(openSpy).toHaveBeenCalledWith('/signed/labels/shp_9381247-1.pdf', '_blank', 'noopener,noreferrer');
    const handoff = await screen.findByTestId('label-download-handoff-readback');
    expect(handoff).toHaveAttribute('data-handoff-resource', 'label_jobs');
    expect(handoff).toHaveTextContent('Print request');
    expect(handoff).toHaveTextContent('Reference lj_8818');
    expect(handoff).toHaveTextContent('Print request lj_8818');
  });

  it('shows failed print-queue handoff readback when the signed URL resolver fails', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1').mockRejectedValue(
      new Error('signed URL denied'),
    );
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const latestCard = await screen.findByTestId('label-print-handoff-latest-job');
    await user.click(within(latestCard).getByRole('button', { name: /Open label/i }));

    const handoff = await screen.findByTestId('label-download-handoff-readback');
    await waitFor(() => {
      expect(handoff).toHaveTextContent('Status failed');
    });
    expect(handoff).toHaveAttribute('data-handoff-resource', 'label_jobs');
    expect(handoff).toHaveTextContent('Print request');
    expect(handoff).toHaveTextContent('Secure download could not be prepared. Check access or try again.');
    expect(resolverSpy).toHaveBeenCalledWith({
      resource: 'label_jobs',
      id: 'lj_8818',
      expires_seconds: 900,
    });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('gates label download when the operator lacks labels.download', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1');
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

    const jobCell = await screen.findByText('lj_8821');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    const option = await screen.findByRole('option', { name: /Open label/i });

    expect(option).toHaveClass('is-disabled');
    fireEvent.click(option);
    expect(resolverSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('label-download-handoff-readback')).not.toBeInTheDocument();
  });

  it('renders readable print-queue target lineage instead of raw metadata blobs', async () => {
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

    await screen.findByText('lj_8821');
    expect(screen.getAllByText('Shipment shp_9381247').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Box 1').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Route run run_2845').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Partner Handover/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/manifest_kind=partner_handover/i)).toBeNull();
    expect(screen.getAllByText('Warehouse transfer wtr_2026_0481').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Transfer Summary/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/manifest_kind=transfer_summary/i)).toBeNull();
  });

  it('surfaces retrying label failures with readable reason and attempts in the print queue', async () => {
    mockLabelRenderStatusLookups();
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [{
            id: 'lj_retry_failed',
            target_type: 'shipment',
            target_id: 'shp_retry_failed',
            status: 'pending',
            error_reason: 'render_failure',
            attempts: 1,
            max_attempts: 5,
            scheduled_at: '2026-05-24T09:30:00Z',
            updated_at: '2026-05-24T09:25:00Z',
            renderer_metadata: {
              error: {
                reason: 'render_failure',
                message: 'Unable to resolve shipment-box barcode for label job lj_retry_failed',
              },
            },
          }],
          total: 1,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

    const failureCard = await screen.findByTestId('label-print-failure-readback');
    expect(failureCard).toHaveAttribute('data-label-job-id', 'lj_retry_failed');
    expect(failureCard).toHaveAttribute('data-label-job-status', 'pending');
    await waitFor(() => {
      expect(failureCard).toHaveTextContent(/Latest label failure/);
      expect(failureCard).toHaveTextContent(/Print request\s+lj_retry_failed/);
      expect(failureCard).toHaveTextContent(/Status\s+pending/);
      expect(failureCard).toHaveTextContent(/Attempts\s+1\/5/);
      expect(failureCard).toHaveTextContent(/Unable to resolve shipment-box barcode for print request lj_retry_failed/);
    });

    const jobRow = screen.getByText('lj_retry_failed').closest('tr');
    expect(jobRow).toBeTruthy();
    expect(within(jobRow as HTMLElement).getByText(
      'Unable to resolve shipment-box barcode for print request lj_retry_failed',
    )).toBeInTheDocument();

    await user.click(screen.getByTestId('labels-status-failed'));
    expect(screen.getByText('lj_retry_failed')).toBeInTheDocument();
    expect(screen.getByTestId('label-print-failure-readback')).toHaveTextContent(/Print request\s+lj_retry_failed/);
  });

  it('disables queued labels until backend completion and a download URL exist', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const jobCell = await screen.findByText('lj_8819');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    const option = await screen.findByRole('option', { name: /Open label/i });

    expect(option).toHaveClass('is-disabled');
    expect(option).toHaveTextContent('Saved label is not completed or missing its download link');
    fireEvent.click(option);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('does not expose completed print-job handoff actions until backend label URLs are present', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [{
            id: 'lj_completed_without_url',
            label_id: 'lbl_without_url',
            target_type: 'shipment',
            target_id: 'shp_without_url',
            status: 'completed',
            completed_at: '2026-05-12T00:01:00Z',
            output_file_url: null,
            file_url: null,
          }],
          total: 1,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const resolverSpy = vi.spyOn(api, 'resolve_resource_download_url_v1');
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const jobCell = await screen.findByText('lj_completed_without_url');
    expect(screen.queryByTestId('label-print-handoff-latest-job')).not.toBeInTheDocument();
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    const option = await screen.findByRole('option', { name: /Open label/i });

    expect(option).toHaveClass('is-disabled');
    expect(option).toHaveTextContent('Saved label is not completed or missing its download link');
    fireEvent.click(option);
    expect(resolverSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('uses the newest completed label by backend completion time', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [
            {
              id: 'lj_older_completed_url',
              label_id: 'lbl_older_url',
              target_type: 'shipment',
              target_id: 'shp_older_url',
              status: 'completed',
              completed_at: '2026-05-12T00:01:00Z',
              output_file_url: 'labels/older.pdf',
            },
            {
              id: 'lj_newest_completed_url',
              label_id: 'lbl_newest_url',
              target_type: 'shipment',
              target_id: 'shp_newest_url',
              status: 'completed',
              completed_at: '2026-05-13T00:01:00Z',
              output_file_url: 'labels/newest.pdf',
            },
          ],
          total: 2,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.download'] });

    const latestCard = await screen.findByTestId('label-print-handoff-latest-job');
    await waitFor(() => expect(latestCard).toHaveTextContent(/Print request\s+lj_newest_completed_url/));
    expect(latestCard).not.toHaveTextContent('Print request lj_older_completed_url');
  });

  it('disables print-queue reprint for jobs without an active shipment label', async () => {
    const spy = vi.spyOn(api, 'request_label_reprint');
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.reprint'] });

    const jobCell = await screen.findByText('lj_8819');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    const option = await screen.findByRole('option', { name: /Reprint/i });

    expect(option).toHaveClass('is-disabled');
    expect(option).toHaveTextContent('Reprint requires a shipment label target');
    fireEvent.click(option);
    expect(screen.queryByTestId('reprint-composer')).not.toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows same-context reprint blocked readback for shipment jobs without an active label', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [{
            id: 'lj_no_active_label',
            shipment_id: 'shp_no_active_label',
            target_type: 'shipment',
            target_id: 'shp_no_active_label',
            status: 'pending',
            updated_at: '2026-05-24T09:30:00Z',
          }],
          total: 1,
        });
      }
      if (resource === 'labels') {
        return Promise.resolve({
          rows: [{ id: 'lbl_no_active_label', shipment_id: 'shp_no_active_label', active_version_id: null }],
          total: 1,
        });
      }
      if (resource === 'label_template_directory') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.reprint'] });

    const blocked = await screen.findByTestId('label-reprint-blocked-readback');
    expect(blocked).toHaveAttribute('data-label-job-id', 'lj_no_active_label');
    expect(blocked).toHaveTextContent('Latest blocked reprint');
    await waitFor(() => expect(blocked).toHaveTextContent(/Print request\s+lj_no_active_label/));
    expect(blocked).toHaveTextContent('Shipment shp_no_active_label labels have no active version');

    const jobRow = screen.getByText('lj_no_active_label').closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('button', { name: /Row actions/ }));
    const option = await screen.findByRole('option', { name: /Reprint/i });
    expect(option).toHaveClass('is-disabled');
    expect(option).toHaveTextContent('Shipment shp_no_active_label labels have no active version');
  });

  it('disables bulk reprint when selected jobs have no active shipment label readback', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'labels.reprint'] });

    const jobCell = await screen.findByText('lj_8819');
    const jobRow = jobCell.closest('tr');
    expect(jobRow).toBeTruthy();
    await user.click(within(jobRow as HTMLElement).getByRole('checkbox'));

    const bulkReprint = screen.getByRole('button', { name: /^Reprint$/i });
    expect(bulkReprint).toBeDisabled();
    expect(bulkReprint).toHaveAttribute('title', 'Reprint requires a shipment label target');
  });

  it('shows a denied state when the operator lacks labels.read', async () => {
    const listSpy = vi.spyOn(api, 'ui_list_resource_v1');

    renderWithProviders(<LabelsModule />, { capabilities: [] });

    expect(await screen.findByText('You cannot view this here')).toBeInTheDocument();
    expect(screen.getByText('You do not have permission to view labels & templates.')).toBeInTheDocument();
    expect(screen.getByText('Labels Read permission required')).toBeInTheDocument();

    const requestedResources = listSpy.mock.calls.map(([resource]) => resource);
    expect(requestedResources).not.toContain('label_jobs');
    expect(requestedResources).not.toContain('labels');
    expect(requestedResources).not.toContain('label_template_directory');
    expect(requestedResources).not.toContain('lookup_values');
  });

  it('shows an actionable print queue error when label_jobs readback fails', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_jobs') return Promise.reject(new Error('RLS denied label_jobs'));
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });

    expect(await screen.findByText('Print queue did not load')).toBeInTheDocument();
    await waitFor(() => {
      expect(document.body).toHaveTextContent('The print queue could not be loaded');
    });
    expect(screen.queryByText('RLS denied label_jobs')).toBeNull();
  });
});

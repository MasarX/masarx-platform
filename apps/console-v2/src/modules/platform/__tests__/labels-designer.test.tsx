import { describe, it, expect, vi } from 'vitest';
import {
  installLabelsMocks,
  REAL_GET_LOOKUPS,
  REAL_UI_LIST_RESOURCE,
  mockLabelRenderStatusLookups,
  labelTypeRows,
  mockLabelDesignerFieldCatalog,
  openLabelDesignComposer,
  openSharedDesignerCodeTab,
  readSharedDesignerJson,
  returnToSharedDesignerVisualTab,
  labelDesignIdentity,
} from './labels.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';

describe('LabelsModule', () => {
  installLabelsMocks();

  it('surfaces Label Designer as a visible webapp workbench with the inline studio open by default', async () => {
    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const workbench = await screen.findByTestId('label-designer-workbench');
    expect(within(workbench).getByText('Visual label designer')).toBeInTheDocument();
    expect(within(workbench).getByText('tenant scoped')).toBeInTheDocument();
    expect(await screen.findByTestId('label-designer-inline-studio')).toBeInTheDocument();
    expect(await screen.findByTestId('label-design-composer')).toBeInTheDocument();
    expect(within(workbench).getByText('designer open')).toBeInTheDocument();
    // The label comes first; scope and printer sit after it, at the side.
    const side = within(workbench).getByTestId('label-designer-side');
    expect(within(side).getByLabelText('Design publish scope')).toBeInTheDocument();
    const order = screen.getByTestId('label-designer-inline-studio').compareDocumentPosition(side);
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(workbench).queryByRole('button', { name: /Open Label Designer/i })).not.toBeInTheDocument();
  });

  it('shows redacted renderer provider and printer readiness readback for the active label scope', async () => {
    vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockResolvedValue({
      ok: true,
      scope: { scope_type: 'tenant', scope_id: 'org_label_designer' },
      renderer_provider: {
        status: 'ready',
        provider_name: 'local_label_renderer',
        invoke_url: 'http://127.0.0.1:54321/functions/v1/label-renderer?redacted=query',
        invoke_secret: 'redacted',
        timeout_ms: '30000',
      },
      render_policy: {
        status: 'ready',
        missing: [],
        value: {
          header_brand_mode: 'logo',
          arabic: { enabled: true },
          barcode: { gate_mode: 'warn_only' },
        },
      },
      print_profile: {
        status: 'ready',
        missing: [],
        value: {
          profile_key: 'default_203dpi',
          dpi: 203,
          media: { kind: 'thermal', width_inch: 4, height_inch: 6 },
          barcode: { target_module_width_dots: 2 },
        },
      },
      printer_certification: {
        status: 'missing',
        missing: ['printer_certification'],
        evidence: {},
      },
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const card = await screen.findByTestId('label-renderer-readiness-card');
    await waitFor(() => {
      expect(card).toHaveAttribute('data-renderer-provider-status', 'ready');
      expect(card).toHaveAttribute('data-printer-certification-status', 'missing');
    });
    expect(within(card).getByText('Renderer and printer readiness')).toBeInTheDocument();
    expect(within(card).getByText(/Provider Local Label Renderer/)).toBeInTheDocument();
    expect(within(card).getByText(/Secret redacted/)).toBeInTheDocument();
    expect(card).not.toHaveTextContent('EXAMPLE_PASSWORD');
    expect(card).not.toHaveTextContent('super-secret');
    expect(within(card).getByText(/Profile Default 203dpi/)).toBeInTheDocument();
    expect(within(card).getByText(/DPI 203/)).toBeInTheDocument();
    expect(within(card).getByText(/Brand Logo/)).toBeInTheDocument();
    expect(within(card).getByText(/Barcode Warn Only/)).toBeInTheDocument();
    expect(within(card).getByText(/Missing Printer Certification/)).toBeInTheDocument();
  });

  it('uses the selected active tenant for platform label designer readiness and drafts', async () => {
    const platformActiveTenantIdentity: IdentityProviderMockValue = {
      user: {
        id: 'usr_platform_label_designer',
        organization_id: 'org_platform_home',
        access_scope_type: 'platform' as const,
        access_scope_id: null,
      },
      scope: { tenant: { id: 'org_active_tenant_labels', label: 'Active Tenant Labels', rank: 2 as const } },
      capabilities: ['labels.read', 'label_design.read', 'label_design.write'],
    };
    const readinessSpy = vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockResolvedValue({
      ok: true,
      scope: { scope_type: 'tenant', scope_id: 'org_active_tenant_labels' },
      renderer_provider: {
        status: 'ready',
        provider_name: 'local_label_renderer',
        invoke_secret: 'redacted',
      },
      render_policy: {
        status: 'ready',
        missing: [],
        value: { header_brand_mode: 'logo' },
      },
      print_profile: {
        status: 'ready',
        missing: [],
        value: { profile_key: 'default_203dpi', dpi: 203 },
      },
      printer_certification: {
        status: 'ready',
        missing: [],
        evidence: { certification_id: 'cert_active_tenant', result: 'passed' },
      },
    });
    const catalogSpy = vi.spyOn(api, 'label_designer_get_field_catalog').mockResolvedValue({
      ok: true,
      value: {
        version: 1,
        fields: [
          {
            key: 'tracking_number',
            value_path: 'tracking_number',
            label_en: 'Tracking Number',
            group: 'Shipment',
            data_type: 'string',
            example: 'DXX123456789',
          },
        ],
      },
    });
    const listSpy = vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });

    renderWithProviders(<LabelsModule />, { identity: platformActiveTenantIdentity });

    const studio = await screen.findByTestId('label-designer-inline-studio');
    await waitFor(() => {
      expect(readinessSpy).toHaveBeenCalledWith('tenant', 'org_active_tenant_labels');
      expect(catalogSpy).toHaveBeenCalledWith('tenant', 'org_active_tenant_labels');
      expect(listSpy).toHaveBeenCalledWith('tenant', 'org_active_tenant_labels');
    });
    expect(within(studio).getByText('tenant: Active Tenant Labels')).toBeInTheDocument();
    expect(screen.queryByText('tenant scope_id must equal organization_id')).not.toBeInTheDocument();
  });

  it('fails visibly when renderer provider and print certification readiness are missing', async () => {
    vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockResolvedValue({
      ok: true,
      scope: { scope_type: 'tenant', scope_id: 'org_label_designer' },
      renderer_provider: {
        status: 'missing',
        error: 'resolve_label_renderer_invoke_config_v1: provider invoke configuration not activated',
      },
      render_policy: {
        status: 'missing',
        missing: ['header_brand_mode'],
        value: {},
      },
      print_profile: {
        status: 'missing',
        missing: ['profile_key', 'dpi'],
        value: {},
      },
      printer_certification: {
        status: 'missing',
        missing: ['printer_certification'],
        evidence: {},
      },
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const card = await screen.findByTestId('label-renderer-readiness-card');
    await waitFor(() => {
      expect(card).toHaveAttribute('data-renderer-provider-status', 'missing');
      expect(card).toHaveAttribute('data-render-policy-status', 'missing');
      expect(card).toHaveAttribute('data-print-profile-status', 'missing');
    });
    expect(card).toHaveTextContent('Label renderer provider needs attention');
    expect(card).toHaveTextContent('Missing Profile Key, DPI');
    expect(card).toHaveTextContent('Missing Printer Certification');
  });

  it('records printer certification evidence and reconciles readiness without a reload', async () => {
    const user = userEvent.setup();
    const missingReadiness = {
      ok: true,
      scope: { scope_type: 'tenant', scope_id: 'org_label_designer' },
      renderer_provider: {
        status: 'ready',
        provider_name: 'local_label_renderer',
        invoke_url: 'http://127.0.0.1:54321/functions/v1/label-renderer',
        invoke_secret: 'redacted',
        timeout_ms: '30000',
      },
      render_policy: {
        status: 'ready',
        missing: [],
        value: { header_brand_mode: 'logo', arabic: { enabled: true }, barcode: { gate_mode: 'warn_only' } },
      },
      print_profile: {
        status: 'ready',
        missing: [],
        value: {
          profile_key: 'default_203dpi',
          dpi: 203,
          media: { kind: 'thermal', width_inch: 4, height_inch: 6 },
        },
      },
      printer_certification: {
        status: 'missing',
        missing: ['printer_certification'],
        evidence: {},
      },
    } satisfies api.LabelRendererReadinessResult;
    const readyReadiness = {
      ...missingReadiness,
      print_profile: {
        ...missingReadiness.print_profile,
        value: {
          ...(missingReadiness.print_profile?.value as Record<string, unknown>),
          printer_certification: {
            certification_id: 'cert_browser_1',
            evidence_reference: 'BrowserPrinterCertProofTest',
            printer_model: 'Zebra ZD421',
            printer_dpi: 203,
            media: { kind: 'thermal', width_inch: 4, height_inch: 6 },
            result: 'passed',
            source: 'console_v2_platform_labels',
          },
        },
      },
      printer_certification: {
        status: 'ready',
        missing: [],
        evidence: {
          certification_id: 'cert_browser_1',
          evidence_reference: 'BrowserPrinterCertProofTest',
          printer_model: 'Zebra ZD421',
          printer_dpi: 203,
          media: { kind: 'thermal', width_inch: 4, height_inch: 6 },
          result: 'passed',
          source: 'console_v2_platform_labels',
        },
      },
    } satisfies api.LabelRendererReadinessResult;
    let certified = false;
    vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockImplementation(async () =>
      certified ? readyReadiness : missingReadiness,
    );
    const certifySpy = vi
      .spyOn(api, 'ui_record_label_printer_certification_v1')
      .mockImplementation(async (args) => {
        certified = true;
        return {
          ok: true,
          scope_type: args.scope_type,
          scope_id: args.scope_id,
          settings_version_id: 'sv_label_print_profile_certified',
          settings_version_number: 2,
          certification: readyReadiness.printer_certification?.evidence as Record<string, unknown>,
          readiness: readyReadiness,
        };
      });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const card = await screen.findByTestId('label-renderer-readiness-card');
    await waitFor(() => expect(card).toHaveAttribute('data-printer-certification-status', 'missing'));

    fireEvent.change(within(card).getByLabelText('Printer model'), { target: { value: 'Zebra ZD421' } });
    fireEvent.change(within(card).getByLabelText('Printer certification evidence reference'), {
      target: { value: 'BrowserPrinterCertProofTest' },
    });
    fireEvent.change(within(card).getByLabelText('Printer certification test label reference'), {
      target: { value: 'certification/BrowserPrinterCertProofTest.pdf' },
    });
    await user.click(within(card).getByRole('button', { name: /Record certification/i }));

    await waitFor(() => expect(card).toHaveAttribute('data-printer-certification-status', 'ready'));
    expect(within(card).getByText(/Printer certification Ready/)).toBeInTheDocument();
    expect(
      (within(card).getByLabelText('Printer certification evidence') as HTMLTextAreaElement).value,
    ).toContain('BrowserPrinterCertProofTest');
    expect(certifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: 'tenant',
        scope_id: 'org_label_designer',
        evidence_reference: 'BrowserPrinterCertProofTest',
        printer_model: 'Zebra ZD421',
        test_artifact_ref: 'certification/BrowserPrinterCertProofTest.pdf',
        result: 'passed',
      }),
    );
  }, 15000);

  it('keeps the Label Designer as an inline webapp studio that can be closed and reopened', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const studio = await screen.findByTestId('label-designer-inline-studio');
    expect(within(studio).getByText(/Designer studio - active design/i)).toBeInTheDocument();
    expect(within(studio).getByText('tenant: Label Designer Tenant')).toBeInTheDocument();
    expect(await within(studio).findByTestId('label-design-composer')).toBeInTheDocument();
    await waitFor(() => {
      expect(within(studio).getByTestId('label-design-shared-canvas-container')).toBeInTheDocument();
    });
    expect(
      within(await screen.findByTestId('label-designer-workbench')).getByText('designer open'),
    ).toBeInTheDocument();
    await user.click(within(studio).getByRole('button', { name: /Close designer/i }));
    expect(screen.queryByTestId('label-designer-inline-studio')).toBeNull();
    await openLabelDesignComposer(user);
    expect(await screen.findByTestId('label-designer-inline-studio')).toBeInTheDocument();
  });

  it('keeps the visual designer canvas visible before and after operators add blocks', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    mockLabelDesignerFieldCatalog();
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    expect(composer.getByTestId('label-design-shared-canvas-container')).toBeInTheDocument();
    expect(composer.getByTestId('label-design-shared-catalog-sidebar')).toBeInTheDocument();
    expect(composer.getByTestId('layers-panel')).toBeInTheDocument();

    const trackingButton = composer.getByRole('button', { name: /tracking_number/i });
    await waitFor(() => expect(trackingButton).toBeEnabled());
    await user.click(trackingButton);

    expect(composer.getByTestId('label-design-shared-canvas-svg')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('label-design-shared-canvas-undo')).toBeEnabled();
    });
    let designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0].value_path).toBe('tracking_number');

    await returnToSharedDesignerVisualTab(user);
    await user.click(screen.getByTestId('label-design-shared-canvas-undo'));
    designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks).toEqual([]);

    await returnToSharedDesignerVisualTab(user);
    await waitFor(() => {
      expect(screen.getByTestId('label-design-shared-canvas-redo')).toBeEnabled();
    });
    await user.click(screen.getByTestId('label-design-shared-canvas-redo'));
    designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0].value_path).toBe('tracking_number');
  });

  it('lets operators select, move, duplicate, and delete visual label blocks before publish', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    mockLabelDesignerFieldCatalog();
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    await user.click(composer.getByRole('button', { name: /recipient_name/i }));
    await waitFor(() =>
      expect(screen.getByTestId('label-design-shared-canvas-svg')).toHaveTextContent('recipient_name'),
    );
    expect(screen.getByTestId('label-design-shared-block-props-panel')).toBeInTheDocument();

    const xInput = screen.getByLabelText('X');
    const yInput = screen.getByLabelText('Y');
    fireEvent.change(xInput, { target: { value: '28' } });
    fireEvent.change(yInput, { target: { value: '56' } });
    let designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0].x).toBe(28);
    expect(designJson.templates.shipping.blocks[0].y).toBe(56);

    await returnToSharedDesignerVisualTab(user);
    await user.click(screen.getByTestId('label-design-shared-canvas-undo'));
    designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0].y).toBe(10);
    await returnToSharedDesignerVisualTab(user);
    await user.click(screen.getByTestId('label-design-shared-canvas-redo'));
    designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0].y).toBe(56);

    await returnToSharedDesignerVisualTab(user);
    fireEvent.change(screen.getByLabelText('W'), { target: { value: '188' } });
    fireEvent.change(screen.getByLabelText('H'), { target: { value: '32' } });
    fireEvent.change(screen.getByLabelText('Fallback'), { target: { value: 'Edited recipient label' } });
    designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks[0]).toMatchObject({
      width: 188,
      height: 32,
      fallback: 'Edited recipient label',
    });
  });

  it('keeps shared canvas drag and resize wired to the backend-bound draft JSON', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    mockLabelDesignerFieldCatalog();
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    await user.click(composer.getByRole('button', { name: /recipient_name/i }));
    const canvas = await screen.findByTestId('label-design-shared-canvas-svg');
    await waitFor(() => expect(canvas).toHaveTextContent('recipient_name'));
    const block = Array.from(canvas.querySelectorAll('text')).find((node) =>
      node.textContent?.includes('recipient_name'),
    );
    expect(block).toBeTruthy();

    fireEvent.mouseDown(block as Element, { clientX: 120, clientY: 140 });
    fireEvent.mouseMove(window, { clientX: 152, clientY: 186 });
    fireEvent.mouseUp(window);

    await waitFor(async () => {
      const designJson = await readSharedDesignerJson(user);
      expect(designJson.templates.shipping.blocks[0]).toMatchObject({
        x: 42,
        y: 56,
      });
    });

    await returnToSharedDesignerVisualTab(user);
    const resizeHandle = await screen.findByTestId('label-design-shared-canvas-resize-se');
    fireEvent.mouseDown(resizeHandle, { clientX: 152, clientY: 186 });
    fireEvent.mouseMove(window, { clientX: 197, clientY: 208 });
    fireEvent.mouseUp(window);

    await waitFor(async () => {
      const designJson = await readSharedDesignerJson(user);
      expect(designJson.templates.shipping.blocks[0]).toMatchObject({
        width: 195,
        height: 42,
      });
    });
  });

  it('adds renderer-native barcode, line, and rectangle blocks from visible designer controls', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    mockLabelDesignerFieldCatalog();
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    const textButton = await composer.findByRole('button', { name: 'Text' });
    const barcodeButton = composer.getByRole('button', { name: 'Barcode' });
    const lineButton = composer.getByRole('button', { name: 'Line' });
    const rectangleButton = composer.getByRole('button', { name: 'Rectangle' });
    await user.click(textButton);
    await user.click(barcodeButton);
    await user.selectOptions(screen.getByLabelText(/Barcode Type/i), 'qr');
    await user.click(lineButton);
    await user.click(rectangleButton);

    const designJson = await readSharedDesignerJson(user);
    const blocks = designJson.templates.shipping.blocks;
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toMatchObject({
      type: 'text',
      fallback: 'Text',
      font_size: 12,
    });
    expect(blocks[1]).toMatchObject({
      type: 'barcode',
      barcode_type: 'qr',
      value_path: 'barcode_value',
      fallback: 'TRACKING',
      human_readable: false,
    });
    expect(blocks[1].y).toBeGreaterThanOrEqual(blocks[0].y + blocks[0].height);
    expect(blocks[2]).toMatchObject({ type: 'line' });
    expect(blocks[3]).toMatchObject({ type: 'rect' });
    await returnToSharedDesignerVisualTab(user);
    expect(screen.getByTestId('layers-panel')).toHaveTextContent('rect #3');
  });

  it('edits the selected label-type template through the shared canvas instead of the first template', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    mockLabelDesignerFieldCatalog();
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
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
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    await user.selectOptions(composer.getByLabelText('Label type'), 'route');
    const codeEditor = await openSharedDesignerCodeTab(user);
    fireEvent.change(codeEditor, {
      target: {
        value: JSON.stringify(
          {
            templates: {
              shipping: { page: {}, blocks: [] },
              route: { page: {}, blocks: [] },
            },
          },
          null,
          2,
        ),
      },
    });
    await returnToSharedDesignerVisualTab(user);
    await user.click(composer.getByRole('button', { name: /recipient_name/i }));

    const designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks).toEqual([]);
    expect(designJson.templates.route.blocks).toHaveLength(1);
    expect(designJson.templates.route.blocks[0].value_path).toBe('recipient_name');
  });

  it('opens the print queue first for a reader without design access, and keeps an open label while tabs change', async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    expect(await screen.findByTestId('labels-tab-queue')).toHaveAttribute('aria-selected', 'true');
    unmount();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });
    const composer = await screen.findByTestId('label-design-composer', undefined, { timeout: 5000 });
    await user.click(screen.getByTestId('labels-tab-templates'));
    expect(composer).toBeInTheDocument();
    expect(composer).not.toBeVisible();
    await user.click(screen.getByTestId('labels-tab-designer'));
    expect(composer).toBeVisible();
  });

  it('asks before closing a label with unsaved work, and not when nothing changed', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });
    await screen.findByTestId('label-design-composer');
    await user.type(screen.getByLabelText('Draft name'), ' v2');
    await user.click(screen.getByRole('button', { name: /Close designer/i }));
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Draft name') as HTMLInputElement).value).toMatch(/ v2$/);

    await user.click(screen.getByRole('button', { name: /Close designer/i }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByTestId('label-design-composer')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /New active label design/i }));
    await screen.findByTestId('label-design-composer');
    await user.click(screen.getByRole('button', { name: /Close designer/i }));
    expect(screen.queryByTestId('label-designer-unsaved')).not.toBeInTheDocument();
    expect(screen.queryByTestId('label-design-composer')).not.toBeInTheDocument();
  });

  it('W28: SPEC_COLUMNS exposes "Renders" + "Last used" columns from the directory projection', async () => {
    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-templates'));
    expect(await screen.findByText(/^Renders$/i)).toBeInTheDocument();
    expect(screen.getByText(/^Last used$/i)).toBeInTheDocument();
  });

  it('uses the operator-facing label_template_directory read instead of the raw specs resource', async () => {
    mockLabelRenderStatusLookups();
    const listSpy = vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_template_specs') {
        return Promise.reject(new Error('raw specs resource should not be read by Platform Labels'));
      }
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-templates'));

    expect(await screen.findByText(/^Renders$/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith('label_template_directory', undefined);
    });
    expect(listSpy).not.toHaveBeenCalledWith('label_template_specs', expect.anything());
    expect(screen.queryByText(/Label template specs did not load/i)).toBeNull();
  });

  it('renders template keys from directory rows that do not carry the legacy name alias', async () => {
    mockLabelRenderStatusLookups();
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_template_directory') {
        return Promise.resolve({
          rows: [
            {
              id: 'tpl_directory_only',
              template_key: 'waybill_v1',
              version: 2,
              dimensions: '4x6',
              dpi: 203,
              barcode_format: 'CODE128',
              active_version_id: 'lv_waybill_v2',
              renderer_config: { active_version_id: 'lv_waybill_v2' },
              render_count: 7,
              completed_count: 6,
              failed_count: 1,
              last_used_at: '2026-05-15T22:00:00Z',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [
            {
              id: 'job_directory_ref',
              template_id: 'tpl_directory_only',
              target_type: 'shipment',
              target_id: 'shp_directory_ref',
              status: 'succeeded',
              completed_at: '2026-05-15T22:00:00Z',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read'] });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-templates'));

    expect(await screen.findByText('waybill_v1')).toBeInTheDocument();
    expect(screen.getByText('lv_waybill_v2')).toBeInTheDocument();
  });

  it('bridges template rows into the shared canvas and full designer without the legacy SVG preview', async () => {
    mockLabelRenderStatusLookups();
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
      if (resource === 'label_template_directory') {
        return Promise.resolve({
          rows: [
            {
              id: 'tpl_blocks_only',
              template_key: 'waybill_blocks',
              version: 1,
              dimensions: '4 x 6',
              dpi: 203,
              barcode_format: 'CODE128',
              renderer_config: {
                blocks: [
                  { section_key: 'header', x: 12, y: 20, width: 180, height: 40, type: 'text' },
                  { section_key: 'barcode_band', x: 20, y: 90, width: 240, height: 60, type: 'barcode' },
                ],
              },
              render_count: 0,
              completed_count: 0,
              failed_count: 0,
              last_used_at: null,
            },
          ],
          total: 1,
        });
      }
      if (resource === 'label_jobs') return Promise.resolve({ rows: [], total: 0 });
      if (resource === 'labels') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });

    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-templates'));

    await user.click(await screen.findByText('waybill_blocks'));
    const drawerPreview = await screen.findByTestId('label-template-spec-shared-preview');
    expect(within(drawerPreview).getByTestId('label-design-readonly-canvas-container')).toBeInTheDocument();
    expect(within(drawerPreview).getByTestId('label-design-readonly-canvas-svg')).toHaveTextContent('header');
    expect(within(drawerPreview).getByText('Blocks 2')).toBeInTheDocument();
    expect(screen.queryByText(/SVG canvas/i)).toBeNull();

    await user.click(within(drawerPreview).getByRole('button', { name: /Edit in full designer/i }));
    const studio = await screen.findByTestId('label-designer-inline-studio');
    expect(studio).toBeInTheDocument();
    expect(screen.getByText(/Designer studio - waybill_blocks/i)).toBeInTheDocument();
    const designJson = await readSharedDesignerJson(user);
    expect(designJson.templates.shipping.blocks).toEqual([
      expect.objectContaining({ section_key: 'header' }),
      expect.objectContaining({ section_key: 'barcode_band' }),
    ]);
  });

  it('permission-gates label design write actions without firing draft RPC mutations', async () => {
    const createSpy = vi.spyOn(api, 'label_designer_create_draft');
    const updateSpy = vi.spyOn(api, 'label_designer_update_draft');
    const validateSpy = vi.spyOn(api, 'label_designer_validate_label_design_draft');
    const publishSpy = vi.spyOn(api, 'label_designer_publish_label_design_draft');
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { capabilities: ['labels.read', 'label_design.read'] });

    const newDesignButton = await screen.findByRole('button', { name: /New active label design/i });
    const openDesignerButton = await screen.findByRole('button', { name: /Open Label Designer/i });
    expect(newDesignButton).toBeDisabled();
    await waitFor(() => expect(openDesignerButton).not.toBeDisabled());
    await user.click(newDesignButton);
    await user.click(openDesignerButton);
    expect(await screen.findByTestId('label-design-composer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Text$/i })).toBeDisabled();
    expect(screen.getByTestId('label-design-shared-save-draft')).toBeDisabled();
    expect(screen.getByTestId('label-design-shared-publish-draft')).toBeDisabled();
    expect(screen.getByTestId('label-design-shared-preview-preview')).toBeDisabled();

    expect(createSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(validateSpy).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
  });
});

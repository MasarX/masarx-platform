import { describe, it, expect, vi } from 'vitest';
import {
  installLabelsMocks,
  REAL_GET_LOOKUPS,
  REAL_UI_LIST_RESOURCE,
  labelTypeRows,
  openLabelDesignComposer,
  openSharedDesignerCodeTab,
  createAndPublishSharedDesignerDraft,
  mockExistingLabelDraftUpdates,
  readSharedDesignerJson,
  labelDesignIdentity,
} from './labels.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';

describe('LabelsModule', () => {
  installLabelsMocks();

  it('publishes a tenant label design through the canonical label designer draft RPCs', async () => {
    let published = false;
    const publishedDraft = {
      id: 'draft_label_design_1',
      organization_id: 'org_label_designer',
      scope_type: 'tenant' as const,
      scope_id: 'org_label_designer',
      label_type: 'shipping',
      draft_name: 'shipping active design',
      draft_value: {
        templates: {
          shipping: {
            page: {},
            blocks: [{ section_key: 'operator_block_1', value_path: 'tracking_number' }],
          },
        },
      },
      status: 'published' as const,
      created_at: '2026-05-06T00:00:00Z',
      updated_at: '2026-05-06T00:01:00Z',
      published_settings_version_id: 'sv_label_design_1',
      published_at: '2026-05-06T00:01:00Z',
    };
    vi.spyOn(api, 'label_designer_list_drafts').mockImplementation(async () => ({
      ok: true,
      drafts: published ? [publishedDraft] : [],
    }));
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
    const createdDraft: api.LabelDesignDraft = {
      id: 'draft_label_design_1',
      organization_id: 'org_label_designer',
      scope_type: 'tenant',
      scope_id: 'org_label_designer',
      label_type: 'shipping',
      draft_name: 'shipping active design',
      draft_value: publishedDraft.draft_value,
      status: 'draft',
      created_at: '2026-05-06T00:00:00Z',
      updated_at: '2026-05-06T00:00:00Z',
    };
    const createSpy = vi
      .spyOn(api, 'label_designer_create_draft')
      .mockResolvedValue({ ok: true, draft: createdDraft });
    mockExistingLabelDraftUpdates([createdDraft]);
    const validateSpy = vi.spyOn(api, 'label_designer_validate_label_design_draft').mockResolvedValue({
      ok: true,
      errors: [],
    });
    const publishSpy = vi
      .spyOn(api, 'label_designer_publish_label_design_draft')
      .mockImplementation(async () => {
        published = true;
        return {
          ok: true,
          settings_version_id: 'sv_label_design_1',
          scope_type: 'tenant',
          scope_id: 'org_label_designer',
          schema_version: 1,
          version: 1,
        };
      });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composerNode = await screen.findByTestId('label-design-composer');
    const composer = within(composerNode);
    expect(composer.getByLabelText('Label type')).toHaveValue('shipping');
    expect(composer.getByRole('option', { name: 'Shipping' })).toBeInTheDocument();
    expect(composer.getByRole('option', { name: 'Route' })).toBeInTheDocument();
    const draftValue = await readSharedDesignerJson(user);
    expect(draftValue.templates.shipping.label_type).toBe('shipping');
    expect(draftValue.templates.shipping.blocks).toEqual([]);
    expect(composer.getByTestId('label-design-visual-editor')).toBeInTheDocument();
    await createAndPublishSharedDesignerDraft(user);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope_type: 'tenant',
          scope_id: 'org_label_designer',
          label_type: 'shipping',
        }),
      );
    });
    await waitFor(() => {
      expect(validateSpy).toHaveBeenCalledWith('draft_label_design_1');
    });
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        'draft_label_design_1',
        'Activate tenant label design from Console V2',
        { scopeType: 'tenant', scopeId: 'org_label_designer' },
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('label-design-composer')).toBeInTheDocument();
      expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent('Status published');
      expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent(
        'Settings sv_label_design_1',
      );
    });
    expect(await screen.findByText('shipping active design')).toBeInTheDocument();
    expect(screen.getAllByText('Settings sv_label_design_1').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Blocks 1 - Assets 0 - Sample field tracking_number')).toBeInTheDocument();
  });

  it('publishes label designs to a selected sender scope so scoped shipment overrides are operator-visible', async () => {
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
      if (resource === 'clients') {
        return Promise.resolve({
          rows: [
            {
              id: 'client_label_scope_1',
              organization_id: 'org_label_designer',
              name: 'Label Scope Client',
              status: 'active',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'sender_summary') {
        return Promise.resolve({
          rows: [
            {
              sender_id: 'sender_label_scope_1',
              sender_name: 'Label Scope Sender',
              client_id: 'client_label_scope_1',
              client_label: 'Label Scope Client',
              organization_id_resolved: 'org_label_designer',
              sender_status: 'active',
            },
          ],
          total: 1,
        });
      }
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const createdDraft: api.LabelDesignDraft = {
      id: 'draft_sender_label_design_1',
      organization_id: 'org_label_designer',
      scope_type: 'sender',
      scope_id: 'sender_label_scope_1',
      label_type: 'shipping',
      draft_name: 'shipping active design',
      draft_value: { templates: { shipping: { page: {}, blocks: [] } } },
      status: 'draft',
      created_at: '2026-05-23T00:00:00Z',
      updated_at: '2026-05-23T00:00:00Z',
    };
    const createSpy = vi
      .spyOn(api, 'label_designer_create_draft')
      .mockResolvedValue({ ok: true, draft: createdDraft });
    mockExistingLabelDraftUpdates([createdDraft]);
    vi.spyOn(api, 'label_designer_validate_label_design_draft').mockResolvedValue({
      ok: true,
      errors: [],
    });
    const publishSpy = vi.spyOn(api, 'label_designer_publish_label_design_draft').mockResolvedValue({
      ok: true,
      settings_version_id: 'sv_sender_label_design_1',
      scope_type: 'sender',
      scope_id: 'sender_label_scope_1',
      schema_version: 1,
      version: 1,
    });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    const workbench = await screen.findByTestId('label-designer-workbench');
    const publishScope = within(workbench).getByLabelText(/Design publish scope/i);
    await waitFor(() => expect(publishScope).not.toBeDisabled());
    await user.selectOptions(publishScope, 'sender');
    await waitFor(() => {
      expect(within(workbench).getAllByText(/sender: Label Scope Sender/i).length).toBeGreaterThanOrEqual(1);
    });
    await openLabelDesignComposer(user);
    expect(await screen.findByText(/for sender: Label Scope Sender/i)).toBeInTheDocument();
    await createAndPublishSharedDesignerDraft(user);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope_type: 'sender',
          scope_id: 'sender_label_scope_1',
          label_type: 'shipping',
        }),
      );
    });
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        'draft_sender_label_design_1',
        'Activate sender label design from Console V2',
        { scopeType: 'sender', scopeId: 'sender_label_scope_1' },
      );
    });
  });

  it('shows the backend-published label design in place after publish without a reload', async () => {
    const drafts: api.LabelDesignDraft[] = [];
    const assets: api.LabelDesignerAsset[] = [];
    let effectiveConfigPublished = false;
    vi.spyOn(api, 'label_designer_list_drafts').mockImplementation(async () => ({
      ok: true,
      drafts: [...drafts],
    }));
    vi.spyOn(api, 'label_designer_list_assets').mockImplementation(async () => ({
      ok: true,
      assets: [...assets],
    }));
    vi.spyOn(api, 'label_designer_get_effective_label_design').mockImplementation(async () => ({
      ok: true,
      value: effectiveConfigPublished
        ? {
            source: 'published-label-design',
            settings_version_id: 'sv_label_design_live_visible',
            templates: {
              shipping: {
                blocks:
                  (drafts[0]?.draft_value.templates as Record<string, { blocks?: unknown[] }> | undefined)
                    ?.shipping?.blocks ?? [],
                assets:
                  (drafts[0]?.draft_value.templates as Record<string, { assets?: unknown[] }> | undefined)
                    ?.shipping?.assets ?? [],
              },
            },
          }
        : { source: 'initial-label-design', templates: { shipping: { blocks: [] } } },
    }));
    vi.spyOn(api, 'label_designer_get_effective_label_render_policy').mockResolvedValue({
      ok: true,
      value: { renderer: 'policy-readback' },
    });
    vi.spyOn(api, 'label_designer_get_effective_label_print_profile').mockResolvedValue({
      ok: true,
      value: { media: '4x6' },
    });
    vi.spyOn(api, 'label_designer_get_label_media_catalog').mockResolvedValue({
      ok: true,
      value: { media: ['thermal'] },
    });
    vi.spyOn(api, 'label_designer_upload_asset').mockImplementation(async (args) => {
      const path = `org_label_designer/designer/${args.file_name}`;
      assets.unshift({ name: args.file_name.replace(/\.[^.]+$/, ''), path, content_type: args.content_type });
      return { ok: true, path };
    });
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
    vi.spyOn(api, 'label_designer_create_draft').mockImplementation(async (args) => {
      const draft: api.LabelDesignDraft = {
        id: 'draft_label_design_live_visible',
        organization_id: 'org_label_designer',
        scope_type: args.scope_type,
        scope_id: args.scope_id ?? 'org_label_designer',
        label_type: args.label_type ?? 'shipping',
        draft_name: args.draft_name ?? 'shipping active design',
        draft_value: args.draft_value,
        status: 'draft',
        created_at: '2026-05-16T00:00:00Z',
        updated_at: '2026-05-16T00:00:00Z',
      };
      drafts.push(draft);
      return { ok: true, draft };
    });
    mockExistingLabelDraftUpdates(drafts);
    vi.spyOn(api, 'label_designer_validate_label_design_draft').mockResolvedValue({
      ok: true,
      errors: [],
    });
    vi.spyOn(api, 'label_designer_publish_label_design_draft').mockImplementation(async () => {
      const draft = drafts.find((row) => row.id === 'draft_label_design_live_visible');
      if (draft) {
        draft.status = 'published';
        draft.published_settings_version_id = 'sv_label_design_live_visible';
        draft.published_at = '2026-05-16T00:00:01Z';
        draft.updated_at = '2026-05-16T00:00:01Z';
      }
      effectiveConfigPublished = true;
      return {
        ok: true,
        settings_version_id: 'sv_label_design_live_visible',
        scope_type: 'tenant',
        scope_id: 'org_label_designer',
        schema_version: 1,
        version: 1,
      };
    });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    const draftNameInput = composer.getByTestId('label-design-shared-draft-name');
    fireEvent.change(draftNameInput, {
      target: { value: 'Visible label design' },
    });
    await user.click(composer.getByRole('button', { name: /recipient_name/i }));
    const logo = new File(['tiny-png'], 'browser-logo.png', { type: 'image/png' });
    await user.upload(composer.getByLabelText(/Upload label asset/i), logo);
    await waitFor(() => {
      expect(composer.getByText(/1 designer asset available/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-status',
        'confirmed',
      );
    });
    expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
      'data-asset-path',
      'org_label_designer/designer/browser-logo.png',
    );
    const designJsonTextarea = await openSharedDesignerCodeTab(user);
    await waitFor(() => {
      const designJson = JSON.parse(designJsonTextarea.value);
      expect(designJson.templates.shipping.blocks[0].value_path).toBe('recipient_name');
      expect(designJson.templates.shipping.assets[0].path).toBe(
        'org_label_designer/designer/browser-logo.png',
      );
      expect(
        designJson.templates.shipping.blocks.some(
          (block: Record<string, unknown>) =>
            block.type === 'image' &&
            block.asset_ref === 'browser-logo' &&
            block.value_path === 'browser-logo',
        ),
      ).toBe(true);
    });
    await createAndPublishSharedDesignerDraft(user);

    await waitFor(() => {
      const readbackCard = screen.getByTestId('label-design-draft-draft_label_design_live_visible');
      expect(within(readbackCard).getByText('Visible label design')).toBeInTheDocument();
      expect(within(readbackCard).getByText('published')).toBeInTheDocument();
      expect(within(readbackCard).getByText('Settings sv_label_design_live_visible')).toBeInTheDocument();
      expect(
        within(readbackCard).getByText(/Blocks 2 - Assets 1 - Sample field recipient_name/),
      ).toBeInTheDocument();
      expect(
        within(readbackCard).getByLabelText('Label design draft preview Visible label design'),
      ).toBeInTheDocument();
      expect(screen.getByTestId('label-design-composer')).toBeInTheDocument();
      expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent('Status published');
      expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent(
        'Settings sv_label_design_live_visible',
      );
    });
    await waitFor(() => {
      const effectiveReadback = (screen.getByLabelText('Effective label design') as HTMLTextAreaElement)
        .value;
      expect(effectiveReadback).toContain('published-label-design');
      expect(effectiveReadback).toContain('sv_label_design_live_visible');
      expect(effectiveReadback).toContain('recipient_name');
      expect(effectiveReadback).toContain('browser-logo');
    });
  });

  it('imports a pasted image asset through the backend asset path without a reload', async () => {
    const assets: api.LabelDesignerAsset[] = [];
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'label_designer_list_assets').mockImplementation(async () => ({
      ok: true,
      assets: [...assets],
    }));
    const uploadSpy = vi.spyOn(api, 'label_designer_upload_asset').mockImplementation(async (args) => {
      const path = `org_label_designer/designer/${args.file_name}`;
      assets.unshift({ name: args.file_name.replace(/\.[^.]+$/, ''), path, content_type: args.content_type });
      return { ok: true, path };
    });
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
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    await user.clear(composer.getByLabelText(/Pasted image file name/i));
    fireEvent.change(composer.getByLabelText(/Pasted image file name/i), {
      target: { value: 'pasted-logo.png' },
    });
    fireEvent.change(composer.getByLabelText(/Pasted image data URL/i), {
      target: {
        value:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PkS9GQAAAABJRU5ErkJggg==',
      },
    });
    await user.click(composer.getByRole('button', { name: /Import pasted asset/i }));

    await waitFor(() => {
      expect(composer.getByText(/1 designer asset available/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-action',
        'uploaded',
      );
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-status',
        'confirmed',
      );
    });
    expect(uploadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        file_name: 'pasted-logo.png',
        content_type: 'image/png',
        file_base64: expect.stringContaining('data:image/png;base64,'),
      }),
    );
    const pastedDesignJsonTextarea = await openSharedDesignerCodeTab(user);
    await waitFor(() => {
      const designJson = JSON.parse(pastedDesignJsonTextarea.value);
      expect(designJson.templates.shipping.assets[0].path).toBe(
        'org_label_designer/designer/pasted-logo.png',
      );
      expect(
        designJson.templates.shipping.blocks.some(
          (block: Record<string, unknown>) =>
            block.type === 'image' && block.asset_ref === 'pasted-logo' && block.value_path === 'pasted-logo',
        ),
      ).toBe(true);
    });
  });

  it('deletes a designer image asset and clears same-composer design references without a reload', async () => {
    const assets: api.LabelDesignerAsset[] = [];
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'label_designer_list_assets').mockImplementation(async () => ({
      ok: true,
      assets: [...assets],
    }));
    vi.spyOn(api, 'label_designer_upload_asset').mockImplementation(async (args) => {
      const path = `org_label_designer/designer/${args.file_name}`;
      assets.unshift({ name: args.file_name.replace(/\.[^.]+$/, ''), path, content_type: args.content_type });
      return { ok: true, path };
    });
    const deleteSpy = vi.spyOn(api, 'label_designer_delete_asset').mockImplementation(async (path) => {
      const index = assets.findIndex((asset) => asset.path === path);
      if (index >= 0) assets.splice(index, 1);
      return { ok: true, path };
    });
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
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    await user.clear(composer.getByLabelText(/Pasted image file name/i));
    fireEvent.change(composer.getByLabelText(/Pasted image file name/i), {
      target: { value: 'removable-logo.png' },
    });
    fireEvent.change(composer.getByLabelText(/Pasted image data URL/i), {
      target: {
        value:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PkS9GQAAAABJRU5ErkJggg==',
      },
    });
    await user.click(composer.getByRole('button', { name: /Import pasted asset/i }));

    await waitFor(() => {
      expect(composer.getByText(/1 designer asset available/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(composer.getByLabelText(/Pasted image file name/i)).toHaveValue('');
    });
    const removableDesignJsonTextarea = await openSharedDesignerCodeTab(user);
    await waitFor(() => {
      const designJson = JSON.parse(removableDesignJsonTextarea.value);
      expect(designJson.templates.shipping.assets[0].path).toBe(
        'org_label_designer/designer/removable-logo.png',
      );
      expect(
        designJson.templates.shipping.blocks.some(
          (block: Record<string, unknown>) => block.type === 'image' && block.asset_ref === 'removable-logo',
        ),
      ).toBe(true);
    });

    await user.click(composer.getByRole('button', { name: /Delete removable-logo/i }));

    await waitFor(() => {
      expect(composer.getByText(/0 designer assets available/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-action',
        'deleted',
      );
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-status',
        'confirmed',
      );
    });
    expect(deleteSpy).toHaveBeenCalledWith('org_label_designer/designer/removable-logo.png');
    expect(composer.queryByRole('button', { name: 'removable-logo' })).toBeNull();
    await waitFor(() => {
      const designJson = JSON.parse(removableDesignJsonTextarea.value);
      expect(designJson.templates.shipping.assets).toHaveLength(0);
      expect(designJson.templates.shipping.blocks).toHaveLength(0);
    });
  });

  it('uploads a dropped image asset through the backend asset path without a reload', async () => {
    const assets: api.LabelDesignerAsset[] = [];
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'label_designer_list_assets').mockImplementation(async () => ({
      ok: true,
      assets: [...assets],
    }));
    const uploadSpy = vi.spyOn(api, 'label_designer_upload_asset').mockImplementation(async (args) => {
      const path = `org_label_designer/designer/${args.file_name}`;
      assets.unshift({ name: args.file_name.replace(/\.[^.]+$/, ''), path, content_type: args.content_type });
      return { ok: true, path };
    });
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
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    const dropzone = composer.getByTestId('label-designer-asset-dropzone');
    expect(dropzone).toHaveTextContent('Drop image asset');

    const logo = new File(['tiny-png'], 'dropped-logo.png', { type: 'image/png' });
    fireEvent.drop(dropzone, { dataTransfer: { files: [logo] } });

    await waitFor(() => {
      expect(composer.getByText(/1 designer asset available/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-action',
        'uploaded',
      );
      expect(composer.getByTestId('label-designer-asset-readback')).toHaveAttribute(
        'data-readback-status',
        'confirmed',
      );
    });
    expect(uploadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        file_name: 'dropped-logo.png',
        content_type: 'image/png',
        file_base64: expect.stringContaining('data:image/png;base64,'),
      }),
    );
    const droppedDesignJsonTextarea = await openSharedDesignerCodeTab(user);
    await waitFor(() => {
      const designJson = JSON.parse(droppedDesignJsonTextarea.value);
      expect(designJson.templates.shipping.assets[0].path).toBe(
        'org_label_designer/designer/dropped-logo.png',
      );
      expect(
        designJson.templates.shipping.blocks.some(
          (block: Record<string, unknown>) =>
            block.type === 'image' &&
            block.asset_ref === 'dropped-logo' &&
            block.value_path === 'dropped-logo',
        ),
      ).toBe(true);
    });
  });

  it('saves and edits a label design draft with same-page confirmation', async () => {
    const drafts: api.LabelDesignDraft[] = [];
    vi.spyOn(api, 'label_designer_list_drafts').mockImplementation(async () => ({
      ok: true,
      drafts: [...drafts],
    }));
    const createSpy = vi.spyOn(api, 'label_designer_create_draft').mockImplementation(async (args) => {
      const draft: api.LabelDesignDraft = {
        id: 'draft_label_design_saved_1',
        organization_id: 'org_label_designer',
        scope_type: args.scope_type,
        scope_id: args.scope_id,
        label_type: args.label_type ?? 'shipping',
        draft_name: args.draft_name ?? null,
        draft_value: args.draft_value,
        status: 'draft',
        created_at: '2026-05-23T20:00:00Z',
        updated_at: '2026-05-23T20:00:00Z',
        published_settings_version_id: null,
        published_at: null,
      };
      drafts.unshift(draft);
      return { ok: true, draft };
    });
    const updateSpy = vi.spyOn(api, 'label_designer_update_draft').mockImplementation(async (args) => {
      const index = drafts.findIndex((row) => row.id === args.draft_id);
      const draft = drafts[index];
      if (!draft) return { ok: false, error: { code: 'draft_not_found', message: 'Draft not found' } };
      const updated: api.LabelDesignDraft = {
        ...draft,
        label_type: args.label_type ?? draft.label_type,
        draft_name: args.draft_name ?? draft.draft_name,
        draft_value: args.draft_value ?? draft.draft_value,
        updated_at: '2026-05-23T20:01:00Z',
      };
      drafts[index] = updated;
      return { ok: true, draft: updated };
    });
    const archiveSpy = vi.spyOn(api, 'label_designer_archive_draft').mockImplementation(async (args) => {
      const index = drafts.findIndex((row) => row.id === args.draft_id);
      const draft = drafts[index];
      if (!draft) return { ok: false, error: { code: 'draft_not_found', message: 'Draft not found' } };
      const archived: api.LabelDesignDraft = {
        ...draft,
        status: 'archived',
        archived_at: '2026-05-27T19:15:00Z',
        archived_by: 'usr_label_designer',
        archive_reason: args.archive_reason ?? null,
        updated_at: '2026-05-27T19:15:00Z',
      };
      drafts[index] = archived;
      return { ok: true, draft: archived };
    });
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
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    let composer = within(await screen.findByTestId('label-design-composer'));
    await user.clear(composer.getByLabelText(/Draft name/i));
    fireEvent.change(composer.getByLabelText(/Draft name/i), { target: { value: 'Saved label draft' } });
    await user.click(composer.getByRole('button', { name: /recipient_name/i }));
    await user.click(composer.getByRole('button', { name: 'Create draft' }));

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: 'tenant',
        scope_id: 'org_label_designer',
        draft_name: 'Saved label draft',
      }),
    );
    const readbackCard = await screen.findByTestId('label-design-draft-draft_label_design_saved_1');
    expect(within(readbackCard).getByText('Saved label draft')).toBeInTheDocument();
    expect(within(readbackCard).getByText('draft')).toBeInTheDocument();
    expect(
      within(readbackCard).getByText(/Blocks 1 - Assets 0 - Sample field recipient_name/),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(composer.getByTestId('label-design-save-readback')).toHaveTextContent(
        'Draft draft_label_design_saved_1',
      );
    });

    await user.click(screen.getByRole('button', { name: /Close designer/i }));
    await user.click(within(readbackCard).getByRole('button', { name: /Edit draft/i }));
    composer = within(await screen.findByTestId('label-design-composer'));
    expect(composer.getByLabelText(/Draft name/i)).toHaveValue('Saved label draft');
    await user.clear(composer.getByLabelText(/Draft name/i));
    fireEvent.change(composer.getByLabelText(/Draft name/i), {
      target: { value: 'Saved label draft updated' },
    });
    await user.click(composer.getByRole('button', { name: /Save draft/i }));

    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        draft_id: 'draft_label_design_saved_1',
        draft_name: 'Saved label draft updated',
        scopeType: 'tenant',
        scopeId: 'org_label_designer',
      }),
    );
    await waitFor(() => {
      expect(within(readbackCard).getByText('Saved label draft updated')).toBeInTheDocument();
    });

    await user.click(within(readbackCard).getByRole('button', { name: /Archive draft/i }));
    expect(archiveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        draft_id: 'draft_label_design_saved_1',
        scopeType: 'tenant',
        scopeId: 'org_label_designer',
      }),
    );
    await waitFor(() => {
      expect(within(readbackCard).getByText('archived')).toBeInTheDocument();
    });
    expect(within(readbackCard).getByText(/Archived/)).toHaveTextContent('Saved label draft updated');
    expect(within(readbackCard).queryByRole('button', { name: /Edit draft/i })).not.toBeInTheDocument();
    expect(within(readbackCard).queryByRole('button', { name: /Archive draft/i })).not.toBeInTheDocument();
  }, 30000);

  it('loads shipment sample payload and renderer preview from the visible designer without leaving context', async () => {
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'label_designer_get_effective_label_design').mockResolvedValue({
      ok: true,
      value: { templates: { shipping: { source: 'effective-design' } } },
    });
    vi.spyOn(api, 'label_designer_get_effective_label_render_policy').mockResolvedValue({
      ok: true,
      value: { renderer: 'policy-readback' },
    });
    vi.spyOn(api, 'label_designer_get_effective_label_print_profile').mockResolvedValue({
      ok: true,
      value: { media: '4x6' },
    });
    vi.spyOn(api, 'label_designer_get_label_media_catalog').mockResolvedValue({
      ok: true,
      value: { paper: ['thermal'] },
    });
    const sampleSpy = vi.spyOn(api, 'label_designer_get_sample_payload').mockResolvedValue({
      ok: true,
      payload: { shipment_id: 'shp_preview_1', tracking_number: 'TRK-PREVIEW-1' },
    });
    const previewSpy = vi.spyOn(api, 'label_designer_preview_label_design_draft').mockResolvedValue({
      ok: true,
      pdf_base64: 'JVBERi0xLjQ=',
      renderer_metadata: { preview: true, pages: 1 },
      validation: { ok: true, errors: [] },
    });
    vi.spyOn(api, 'label_designer_create_draft').mockImplementation(async (args) => ({
      ok: true,
      draft: {
        id: 'draft_preview_1',
        organization_id: 'org_label_designer',
        scope_type: args.scope_type,
        scope_id: args.scope_id,
        label_type: args.label_type ?? 'shipping',
        draft_name: args.draft_name ?? null,
        draft_value: args.draft_value,
        status: 'draft',
        created_at: '2026-05-23T21:00:00Z',
        updated_at: '2026-05-23T21:00:00Z',
        published_settings_version_id: null,
        published_at: null,
      },
    }));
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
      if (resource === 'shipment_directory') {
        return Promise.resolve({
          rows: [
            {
              id: 'shp_preview_1',
              tracking_number: 'TRK-PREVIEW-1',
              recipient_label: 'Preview Recipient',
              destination_city: 'Riyadh',
              status: 'ready',
            },
          ],
          total: 1,
        });
      }
      if (resource === 'shipment_boxes') {
        expect(opts?.filter).toEqual({ shipment_id: 'shp_preview_1' });
        return Promise.resolve({
          rows: [
            {
              id: 'box_preview_1',
              shipment_id: 'shp_preview_1',
              box_number: 1,
              barcode_value: 'BOX-PREVIEW-1',
            },
          ],
          total: 1,
        });
      }
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    const previewWorkbench = await screen.findByTestId('label-design-preview-workbench');
    expect(within(previewWorkbench).getByLabelText('Shipment')).toHaveValue('shp_preview_1');
    expect(within(previewWorkbench).getByTestId('label-design-shared-preview-pdf-idle')).toHaveTextContent(
      /^Run preview to render PDF$/,
    );
    await waitFor(() => {
      expect(
        (within(previewWorkbench).getByLabelText('Effective label design') as HTMLTextAreaElement).value,
      ).toContain('effective-design');
      expect(
        (within(previewWorkbench).getByLabelText('Effective render policy') as HTMLTextAreaElement).value,
      ).toContain('policy-readback');
    });

    await user.click(composer.getByRole('button', { name: 'Load sample data' }));
    await waitFor(() => {
      expect(
        (
          within(previewWorkbench).getByTestId(
            'label-design-shared-preview-sample-payload',
          ) as HTMLTextAreaElement
        ).value,
      ).toContain('TRK-PREVIEW-1');
    });
    expect(sampleSpy).toHaveBeenCalledWith({
      shipment_id: 'shp_preview_1',
      shipment_box_id: 'box_preview_1',
    });

    await user.click(composer.getByRole('button', { name: /^Preview$/i }));
    await waitFor(() => {
      expect(
        within(previewWorkbench).getByText(
          'The PDF preview could not be opened. Check the preview details below.',
        ),
      ).toBeInTheDocument();
      expect(within(previewWorkbench).queryByTestId('label-design-shared-preview-pdf-idle')).toBeNull();
    });
    await user.click(
      within(previewWorkbench).getByTestId('label-design-shared-preview-toggle-preview-details'),
    );
    expect(
      (
        within(previewWorkbench).getByTestId(
          'label-design-shared-preview-preview-response',
        ) as HTMLTextAreaElement
      ).value,
    ).toContain('pdf_base64');
    expect(previewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        draft_id: 'draft_preview_1',
        shipment_id: 'shp_preview_1',
        shipment_box_id: 'box_preview_1',
      }),
    );
    expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent('Draft draft_preview_1');
  });

  it('fails closed when the canonical label_type lookup is missing', async () => {
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
      category === 'label_type' ? [] : REAL_GET_LOOKUPS(category),
    );
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'lookup_values') return Promise.resolve({ rows: [], total: 0 });
      return REAL_UI_LIST_RESOURCE(resource, opts);
    });
    const createSpy = vi.spyOn(api, 'label_designer_create_draft');
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    const composer = within(await screen.findByTestId('label-design-composer'));
    expect(await screen.findByText('Label types are not configured')).toBeInTheDocument();
    expect(composer.getByLabelText('Label type')).toBeDisabled();
    expect(composer.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(composer.getByRole('button', { name: 'Create draft' })).toBeDisabled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('blocks invalid label design JSON before calling the backend draft RPC', async () => {
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts: [] });
    const createSpy = vi.spyOn(api, 'label_designer_create_draft');
    const user = userEvent.setup();

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    await openLabelDesignComposer(user);
    fireEvent.change(await openSharedDesignerCodeTab(user), { target: { value: '{bad json' } });
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(await screen.findByText(/Label design action failed/i)).toBeInTheDocument();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('shows published label design drafts for the active tenant scope', async () => {
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({
      ok: true,
      drafts: [
        {
          id: 'draft_published_1',
          organization_id: 'org_label_designer',
          scope_type: 'tenant',
          scope_id: 'org_label_designer',
          label_type: 'shipping',
          draft_name: 'Tenant waybill',
          draft_value: {
            templates: {
              shipping: {
                page: {},
                blocks: [{ type: 'text', value_path: 'shipment.tracking_number' }],
                assets: [{ asset_key: 'logo' }],
              },
            },
          },
          status: 'published',
          created_at: '2026-05-06T00:00:00Z',
          updated_at: '2026-05-06T00:00:00Z',
          published_settings_version_id: 'sv_label_design_1',
          published_at: '2026-05-06T00:01:00Z',
        },
      ],
    });

    renderWithProviders(<LabelsModule />, { identity: labelDesignIdentity });

    expect(await screen.findByTestId('label-design-drafts-panel')).toBeInTheDocument();
    const readbackCard = await screen.findByTestId('label-design-draft-draft_published_1');
    expect(within(readbackCard).getByText('Tenant waybill')).toBeInTheDocument();
    expect(within(readbackCard).getByText('published')).toBeInTheDocument();
    expect(within(readbackCard).getByText('Settings sv_label_design_1')).toBeInTheDocument();
    expect(
      within(readbackCard).getByText(/Blocks 1 - Assets 1 - Sample field shipment\.tracking_number/),
    ).toBeInTheDocument();
  });
});

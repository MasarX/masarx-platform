// wf-cmd-intake.arabic.test.tsx — EN/AR catalog parity and rendering tests for
// workflow-run-context, platform/commands, and ExternalIntakeWorkspaceToolbar (issue #302).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { useDrawer } from '@/hooks/useOverlay';
import * as api from '@/lib/api';
import { fill } from '@/lib/i18n';
import enWorkflowRuns from '@/lib/seed-raw/i18n/areas/en/workflow-runs';
import arWorkflowRuns from '@/lib/seed-raw/i18n/areas/ar/workflow-runs';
import enPlatformCommands from '@/lib/seed-raw/i18n/areas/en/platform-commands';
import arPlatformCommands from '@/lib/seed-raw/i18n/areas/ar/platform-commands';
import enIntegrationsIntake from '@/lib/seed-raw/i18n/areas/en/integrations-intake';
import arIntegrationsIntake from '@/lib/seed-raw/i18n/areas/ar/integrations-intake';
import arIntakeScreens from '@/lib/seed-raw/i18n/areas/ar/integrations-intake-screens';
import arRoutes from '@/lib/seed-raw/i18n/areas/ar/routes';
import {
  openWorkflowRunContextDrawer,
  type OpenWorkflowRunContextDrawerOptions,
} from '@/modules/workflows/workflow-run-context';
import { CommandsModule } from '@/modules/platform/commands';
import { ExternalIntakeWorkspaceToolbar } from '@/modules/integrations/ExternalIntakeWorkspaceToolbar';

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(path, value);
    } else {
      for (const [inner, text] of flatten(value, path)) {
        out.set(inner, text);
      }
    }
  }
  return out;
}

function sortedPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort();
}

function WorkflowRunDrawerHarness({ options }: { options: OpenWorkflowRunContextDrawerOptions }) {
  const drawer = useDrawer();
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    openWorkflowRunContextDrawer(drawer, options);
  }, [drawer, options]);
  return <>{drawer.node}</>;
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

describe('workflow-run-context, platform/commands, and ExternalIntakeWorkspaceToolbar i18n', () => {
  describe('EN/AR catalog parity and zero Latin leakage', () => {
    const sections: Array<[string, Tree, Tree]> = [
      [
        'workflowRuns.contextDrawer',
        enWorkflowRuns.workflowRuns.contextDrawer,
        arWorkflowRuns.workflowRuns.contextDrawer,
      ],
      ['platformCommands', enPlatformCommands.platformCommands, arPlatformCommands.platformCommands],
      [
        'integrationsIntake.workspaceToolbar',
        enIntegrationsIntake.integrationsIntake.workspaceToolbar,
        arIntegrationsIntake.integrationsIntake.workspaceToolbar,
      ],
    ];

    for (const [name, enTree, arTree] of sections) {
      it(`keeps EN/AR key parity, placeholder parity, and Arabic-only values for ${name}`, () => {
        const enEntries = flatten(enTree);
        const arEntries = flatten(arTree);
        expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());

        for (const [key, enValue] of enEntries) {
          const arValue = arEntries.get(key) ?? '';
          expect(sortedPlaceholders(arValue), `${name}.${key}`).toEqual(sortedPlaceholders(enValue));
          const stripped = arValue.replace(/\{[A-Za-z0-9_]+\}/g, '');
          expect(stripped, `${name}.${key}`).toMatch(/[\u0600-\u06FF]/);
          expect(stripped, `${name}.${key}`).not.toMatch(/[A-Za-z]{2,}/);
        }
      });
    }
  });

  describe('workflow-run-context rendering', () => {
    it('renders EN workflow run context drawer with activity and footer actions', async () => {
      const options: OpenWorkflowRunContextDrawerOptions = {
        workflowRunId: 'wfr_1001',
        run: {
          id: 'wfr_1001',
          status: 'unknown_status',
          correlation_id: 'cor_1001',
          template_name: 'shipment.create',
        },
        events: [{ id: 'evt_1', event_type: 'shipment.created' }],
        onOpenTrace: () => {},
        onOpenWorkflowModule: () => {},
      };
      renderWithProviders(<WorkflowRunDrawerHarness options={options} />, { locale: 'en' });

      expect(await screen.findByText('Workflow run')).toBeInTheDocument();
      expect(screen.getByText('Workflow run context')).toBeInTheDocument();
      expect(screen.getByText('Needs review')).toBeInTheDocument();
      expect(screen.getByText('Recorded')).toBeInTheDocument();
      expect(screen.getByText('Related record: Recorded')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Open activity history' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Open workflow module' })).toBeInTheDocument();
    });

    it('renders AR workflow run context drawer and empty state without English leakage', async () => {
      const arCtx = arWorkflowRuns.workflowRuns.contextDrawer;
      const arRuns = arWorkflowRuns.workflowRuns.runsModule;
      const options: OpenWorkflowRunContextDrawerOptions = {
        workflowRunId: 'wfr_2002',
        run: { id: 'wfr_2002', status: null, correlation_id: null },
        events: [],
        onOpenTrace: () => {},
        onOpenWorkflowModule: () => {},
      };
      renderWithProviders(<WorkflowRunDrawerHarness options={options} />, { locale: 'ar' });

      expect(await screen.findByText(arRuns.workflowRun)).toBeInTheDocument();
      expect(screen.getByText(arCtx.title)).toBeInTheDocument();
      expect(screen.getByText(arCtx.awaitingSavedData)).toBeInTheDocument();
      expect(screen.getByText(arCtx.noRelatedActivityTitle)).toBeInTheDocument();
      expect(screen.getByText(arCtx.noRelatedActivityHint)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: arCtx.openActivityHistory })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: arCtx.openWorkflowModule })).toBeInTheDocument();

      const drawer = document.querySelector('.drawer') as HTMLElement;
      expect(drawer).toBeTruthy();
      expect(findUntranslated(drawer)).toEqual([]);
    });
  });

  describe('CommandsModule rendering', () => {
    const sampleCommands = [
      {
        key: 'warehouse.transfer_execute',
        label: 'Execute warehouse transfer',
        section: 'Warehouse',
        execution: { type: 'rpc', rpc: 'warehouse_transfer_execute_v1' },
        capability: 'warehouse.write',
        route_targets: { console: { path: '/platform/warehouse' } },
      },
      {
        key: 'custom.inspect',
        label: 'Inspect custom record',
        section: '',
        execution: undefined,
        capability: undefined,
        route_targets: null,
      },
    ];

    it('renders EN commands catalog, section tabs, cards, and empty filter state', async () => {
      vi.spyOn(api, 'getCommandRegistry').mockReturnValue(sampleCommands as never);

      renderWithProviders(<CommandsModule />, { locale: 'en', capabilities: ['all'] });

      expect(await screen.findByText('Governed command catalog')).toBeInTheDocument();
      expect(screen.getByPlaceholderText('Search commands…')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument();
      expect(screen.getByTestId('commands-section-Warehouse')).toHaveTextContent('Warehouse');
      expect(screen.getByTestId('commands-section-Other')).toHaveTextContent('Other');
      expect(screen.getByText('2/2')).toBeInTheDocument();

      const transferCard = screen.getByTestId('command-card-warehouse.transfer_execute');
      expect(within(transferCard).getByText('Automated action')).toBeInTheDocument();
      const targetEl = within(transferCard).getByText('warehouse_transfer_execute_v1').parentElement;
      expect(targetEl).toHaveTextContent(/^target: warehouse_transfer_execute_v1$/);
      expect(within(transferCard).getByText('granted')).toBeInTheDocument();
      expect(within(transferCard).getByText('owner workflow')).toBeInTheDocument();

      const customCard = screen.getByTestId('command-card-custom.inspect');
      expect(within(customCard).getByText('Module action')).toBeInTheDocument();
      expect(within(customCard).getByText('no capability')).toBeInTheDocument();
      const disabledTip = 'This command needs a selected record in its owning module.';
      expect(within(customCard).getByTitle(disabledTip)).toBeDisabled();

      fireEvent.change(screen.getByTestId('commands-search'), { target: { value: 'no-such-cmd' } });
      expect(screen.getByText('No commands match your filter.')).toBeInTheDocument();
    });

    it('renders AR commands catalog and denied state without English leakage', async () => {
      const arCmd = arPlatformCommands.platformCommands;
      vi.spyOn(api, 'getCommandRegistry').mockReturnValue(sampleCommands as never);

      const view = renderWithProviders(<CommandsModule />, { locale: 'ar', capabilities: ['all'] });

      expect(await screen.findByText(arCmd.governedCatalog)).toBeInTheDocument();
      expect(screen.getByPlaceholderText(arCmd.searchPlaceholder)).toBeInTheDocument();
      expect(screen.getByTestId('commands-section-Warehouse')).toHaveTextContent(arCmd.sections.warehouse);
      expect(screen.getByTestId('commands-section-Other')).toHaveTextContent(arCmd.otherSection);

      const transferCard = screen.getByTestId('command-card-warehouse.transfer_execute');
      expect(within(transferCard).getByText(arCmd.automatedAction)).toBeInTheDocument();
      expect(within(transferCard).getByText(arCmd.granted)).toBeInTheDocument();
      expect(within(transferCard).getByText(arCmd.ownerWorkflow)).toBeInTheDocument();

      const customCard = screen.getByTestId('command-card-custom.inspect');
      expect(within(customCard).getByText(arCmd.moduleAction)).toBeInTheDocument();
      expect(within(customCard).getByText(arCmd.noCapability)).toBeInTheDocument();
      expect(within(customCard).getByTitle(arCmd.ownerRequiresSelection)).toBeDisabled();
      expect(findUntranslated(view.container)).toEqual([]);

      view.unmount();

      const deniedView = renderWithProviders(<CommandsModule />, { locale: 'ar', capabilities: [] });
      expect(await screen.findByText(arCmd.permissionDenied)).toBeInTheDocument();
      expect(findUntranslated(deniedView.container)).toEqual([]);
    });
  });

  describe('ExternalIntakeWorkspaceToolbar rendering', () => {
    it('renders EN workspace toolbar groups and actions', () => {
      const ui = <ExternalIntakeWorkspaceToolbar activePath="/integrations/intake" />;
      renderWithProviders(ui, { locale: 'en', capabilities: ['all'] });

      expect(screen.getByRole('toolbar', { name: 'External Intake workspace' })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: 'Setup intake actions' })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: 'Test intake actions' })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: 'Review intake actions' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Open Sources & tokens' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Inbound requests, current step' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Open API requests' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Open Sign-in failures' })).toBeEnabled();
    });

    it('renders AR workspace toolbar groups and actions without English leakage', () => {
      const arToolbar = arIntegrationsIntake.integrationsIntake.workspaceToolbar;
      const arTitles = arRoutes.routes.titles;
      const ui = <ExternalIntakeWorkspaceToolbar activePath="/integrations/intake" />;
      const { container } = renderWithProviders(ui, { locale: 'ar', capabilities: ['all'] });

      const setupGroup = fill(arToolbar.groupAria, { group: arToolbar.groups.setup });
      const reviewGroup = fill(arToolbar.groupAria, { group: arToolbar.groups.review });
      const sourcesBtn = fill(arToolbar.openActionAria, { action: arTitles['/integrations/sources'] });
      const inboxBtn = fill(arIntakeScreens.intakeScreens.currentStep, {
        action: arToolbar.actions.inboxFailuresReplay,
      });
      const apiReqBtn = fill(arToolbar.openActionAria, { action: arToolbar.actions.apiRequestsReplay });
      const apiAuthBtn = fill(arToolbar.openActionAria, { action: arToolbar.actions.apiAuthFailures });

      expect(screen.getByRole('toolbar', { name: arToolbar.workspace })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: setupGroup })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: reviewGroup })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: sourcesBtn })).toBeEnabled();
      expect(screen.getByRole('button', { name: inboxBtn })).toBeEnabled();
      expect(screen.getByRole('button', { name: apiReqBtn })).toBeEnabled();
      expect(screen.getByRole('button', { name: apiAuthBtn })).toBeEnabled();
      expect(findUntranslated(container)).toEqual([]);
    });
  });
});

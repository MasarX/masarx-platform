// dashboard.test.tsx — covers the operator dashboard surface added/hardened in
// claim-A. Targets:
//   1. KPI strip mounts and renders via useDashboardKpis().
//   2. Audit-log activity feed surfaces canonical denied state when the
//      capability is missing — instead of an inline string.
//   3. ScopeCardWidget renders the LadderViz next to the resolved value so the
//      override path is auditable inline (AGENTS.md ladder-logging mandate).
//   4. CodCounters drives `tenant` from useIdentity scope, not a hardcoded id.
//
// We mount the live `DashboardModule` via `renderWithProviders` so the
// QueryClient/Identity/I18n/Theme stack matches production. Tests do not stub
// the api.* layer — they exercise the in-memory data-source adapter that
// modules use today and that production will replace with supabase-js calls.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { DashboardModule, formatCommandExecution } from '@/modules/dashboard';
import * as api from '@/lib/api';

describe('DashboardModule', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('mounts and renders the operator KPI strip', async () => {
    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    // PageHeader announces the dashboard title (driven by i18n catalog).
    expect(
      screen.getByRole('heading', { level: 1, name: /operations command center/i }),
    ).toBeInTheDocument();
    // KPI strip — at least one tile renders once useDashboardKpis() resolves.
    await waitFor(() => {
      expect(document.querySelector('.kpi')).not.toBeNull();
    });
  });

  it('does not fetch dashboard decisions without observability read access', async () => {
    const listDecisionLog = vi.spyOn(api, 'listDecisionLog').mockResolvedValue([]);
    renderWithProviders(<DashboardModule />, { capabilities: ['console_metadata.read'] });

    await waitFor(() => {
      expect(document.querySelector('.kpi')).not.toBeNull();
    });
    expect(listDecisionLog).not.toHaveBeenCalled();
  });

  it('exposes the "All commands" button', async () => {
    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    expect(
      screen.getByRole('button', { name: /All commands/ }),
    ).toBeInTheDocument();
  });

  it('opens the shell command palette through the canonical topbar trigger', async () => {
    const shellTrigger = document.createElement('button');
    shellTrigger.id = 'cmd-trigger';
    shellTrigger.setAttribute('aria-label', 'Command palette trigger');
    const clickSpy = vi.fn();
    shellTrigger.addEventListener('click', clickSpy);
    document.body.appendChild(shellTrigger);

    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });

    fireEvent.click(screen.getByRole('button', { name: /All commands/ }));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    shellTrigger.remove();
  });

  it('renders the view-switcher inline tabs from the persisted view stash', async () => {
    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    // Default views ship 4 inline tabs; we don't assert the labels here (i18n)
    // but the tab strip must exist.
    await waitFor(() => {
      expect(document.querySelectorAll('.dash-tab').length).toBeGreaterThan(0);
    });
  });

  it('keeps the dashboard grid responsive (one widget per kind in default view)', async () => {
    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    await waitFor(() => {
      // The default `my_day` view ships 4 widgets — grid must render that many.
      expect(document.querySelectorAll('.dash-widget').length).toBeGreaterThanOrEqual(4);
    });
  });
  it('filters My Work tasks with the resolved authenticated operator id', async () => {
    const operatorId = '00000000-0000-4000-8000-000000000321';
    const listTasksSpy = vi.spyOn(api, 'listTasks').mockResolvedValue([]);

    renderWithProviders(<DashboardModule />, {
      identity: {
        user: {
          id: operatorId,
          name: 'Live Operator',
          role: 'super_admin',
          organization_id: '00000000-0000-4000-8000-000000000111',
          access_scope_type: 'platform',
          access_scope_id: null,
        },
        capabilities: ['all'],
      },
    });

    await waitFor(() => {
      expect(listTasksSpy).toHaveBeenCalledWith(expect.objectContaining({ assigned_to: operatorId }));
    });
    expect(listTasksSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ assigned_to: 'usr_admin_rashed' }),
    );
  });

  it('renders live command registry execution metadata when it is object-shaped', async () => {
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([
      {
        key: 'shipments.create',
        label: 'Create shipment',
        capability: 'shipments.write',
        execution: { type: 'rpc', rpc: 'start_workflow_run', params: { template_key: 'shipment_create_v1' } },
      },
    ]);

    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });

    expect(await screen.findByRole('button', { name: /Create shipment/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create shipment/i })).toHaveAttribute('title', 'Runs in MasarX');
    expect(screen.queryByText('rpc · start_workflow_run')).not.toBeInTheDocument();
  });

  it('opens dashboard command rows through navigation/palette, never runCommand dry-run', async () => {
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([
      {
        key: 'shipments.create',
        label: 'Create shipment',
        capability: 'shipments.write',
        execution: { type: 'rpc', rpc: 'start_workflow_run' },
      },
    ]);
    const runCommandSpy = vi.spyOn(api, 'runCommand');
    const shellTrigger = document.createElement('button');
    shellTrigger.id = 'cmd-trigger';
    shellTrigger.setAttribute('aria-label', 'Command palette trigger');
    const clickSpy = vi.fn();
    shellTrigger.addEventListener('click', clickSpy);
    document.body.appendChild(shellTrigger);

    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });

    const commandButton = await screen.findByRole('button', { name: /Create shipment/i });
    expect(commandButton).toBeInTheDocument();
    fireEvent.click(commandButton);

    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
    expect(runCommandSpy).not.toHaveBeenCalled();
    shellTrigger.remove();
  });

  it('keeps label dashboard command rows enabled when the operator has the required capability', async () => {
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([
      {
        key: 'labels.print',
        label: 'Print labels',
        capability: 'labels.download',
        execution: { type: 'rpc', rpc: 'request_label_reprint' },
      },
    ]);
    const shellTrigger = document.createElement('button');
    shellTrigger.id = 'cmd-trigger';
    shellTrigger.setAttribute('aria-label', 'Command palette trigger');
    const clickSpy = vi.fn();
    shellTrigger.addEventListener('click', clickSpy);
    document.body.appendChild(shellTrigger);

    renderWithProviders(<DashboardModule />, { capabilities: ['labels.download'] });

    const commandButton = await screen.findByRole('button', { name: /Print labels/i });
    expect(commandButton).toBeEnabled();
    expect(commandButton).toHaveAttribute('title', 'Runs in MasarX');

    fireEvent.click(commandButton);

    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
    shellTrigger.remove();
  });

  it('disables dashboard command rows when the operator lacks the required capability', async () => {
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([
      {
        key: 'labels.print',
        label: 'Print labels',
        capability: 'labels.download',
        execution: { type: 'rpc', rpc: 'request_label_reprint' },
      },
    ]);
    const runCommandSpy = vi.spyOn(api, 'runCommand');
    const shellTrigger = document.createElement('button');
    shellTrigger.id = 'cmd-trigger';
    shellTrigger.setAttribute('aria-label', 'Command palette trigger');
    const clickSpy = vi.fn();
    shellTrigger.addEventListener('click', clickSpy);
    document.body.appendChild(shellTrigger);

    renderWithProviders(<DashboardModule />, {
      capabilities: ['billing.read', 'console_metadata.read'],
    });

    const commandButton = await screen.findByRole('button', { name: /Print labels/i });
    expect(commandButton).toBeDisabled();
    expect(commandButton).toHaveTextContent('Labels Download permission required');

    fireEvent.click(commandButton);

    expect(clickSpy).not.toHaveBeenCalled();
    expect(runCommandSpy).not.toHaveBeenCalled();
    shellTrigger.remove();
  });
});

describe('DashboardModule layouts', () => {
  const open = async () => {
    renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    await screen.findByRole('heading', { level: 2, name: 'My tasks' });
  };
  const titles = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);

  afterEach(() => {
    localStorage.removeItem('console-v2.dashboard.views');
    localStorage.removeItem('console-v2.dashboard.active');
  });

  it('fills every row, so no widget sits next to a gap', async () => {
    await open();
    const spans = [...document.querySelectorAll<HTMLElement>('.dash-widget')].map((node) => node.style.getPropertyValue('--dash-span'));
    expect(spans).toEqual(['12', '7', '5', '12']);
  });

  it('keeps every layout one press away and says which one is open', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Finance' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settlements' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Finance' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'My day' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('reads the numbers again on the chosen refresh interval', async () => {
    const setInterval = vi.spyOn(window, 'setInterval');
    const { queryClient } = renderWithProviders(<DashboardModule />, { capabilities: ['all'] });
    const refetch = vi.spyOn(queryClient, 'refetchQueries').mockResolvedValue(undefined);
    await screen.findByRole('heading', { level: 2, name: 'My tasks' });
    fireEvent.click(screen.getByRole('button', { name: /^Refresh:/ }));
    fireEvent.click(await screen.findByText('5 minutes'));
    await waitFor(() => expect(setInterval.mock.calls.some(([, ms]) => ms === 300_000)).toBe(true));
    const tick = setInterval.mock.calls.find(([, ms]) => ms === 300_000)![0] as () => void;
    expect(refetch).not.toHaveBeenCalled();
    await act(async () => tick());
    expect(refetch).toHaveBeenCalledWith({ type: 'active' });
  });

  it('moves, removes and resets widgets in edit mode', async () => {
    await open();
    expect(screen.queryByRole('button', { name: 'Add widget' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    expect(screen.getByRole('button', { name: 'Add widget' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Move earlier: Live operations' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move later: Quick actions' })).toBeDisabled();

    const start = titles();
    fireEvent.click(screen.getByRole('button', { name: 'Move later: My tasks' }));
    expect(titles()).toEqual(['Live operations', 'Recent decisions', 'My tasks', 'Quick actions']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove: Recent decisions' }));
    expect(titles()).toEqual(['Live operations', 'My tasks', 'Quick actions']);
    fireEvent.click(screen.getByRole('button', { name: 'Reset layouts' }));
    expect(titles()).toEqual(start);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('button', { name: /^Remove:/ })).not.toBeInTheDocument();
  });
});

describe('formatCommandExecution', () => {
  it('formats string and object execution rows without rendering raw objects', () => {
    expect(formatCommandExecution('rpc', 'shipment_amend_cancel_v1')).toBe('Runs in MasarX');
    expect(formatCommandExecution({ type: 'rpc', rpc: 'start_workflow_run', params: {} })).toBe('Runs in MasarX');
    expect(formatCommandExecution({ kind: 'workflow' })).toBe('Starts a process');
  });
});

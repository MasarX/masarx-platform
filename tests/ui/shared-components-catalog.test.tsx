import * as React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { DonutChart } from '../../packages/ui/src/charts/donut-chart';
import { DashboardMetricsSkeleton } from '../../packages/ui/src/dashboard-metrics-skeleton';
import { DateTimePicker } from '../../packages/ui/src/date-picker';
import { IntegrationHealth } from '../../packages/ui/src/integrations/integration-health';
import { WebhookTester } from '../../packages/ui/src/integrations/webhook-tester';
import { withMutationToast } from '../../packages/ui/src/mutation-toast';
import { Navigation } from '../../packages/ui/src/navigation';
import { NotificationCenter } from '../../packages/ui/src/notification-center';
import { PodViewer } from '../../packages/ui/src/pod/pod-viewer';
import { ResourceDetailNavigation } from '../../packages/ui/src/resource-detail-navigation';
import { ResourceDetailSkeleton } from '../../packages/ui/src/resource-detail-skeleton';
import { RouteErrorPage } from '../../packages/ui/src/route-error-page';
import { Skeleton } from '../../packages/ui/src/skeleton';
import { TableBodySkeleton } from '../../packages/ui/src/table-body-skeleton';
import { renderTypedCell } from '../../packages/ui/src/table/cell-renderer-dispatch';
import { TableResizeGuide } from '../../packages/ui/src/table/resize-guide';
import { TableViewBar } from '../../packages/ui/src/table/view-bar';
import { EmptyCanvasState } from '../../packages/ui/src/workflow-canvas/empty-canvas-state';
import { OperationPaletteItem } from '../../packages/ui/src/workflow-canvas/palette/operation-palette-item';
import {
  createEmptyWorkflowTriggerContextLookupOptions,
  useWorkflowTriggerContextLookups,
  WorkflowTriggerContextPatchControls,
} from '../../packages/ui/src/workflow-trigger-context-patch-controls';
import { createUiTranslator } from '../../packages/ui/src/i18n';
import { ResourceDetailEditable } from '../../packages/ui/src/resource-detail-editable';
import { DetailFieldEditor } from '../../packages/ui/src/detail/detail-field-editor';
import { CopyFieldButton } from '../../packages/ui/src/detail/copy-field-button';
import { ConditionalFormattingPanel } from '../../packages/ui/src/table/conditional-formatting-panel';
import { renderWithIntl } from './test-utils';

type Tree = { [key: string]: string | Tree };
type MessagesImport = Tree | { default: Tree };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Tree;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Tree;
const arMessages = { ...ar, ...(unwrapMessagesImport(consoleArRaw as MessagesImport) as Tree) };

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }), usePathname: () => '/' }));
jest.mock('@masarx/api', () => ({
  ...jest.requireActual('@masarx/api'),
  createUiClient: () => { throw new Error('offline'); },
}));

// The keys this slice adds; each must exist in both catalogs with real Arabic.
const NEW_KEYS = [
  'skeleton.loading', 'skeleton.loadingMetrics', 'skeleton.loadingDetails',
  'skeleton.loadingTable', 'mutationToast.success', 'mutationToast.failed', 'mutationToast.retry',
  'recordNavigation.previous', 'recordNavigation.next', 'resourceTable.cell.today', 'resourceTable.cell.yesterday',
  'resourceTable.cell.daysAgo', 'resourceTable.columns.widthPx', 'workflowStudio.steps.flow.canvas.nodes.insertStep',
  'workflowStudio.steps.flow.canvas.nodes.trigger', 'workflowStudio.steps.flow.canvas.nodes.stepOff',
  'workflowStudio.steps.flow.canvas.nodes.stepFallback', 'workflowStudio.steps.flow.canvas.nodes.quickAdd',
  ...['client', 'noClient', 'sender', 'noSender', 'serviceType', 'noServiceType', 'loading', 'loadFailed'].map((k) => `workflowStudio.triggers.contextPatch.${k}`),
  'notificationCenter.ariaUnread', 'podViewer.close', 'integrationHealth.responseMs',
  ...['requestFailed', 'urlLabel', 'payloadLabel', 'send', 'durationMs'].map((k) => `webhookTester.${k}`),
];

// Strings the held files now read (QA rulings: #302 comment 7316420476, #1452 comment 7317451743); each needs real Arabic.
const CF_OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'empty', 'notEmpty'];
const HELD_KEYS = [
  'resourceDetail.edit', 'resourceDetail.editor.save', 'resourceDetail.editor.saving', 'resourceDetail.editor.cancel',
  ...['copied', 'copyFailed', 'copiedDescription', 'copyAria', 'copyValue', 'copy'].map((k) => `copyField.${k}`),
  ...['title', 'addRule', 'valuePlaceholder', 'backgroundColor', 'scopeRow', 'scopeCell', ...CF_OPERATORS.map((o) => `operators.${o}`)]
    .map((k) => `resourceTable.conditionalFormatting.${k}`),
];

const lookup = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree | undefined>((node, part) => (node as Tree | undefined)?.[part], tree);

test.each([...NEW_KEYS, ...HELD_KEYS])('ui.%s exists in English and Arabic, and the Arabic is translated', (key) => {
  const english = lookup(en, `ui.${key}`);
  const arabic = lookup(ar, `ui.${key}`);
  expect(typeof english).toBe('string');
  expect(typeof arabic).toBe('string');
  expect(arabic).not.toBe(english);
});

describe.each([
  { locale: 'en', catalog: en, messages: undefined },
  { locale: 'ar', catalog: ar, messages: arMessages },
] as const)('shared component copy in $locale', ({ locale, catalog, messages }) => {
  const s = (path: string, values: Record<string, string | number> = {}) =>
    String(lookup(catalog, `ui.${path}`)).replace(/\{(\w+)\}/g, (_m, name: string) => String(values[name]));
  const intl = (ui: React.ReactElement) => renderWithIntl(ui, { locale, ...(messages ? { messages } : {}) });
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  beforeEach(() => { process.env.NEXT_PUBLIC_LOCALE = locale; });
  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test('loading skeletons name their status', () => {
    render(<><Skeleton /><DashboardMetricsSkeleton /><ResourceDetailSkeleton /><TableBodySkeleton /></>);
    for (const key of ['loading', 'loadingMetrics', 'loadingDetails', 'loadingTable']) {
      expect(screen.getByRole('status', { name: s(`skeleton.${key}`) })).toBeInTheDocument();
    }
  });

  test('mutation toasts fall back to catalog messages', async () => {
    const toast = jest.fn(() => 'id');
    await withMutationToast(toast, Promise.resolve(1));
    await expect(withMutationToast(toast, Promise.reject('x'), { onRetry: jest.fn() })).rejects.toBe('x');
    expect(toast).toHaveBeenNthCalledWith(1, expect.objectContaining({ title: s('mutationToast.success') }));
    expect(toast).toHaveBeenNthCalledWith(2, expect.objectContaining({
      title: s('mutationToast.failed'), action: expect.objectContaining({ label: s('mutationToast.retry') }),
    }));
  });

  test('notification bell, record navigation and route error action', () => {
    render(<NotificationCenter notifications={[]} unreadCount={3} />);
    expect(screen.getByRole('button', { name: s('notificationCenter.ariaUnread', { count: 3 }) })).toBeInTheDocument();
    render(<ResourceDetailNavigation prevHref="/a" nextHref="/b" />);
    expect(screen.getByRole('button', { name: s('recordNavigation.previous') })).toHaveAttribute('title', s('recordNavigation.previous'));
    expect(screen.getByRole('button', { name: s('recordNavigation.next') })).toHaveAttribute('title', s('recordNavigation.next'));
    render(<RouteErrorPage error={new Error('boom')} reset={jest.fn()} />);
    expect(screen.getByRole('button', { name: s('feedback.error.action') })).toBeInTheDocument();
  });

  test('integration health and the webhook tester', async () => {
    render(<IntegrationHealth integrations={[{ id: 'i1', name: 'Carrier A', type: 'api', status: 'degraded', avgResponseMs: 80 }]} />);
    expect(screen.getAllByText(s('integrationHealth.degraded')).length).toBeGreaterThan(1);
    expect(screen.getByText(s('integrationHealth.responseMs', { ms: 80 }))).toBeInTheDocument();
    const onSendTest = jest.fn().mockRejectedValueOnce('x').mockResolvedValueOnce({ status: 200, statusText: 'OK', durationMs: 42, body: '' });
    render(<WebhookTester defaultUrl="https://example.com/hook" onSendTest={onSendTest} />);
    expect(screen.getByText(s('webhookTester.urlLabel'))).toBeInTheDocument();
    expect(screen.getByText(s('webhookTester.payloadLabel'))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: s('webhookTester.send') }));
    expect(await screen.findByText(s('webhookTester.requestFailed'))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: s('webhookTester.send') }));
    expect(await screen.findByText(s('webhookTester.durationMs', { ms: 42 }))).toBeInTheDocument();
  });

  test('proof of delivery, donut, navigation and time picker', () => {
    render(<PodViewer pod={{ otpConfirmed: true }} />);
    expect(screen.getByText(s('podViewer.otpVerified'))).toBeInTheDocument();
    expect(screen.getByText(s('podViewer.confirmed'))).toBeInTheDocument();
    render(<DonutChart data={[]} />);
    expect(screen.getByText(s('charts.noData'))).toBeInTheDocument();
    render(<Navigation sections={[{ id: 'ops', label: 'Ops', items: [{ id: 'a', label: 'A', href: '/a' }] }]} />);
    expect(screen.getByRole('navigation', { name: s('navigation.mainLabel') })).toBeInTheDocument();
    intl(<DateTimePicker value={new Date(2026, 0, 10, 12, 30)} onChange={jest.fn()} />);
    expect(screen.getByLabelText(s('timePicker.ariaLabel'))).toBeInTheDocument();
  });

  test('table resize guide, view bar and relative dates', () => {
    render(<TableResizeGuide guide={{ x: 10, width: 118 }} />);
    expect(screen.getByText(s('resourceTable.columns.widthPx', { width: 120 }))).toBeInTheDocument();
    const t = createUiTranslator('ui.resourceTable', { locale, messages: catalog });
    render(<TableViewBar t={t as never} views={[{ id: 'v1', label: 'Default' }]} activeViewId="v1" onViewChange={jest.fn()} viewTabsMax={5}
      viewDirty={false} hasBaseHref canManageViews activePanel={null} onPanelToggle={jest.fn()} onResetView={jest.fn()}
      sortingLabel="" groupingLabel="" filtersLabel="" filtersCount={1} sortCount={0} groupCount={0} visibleColumnsCount={1}
      totalColumnsCount={1} filterChips={[{ id: 'c1', label: 'Status', type: 'filter' }]} onRemoveChip={jest.fn()}
      onSaveFiltersAsView={jest.fn()} />);
    expect(screen.getByRole('button', { name: s('resourceTable.viewBar.saveFiltersAsView') }))
      .toHaveAttribute('title', s('resourceTable.viewBar.saveFiltersAsViewTitle'));
    const day = 86_400_000;
    const cell = (offset: number) => render(<>{renderTypedCell({ key: 'd', label: 'D', renderType: 'date' }, new Date(Date.now() - offset).toISOString(), { primary: '' }, false)}</>)
      .container.querySelector('span');
    expect(cell(0)).toHaveAttribute('title', s('resourceTable.cell.today'));
    expect(cell(day)).toHaveAttribute('title', s('resourceTable.cell.yesterday'));
    // Arabic needs the "few" plural form here; the UI Jest next-intl mock formats only one/other until #1424 (PR #1435).
    expect(cell(3 * day)).toHaveAttribute('title', locale === 'ar' ? 'قبل 3 أيام' : '3d ago');
  });

  test('workflow canvas empty state, palette item and trigger context controls', async () => {
    render(<EmptyCanvasState onAddFirstStep={jest.fn()} />);
    expect(screen.getByText(s('workflowStudio.steps.flow.emptyState.title'))).toBeInTheDocument();
    expect(screen.getByText(s('workflowStudio.steps.flow.emptyState.description'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: s('workflowStudio.steps.flow.emptyState.action') })).toBeInTheDocument();
    const match = { handlerKey: 'notify', notes: null, docUrl: '/docs/notify', handlerSchema: null, handlerName: null, handlerVersion: null,
      uiLabel: 'Notify', uiCategory: null, uiDescription: null, configSchemaCategory: null };
    render(<OperationPaletteItem match={match} index={0} canAdd onQuickAdd={jest.fn()} onDragStart={jest.fn()} onDragEnd={jest.fn()} />);
    expect(screen.getByText(s('workflowStudio.steps.builder.docs'))).toBeInTheDocument();
    expect(screen.getByText(s('workflowStudio.steps.flow.canvas.nodes.quickAdd'))).toBeInTheDocument();
    const cp = (key: string) => s(`workflowStudio.triggers.contextPatch.${key}`);
    const props = { value: '{}', onChange: jest.fn(), label: 'Context', hint: '', invalidContextPatchMessage: 'bad', formatLabel: 'Format', resetLabel: 'Reset' };
    render(<WorkflowTriggerContextPatchControls {...props} lookupOptions={{ ...createEmptyWorkflowTriggerContextLookupOptions(), loading: true }} />);
    for (const key of ['client', 'sender', 'serviceType', 'loading']) expect(screen.getByText(cp(key))).toBeInTheDocument();
    for (const key of ['noClient', 'noSender', 'noServiceType']) expect(screen.getByRole('option', { name: cp(key) })).toBeInTheDocument();
    const { result } = renderHook(() => useWorkflowTriggerContextLookups(true));
    await waitFor(() => expect(result.current.error).toBe(cp('loadFailed')));
  });

  test('inline detail edit, copy button and conditional formatting panel', () => {
    intl(<ResourceDetailEditable data={{ name: 'Widget A' }} columns={[{ key: 'name', label: 'Name', editMode: 'inline', editType: 'text' }]}
      resourceKey="widgets" recordId="w_1" onUpdate={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: s('resourceDetail.edit') }));
    expect(screen.getByRole('button', { name: s('resourceDetail.editor.save') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: s('resourceDetail.editor.cancel') })).toBeInTheDocument();
    render(<DetailFieldEditor fieldKey="name" label="Name" editType="text" value="x" saving onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByRole('button', { name: s('resourceDetail.editor.saving') })).toBeInTheDocument();
    intl(<CopyFieldButton value="x" />);
    expect(screen.getByRole('button', { name: s('copyField.copyValue') })).toHaveAttribute('title', s('copyField.copy'));
    intl(<CopyFieldButton value="x" label="Name" />);
    expect(screen.getByRole('button', { name: s('copyField.copyAria', { label: 'Name' }) })).toBeInTheDocument();
    const t = createUiTranslator('ui.resourceTable', { locale, messages: catalog });
    const rule = { id: 'r1', field: 'name', operator: 'eq' as const, value: '', style: { bgColor: null, textColor: null, bold: null }, scope: 'row' as const };
    render(<ConditionalFormattingPanel t={t as never} columns={[{ key: 'name', label: 'Name' }]} rules={[rule]} onRulesChange={jest.fn()} />);
    const cf = (key: string) => s(`resourceTable.conditionalFormatting.${key}`);
    expect(screen.getByText(cf('title'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: cf('addRule') })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(cf('valuePlaceholder'))).toBeInTheDocument();
    expect(screen.getByTitle(cf('backgroundColor'))).toBeInTheDocument();
    for (const key of ['scopeRow', 'scopeCell', ...CF_OPERATORS.map((o) => `operators.${o}`)]) {
      expect(screen.getByRole('option', { name: cf(key) })).toBeInTheDocument();
    }
  });
});

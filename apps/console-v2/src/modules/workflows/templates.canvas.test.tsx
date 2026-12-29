// The studio canvas: steps wrap and zoom, codes read as words, phones show one pane at a time.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { TemplatesModule } from '@/modules/workflows/templates';

const open = async (locale: 'en' | 'ar' = 'en') => {
  renderWithProviders(<TemplatesModule />, { locale, capabilities: ['all'] });
  return screen.findByRole('region', { name: locale === 'en' ? /Workflow template canvas/ : /قالب/ });
};
const pressed = (canvas: HTMLElement) => within(canvas).getByRole('button', { pressed: true });
const nodes = () => [...document.querySelectorAll<HTMLElement>('.wf-node')];

afterEach(() => vi.unstubAllGlobals());

describe('Template studio canvas', () => {
  it('stacks the steps in one column when there is no room, and zooms', async () => {
    const user = userEvent.setup();
    const canvas = await open();
    // jsdom reports no size, so the canvas uses its narrow default width.
    const main = nodes().slice(0, 3);
    expect(new Set(main.map((node) => node.style.left)).size).toBe(1);
    expect(new Set(main.map((node) => node.style.top)).size).toBe(3);

    const zoom = within(canvas).getByRole('group', { name: 'Zoom' });
    expect(zoom).toHaveTextContent('100%');
    await user.click(within(zoom).getByRole('button', { name: 'Zoom out' }));
    expect(zoom).toHaveTextContent('90%');
    await user.click(within(zoom).getByRole('button', { name: 'Zoom in' }));
    expect(zoom).toHaveTextContent('100%');
  });

  it('names operations in words and says where the step is', async () => {
    await open();
    const inspector = document.querySelector<HTMLElement>('.wf-inspector')!;
    expect(inspector).toHaveTextContent(/Trigger · Step 1 of \d+/);
    expect(inspector.querySelector('.wf-insp__step-id')?.textContent).not.toMatch(/[._]/);
    expect(within(inspector).getByRole('button', { name: 'Step actions' })).toBeInTheDocument();
  });

  it('edits the step name from the keyboard', async () => {
    const user = userEvent.setup();
    await open();
    screen.getByRole('button', { name: /^Change Display label/ }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Display label' })).toHaveFocus();
  });

  it('left arrow leads to the next step in Arabic', async () => {
    const canvas = await open('ar');
    const first = pressed(canvas).dataset.stepId;
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    expect(pressed(canvas).dataset.stepId).toBe(first);
    fireEvent.keyDown(canvas, { key: 'ArrowLeft' });
    expect(pressed(canvas).dataset.stepId).not.toBe(first);
  });

  it('shows one pane at a time on a phone and keeps every pane reachable', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media.includes('max-width'),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const user = userEvent.setup();
    renderWithProviders(<TemplatesModule />, { locale: 'en', capabilities: ['all'] });
    const panes = await screen.findByRole('group', { name: 'Studio sections' });
    expect(document.querySelector('.wf-palette')).not.toBeNull();
    expect(document.querySelector('.wf-canvas-wrap')).toBeNull();

    await user.click(document.querySelector<HTMLElement>('.wf-tpl-card')!);
    expect(document.querySelector('.wf-canvas-wrap')).not.toBeNull();
    expect(document.querySelector('.wf-palette')).toBeNull();

    await user.click(nodes()[1]!);
    expect(document.querySelector('.wf-inspector')).not.toBeNull();
    await user.click(within(panes).getByRole('button', { name: 'Templates' }));
    expect(document.querySelector('.wf-palette')).not.toBeNull();
  });

  it('keeps wf-node accessible names aligned with visible text and localizes Archive in Arabic', async () => {
    const arWords = (await import('@/lib/seed-raw/i18n/areas/ar/workflow-words')).default;
    expect(arWords.workflowWords.workflow_status_action.archived).toBe('أرشفة');
    expect(arWords.workflowWords.workflow_status.archived).toBe('مؤرشف');

    await open('ar');
    const firstNode = nodes()[0]!;
    expect(firstNode).not.toHaveAttribute('aria-label');
    const subText = firstNode.querySelector('.wf-node__sub')?.textContent?.trim();
    expect(subText).toBeTruthy();
    expect(firstNode.textContent).toContain(subText!);

    const editable = document.querySelector<HTMLElement>('.wf-field__val button');
    expect(editable?.style.minWidth).toMatch(/^0(px)?$/);
    expect(editable?.style.overflowWrap).toBe('anywhere');
    expect(editable?.querySelector('bdi')).toHaveAttribute('dir', 'auto');
  });
});

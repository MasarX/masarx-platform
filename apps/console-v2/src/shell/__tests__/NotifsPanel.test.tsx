// Regression tests for P1-8: NotifsPanel Escape dismissal, focus restoration, and 24x24px WCAG 2.5.8 targets.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { NotifsPanel } from '@/shell/NotifsPanel';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return { ...actual, useRouter: () => ({ navigate: vi.fn() }) };
});

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), '../../styles');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NotifsPanel Escape dismissal & target sizes (P1-8)', () => {
  it('closes on Escape when open and unpinned, restoring focus to the notifications trigger', () => {
    const onClose = vi.fn();
    renderWithProviders(
      <>
        <button id="notifs-trigger" type="button">
          Notifications
        </button>
        <NotifsPanel open pinned={false} onTogglePin={vi.fn()} onClose={onClose} />
      </>,
      { locale: 'en' },
    );

    const trigger = document.getElementById('notifs-trigger') as HTMLButtonElement;
    const closeBtn = screen.getByRole('button', { name: 'Close' });
    closeBtn.focus();
    expect(closeBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveFocus();
  });

  it('does not dismiss on Escape when pinned', () => {
    const onClose = vi.fn();
    renderWithProviders(
      <NotifsPanel open pinned onTogglePin={vi.fn()} onClose={onClose} />,
      { locale: 'en' },
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('enforces >= 24x24px WCAG 2.5.8 hit targets on .notifs-panel__pin and .chip-clear', () => {
    const shellCss = readFileSync(resolve(STYLES, 'shell.css'), 'utf8');
    const componentsCss = readFileSync(resolve(STYLES, 'components.css'), 'utf8');

    const pinRule = /\.notifs-panel__pin\s*\{([^}]*)\}/.exec(shellCss)?.[1] ?? '';
    expect(pinRule).toMatch(/min-width:\s*24px/);
    expect(pinRule).toMatch(/min-height:\s*24px/);

    const chipClearRule = /\.chip-clear\s*\{([^}]*)\}/.exec(componentsCss)?.[1] ?? '';
    expect(chipClearRule).toMatch(/min-width:\s*24px/);
    expect(chipClearRule).toMatch(/min-height:\s*24px/);
  });
});

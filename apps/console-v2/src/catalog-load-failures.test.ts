import { act, fireEvent, renderHook, screen, within } from '@testing-library/react';
import ReactDOM from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./App', () => ({ App: () => null }));

const catalogError = new Error('Arabic catalog failed to load');

describe('Console V2 catalog load failures', () => {
  beforeEach(() => {
    // The shared test setup preloads both catalogs. Start with an empty cache.
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem('console-v2.locale');
    document.documentElement.removeAttribute('lang');
    document.documentElement.removeAttribute('dir');
  });

  it('shows the startup error and reloads the page when Try again is clicked', async () => {
    localStorage.setItem('console-v2.locale', 'ar');
    const loader = await import('./lib/i18n-catalog');
    const loadCatalog = vi.spyOn(loader, 'loadConsoleCatalog').mockRejectedValueOnce(catalogError);
    const telemetry = await import('./lib/telemetry');
    vi.spyOn(telemetry, 'startTelemetry').mockImplementation(() => {});
    vi.spyOn(telemetry, 'reportError').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const reload = vi.fn();
    // Vitest exposes a configurable window.location. The jsdom reload method is read-only.
    vi.stubGlobal('location', { ...window.location, reload });

    const container = document.createElement('div');
    container.id = 'root';
    document.body.append(container);
    const root = ReactDOM.createRoot(container);
    vi.spyOn(ReactDOM, 'createRoot').mockReturnValue(root);

    try {
      await act(async () => {
        await import('./main');
      });

      expect(loadCatalog).toHaveBeenCalledTimes(1);
      expect(loadCatalog).toHaveBeenCalledWith('ar');
      const alertEl = screen.getByRole('alert');
      expect(alertEl).toHaveAttribute('dir', 'rtl');
      expect(alertEl).toHaveAttribute('lang', 'ar');
      const alert = within(alertEl);
      expect(alert.getByRole('heading', { name: 'حدث خطأ غير متوقع' })).toBeVisible();
      expect(alert.getByText('حدث خطأ غير متوقع. تم إشعار الفريق المختص.')).toBeVisible();
      expect(alertEl.textContent).not.toContain('Arabic catalog failed to load');
      expect(reload).not.toHaveBeenCalled();

      fireEvent.click(alert.getByRole('button', { name: 'حاول مرة أخرى' }));

      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps English active and reports a failed switch to Arabic', async () => {
    localStorage.setItem('console-v2.locale', 'en');
    const loader = await import('./lib/i18n-catalog');
    await loader.loadConsoleCatalog('en');
    const loadCatalog = vi.spyOn(loader, 'loadConsoleCatalog').mockRejectedValueOnce(catalogError);
    const telemetry = await import('./lib/telemetry');
    const reportError = vi.spyOn(telemetry, 'reportError').mockImplementation(() => {});
    const { I18nProvider, useI18n } = await import('./lib/i18n');
    const { result } = renderHook(useI18n, { wrapper: I18nProvider });

    await act(async () => {
      result.current.setLocale('ar');
    });

    expect(loadCatalog).toHaveBeenCalledTimes(1);
    expect(loadCatalog).toHaveBeenCalledWith('ar');
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(catalogError, { locale: 'ar' });
    expect(result.current.locale).toBe('en');
    expect(result.current.t('shell.userMenu.access')).toBe('Access control');
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
    expect(localStorage.getItem('console-v2.locale')).toBe('en');
  });
});

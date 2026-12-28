// imports-limits.arabic.test.tsx: the import studio shows its file and row limits and its file errors
// in the app language, with digits from the app's Intl locale (issue #972). Sample data is synthetic.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { ImportsModule } from '@/modules/platform/imports';
import * as api from '@/lib/api';

const CAPS = ['imports.read', 'imports.write', 'mappings.read', 'mappings.write', 'shipments.read', 'shipments.write'];

// 1.5 KB file limit and 5,000 rows; the uploaded file reports 2 MB.
const REGISTRY = {
  shipments: {
    key: 'shipments',
    import: { enabled: true, accepted_formats: ['csv', 'xls', 'xlsx'], max_file_bytes: 1536, max_rows: 5000 },
    columns: [],
  },
};

// en-ZA writes 1.5 as "1,5" and groups thousands with a no-break space, unlike the runtime default
// locale, so the English rows prove the app formatter is used. ar-EG gives Arabic-Indic digits.
const CASES = [
  {
    locale: 'en' as const,
    languages: ['en-ZA'],
    uploadButton: 'Upload file',
    fileInput: 'CSV/XLS/XLSX file',
    prepareButton: 'Prepare file',
    limits: 'File 1,5 KB - Rows 5 000',
    tooLarge: 'The selected import file is 2 MB, which is larger than the configured 1,5 KB limit for shipments. Split the file and try again.',
  },
  {
    locale: 'ar' as const,
    languages: ['ar-EG'],
    uploadButton: 'رفع ملف',
    fileInput: 'ملف CSV/XLS/XLSX',
    prepareButton: 'تجهيز الملف',
    limits: 'الملف ١٫٥ ك.ب - الصفوف ٥٬٠٠٠',
    tooLarge: 'حجم ملف الاستيراد المحدد ٢ م.ب، وهو أكبر من الحد المهيأ ١٫٥ ك.ب لاستيراد shipments. قسّم الملف وحاول مرة أخرى.',
  },
];

function importFile(name: string, size: number): File {
  const file = new File(['tracking_number\nMX-1\n'], name, { type: 'text/csv' });
  Object.defineProperty(file, 'size', { configurable: true, value: size });
  return file;
}

beforeEach(() => {
  window.history.pushState(null, '', '/platform/imports');
  vi.spyOn(api, 'getReadRegistry').mockReturnValue(REGISTRY);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (window.navigator as { languages?: readonly string[] }).languages;
});

describe.each(CASES)('Import studio limits ($locale)', (c) => {
  beforeEach(() => {
    Object.defineProperty(window.navigator, 'languages', { configurable: true, value: c.languages });
  });

  it('shows the file and row limits in the app language', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportsModule />, { locale: c.locale, capabilities: CAPS });

    await user.click(await screen.findByRole('button', { name: c.uploadButton }));
    expect((await screen.findByTestId('resource-import-studio-limits')).textContent).toBe(c.limits);
  });

  it('rejects a file over the size limit with the sizes in the app language', async () => {
    const user = userEvent.setup();
    const prepareSpy = vi.spyOn(api, 'resource_import_studio_prepare_v1');
    renderWithProviders(<ImportsModule />, { locale: c.locale, capabilities: CAPS });

    await user.click(await screen.findByRole('button', { name: c.uploadButton }));
    await user.upload(await screen.findByLabelText(c.fileInput), importFile('shipments.csv', 2 * 1024 * 1024));
    await user.click(screen.getByRole('button', { name: c.prepareButton }));

    const error = await screen.findByTestId('resource-import-studio-error');
    expect(within(error).getByText(c.tooLarge)).toBeInTheDocument();
    expect(prepareSpy).not.toHaveBeenCalled();
  });
});

describe('Import studio file type error in Arabic', () => {
  beforeEach(() => {
    Object.defineProperty(window.navigator, 'languages', { configurable: true, value: ['ar-EG'] });
  });

  it('names the rejected file type in Arabic', async () => {
    // The input's accept attribute would drop the .txt file before the app's own type check runs.
    const user = userEvent.setup({ applyAccept: false });
    renderWithProviders(<ImportsModule />, { locale: 'ar', capabilities: CAPS });

    await user.click(await screen.findByRole('button', { name: 'رفع ملف' }));
    await user.upload(await screen.findByLabelText('ملف CSV/XLS/XLSX'), importFile('shipments.txt', 64));
    await user.click(screen.getByRole('button', { name: 'تجهيز الملف' }));

    const error = await screen.findByTestId('resource-import-studio-error');
    // The accepted-formats list follows the list format policy (#1446), so only the leading sentence is pinned here.
    expect(within(error).getByText(/^نوع الملف \.txt غير مقبول لاستيراد shipments\. الصيغ المقبولة: /)).toBeInTheDocument();
  });
});

describe.each([
  {
    locale: 'en' as const,
    uploadButton: 'Upload file',
    fileInput: 'CSV/XLS/XLSX file',
    prepareButton: 'Prepare file',
    refused: 'Only MasarX staff can import this kind of record. Choose another one.',
  },
  {
    locale: 'ar' as const,
    uploadButton: 'رفع ملف',
    fileInput: 'ملف CSV/XLS/XLSX',
    prepareButton: 'تجهيز الملف',
    refused: 'هذا النوع من السجلات يستورده فريق مسار إكس فقط. اختر نوعًا آخر.',
  },
])('Import studio refusal ($locale)', (c) => {
  it('says in the app language why this kind of record cannot be imported', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'resource_import_studio_prepare_v1').mockRejectedValue(
      new Error('tabular_import_prepare_v1 shipments cannot be imported here: only platform staff can import it'),
    );
    renderWithProviders(<ImportsModule />, { locale: c.locale, capabilities: CAPS });

    await user.click(await screen.findByRole('button', { name: c.uploadButton }));
    await user.upload(await screen.findByLabelText(c.fileInput), importFile('shipments.csv', 64));
    await user.click(screen.getByRole('button', { name: c.prepareButton }));

    expect(within(await screen.findByTestId('resource-import-studio-error')).getByText(c.refused)).toBeInTheDocument();
  });
});

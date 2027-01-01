import { auditBrowserExport, type BrowserExportKind } from '@masarx/api/browser-export';
import { pushToast } from '@/components/toastStore';
import type { Translate } from './i18n';
import { SEED_MODE_ENABLED } from './seed-loader';
import { getSupabaseClient } from './supabase';

/** File names and contents stay on the device. Only the fixed kind crosses the API. */
export async function downloadBrowserExport(
  t: Translate,
  kind: BrowserExportKind,
  filename: string,
  contents: string,
): Promise<boolean> {
  try {
    const client = getSupabaseClient();
    const confirmed = client ? await auditBrowserExport(client, kind) : SEED_MODE_ENABLED;
    if (!confirmed) {
      throw new Error('Export request unconfirmed');
    }
    const type = kind.endsWith('_json') ? 'application/json' : 'text/csv;charset=utf-8';
    const url = URL.createObjectURL(new Blob([contents], { type }));
    const link = document.createElement('a');
    try {
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
    } finally {
      link.remove();
      const revoke = () => URL.revokeObjectURL(url);
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(revoke);
      else revoke();
    }
    return true;
  } catch {
    pushToast(t('shell.table.exportFailed'), 'danger');
    return false;
  }
}

import { useCallback } from 'react';
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';

/** The name of a saved code in the app language, or null when neither the setup nor the catalog has one.
 *  `configuredLabel` is for words kept beside a setup row, such as the name of its on/off action. */
export type WorkflowWord = (
  category: string,
  value: unknown,
  configuredLabel?: string | null,
) => string | null;

export function useWorkflowWord(): WorkflowWord {
  const { t, locale } = useI18n();
  return useCallback(
    (category, value, configuredLabel) => {
      const raw = String(value ?? '').trim();
      if (!raw) return null;
      const configured = configuredLabel ?? lookupRow(category, raw)?.label ?? null;
      const translated = catalogLabel(t, `workflowWords.${category}`, raw);
      // Configured labels are written in English.
      return locale === 'en' ? (configured ?? translated) : (translated ?? configured);
    },
    [locale, t],
  );
}

/** A saved event or entry point in words. */
export function workflowEventLabel(value: unknown, word: WorkflowWord): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  return word('workflow_binding_event', raw) ?? word('request_entry_point', raw) ?? humanizeToken(raw);
}

// _lookup-words.ts: names a lookup code in the operator's language, else by its catalog label.
import type { Translate } from '@/lib/i18n';

export function lookupWord(t: Translate, category: string, value: string, label?: string | null): string {
  return t(`intakeScreens.lookups.${category}.${value}`, label || value);
}

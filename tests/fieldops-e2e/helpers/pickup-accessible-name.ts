import type { FieldOpsStrings } from '../../../apps/fieldops/src/i18n';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Arabic labels isolate substituted values with Unicode direction controls.
// Match the rendered accessible-name contract instead of concatenating raw
// template text with the visible pickup reference.
const directionControls = '[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]*';

export function pickupAccessibleNamePattern(
  strings: Pick<FieldOpsStrings, 'pickupsScreen'>,
  displayRef: string,
): RegExp {
  const source = strings.pickupsScreen.openPickupA11y
    .split(/(\{id\}|\{merchant\})/g)
    .map((part) => {
      if (part === '{id}') return `${directionControls}${escapeRegExp(displayRef)}${directionControls}`;
      if (part === '{merchant}') return '[\\s\\S]*?';
      return escapeRegExp(part);
    })
    .join('');
  return new RegExp(`^${source}$`);
}

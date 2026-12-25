import { MOBILE_V2_THEMES } from '../../../apps/fieldops/src/mobile-v2-themes';

// The computed background of the driver app tab bar, read from the theme so a restyle cannot leave it stale.
export function tabBarColor(theme: 'light' | 'dark'): string {
  const hex = MOBILE_V2_THEMES[theme].surface;
  return `rgb(${[1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16)).join(', ')})`;
}

// DeferredPalette.tsx - the command palette, loaded on first open or by preloadPalette().
// A palette that cannot load closes and says so; the next open tries again.
import { useEffect, useState, type ComponentType } from 'react';
import type { PaletteItem, PaletteProps } from './Palette';
import { pushToast } from './toastStore';
import { useT } from '@/lib/i18n';

let Palette: ComponentType<PaletteProps> | null = null;

export async function preloadPalette(): Promise<void> {
  Palette ??= (await import('./Palette')).Palette;
}

export function DeferredPalette<T extends PaletteItem = PaletteItem>(props: PaletteProps<T>) {
  const { open, onClose } = props;
  const t = useT();
  const [, setLoaded] = useState(false);

  useEffect(() => {
    if (!open || Palette) return;
    let active = true;
    preloadPalette().then(
      () => {
        if (active) setLoaded(true);
      },
      () => {
        if (!active) return;
        onClose();
        pushToast(t('states.deferredLoadErrorHint'), 'danger');
      },
    );
    return () => {
      active = false;
    };
  }, [open, onClose, t]);

  // Callers pick items of their own type; the palette only hands them back.
  return Palette ? <Palette {...(props as unknown as PaletteProps)} /> : null;
}

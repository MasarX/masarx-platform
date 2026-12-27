// DeferredDialog.tsx - a dialog whose code loads when it is opened. One that cannot load closes and says so.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { pushToast } from './toastStore';
import { useT } from '@/lib/i18n';

export function DeferredDialog<T>({
  load,
  onClose,
  children,
}: {
  load: () => Promise<T>;
  onClose: () => void;
  children: (module: T) => ReactNode;
}) {
  const t = useT();
  const [module, setModule] = useState<{ value: T } | null>(null);
  const fail = useRef(() => {});
  useEffect(() => {
    fail.current = () => {
      onClose();
      pushToast(t('states.deferredLoadErrorHint'), 'danger');
    };
  });

  useEffect(() => {
    let active = true;
    load().then(
      (value) => {
        if (active) setModule({ value });
      },
      () => {
        if (active) fail.current();
      },
    );
    return () => {
      active = false;
    };
  }, [load]);

  return module ? children(module.value) : null;
}

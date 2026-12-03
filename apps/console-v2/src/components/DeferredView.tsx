import { useEffect, useState, type ReactNode } from 'react';
import { Button } from './Button';
import { StateView } from './StateView';
import { useI18n } from '@/lib/i18n';

type LoadState<T> =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; module: T };

interface DeferredViewProps<T> {
  load: () => Promise<T>;
  children: (module: T) => ReactNode;
}

export function DeferredView<T>({ load, children }: DeferredViewProps<T>) {
  const { t } = useI18n();
  const [state, setState] = useState<LoadState<T>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void load().then(
      (module) => {
        if (active) setState({ status: 'ready', module });
      },
      () => {
        if (active) setState({ status: 'error' });
      },
    );
    return () => { active = false; };
  }, [load, attempt]);

  if (state.status === 'ready') return children(state.module);
  if (state.status === 'loading') return <StateView kind="loading" />;

  function retry() {
    setState({ status: 'loading' });
    setAttempt((current) => current + 1);
  }

  return (
    <StateView
      kind="error"
      hint={t('states.deferredLoadErrorHint')}
      action={<Button label={t('common.retry')} iconName="refresh" kind="primary" onClick={retry} />}
    />
  );
}

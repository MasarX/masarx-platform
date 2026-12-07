import { Suspense, lazy, useEffect, useState } from 'react';

function loadReactQueryDevtools() {
  return import('@tanstack/react-query-devtools').then((mod) => ({
    default: mod.ReactQueryDevtools,
  }));
}

const LazyReactQueryDevtools = import.meta.env.DEV ? lazy(loadReactQueryDevtools) : null;

export function QueryDevtools() {
  const [showDevtools, setShowDevtools] = useState(false);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const toggle = () => setShowDevtools((v) => !v);
    window.toggleQueryDevtools = toggle;
    return () => {
      if (window.toggleQueryDevtools === toggle) {
        delete window.toggleQueryDevtools;
      }
    };
  }, []);

  if (!import.meta.env.DEV || !showDevtools || !LazyReactQueryDevtools) return null;

  return (
    <Suspense fallback={null}>
      <LazyReactQueryDevtools initialIsOpen={false} />
    </Suspense>
  );
}

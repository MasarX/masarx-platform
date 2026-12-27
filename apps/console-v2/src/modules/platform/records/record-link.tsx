import type { CSSProperties, ReactNode } from 'react';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';

/** A console link that stays in the app on a plain click and opens a new tab the usual ways. */
export function RecordLink({
  href,
  className,
  style,
  testId,
  children,
}: {
  href: string;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  children: ReactNode;
}) {
  const go = useConsoleNavigator();
  return (
    <a
      href={href}
      className={className}
      style={style}
      data-testid={testId}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        go(href);
      }}
    >
      {children}
    </a>
  );
}

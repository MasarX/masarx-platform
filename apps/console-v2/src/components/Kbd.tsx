// Kbd.tsx — inline keyboard hint (e.g. "esc", "⌘K"). Class `kbd` styled in shell.css.
// Uses plain <bdi> instead of forced direction: ltr under RTL (DESIGN.md §9, #1890).
import type { ReactNode } from 'react';

export interface KbdProps {
  children: ReactNode;
  className?: string;
}

export function Kbd({ children, className }: KbdProps) {
  const classes = ['kbd', className].filter(Boolean).join(' ');
  return (
    <span className={classes}>
      <bdi>{children}</bdi>
    </span>
  );
}

// usePhone.ts: true while the viewport is at or below the 720px phone breakpoint in DESIGN.md.
import { useEffect, useState } from 'react';

export const PHONE_QUERY = '(max-width: 720px)';

export function usePhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia?.(PHONE_QUERY)?.matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(PHONE_QUERY);
    if (!query) return;
    const onChange = () => setPhone(query.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return phone;
}

// _use-phone-width.ts: true at the same phone width the console shell uses.
import { useEffect, useState } from 'react';

const PHONE_QUERY = '(max-width: 720px)';

export function usePhoneWidth(): boolean {
  const [isPhone, setIsPhone] = useState<boolean>(() => window.matchMedia?.(PHONE_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(PHONE_QUERY);
    if (!query) return;
    const onChange = () => setIsPhone(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return isPhone;
}

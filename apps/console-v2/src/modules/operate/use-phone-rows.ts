import { useEffect, useState } from 'react';

const PHONE_QUERY = '(max-width: 720px)';

/** True at phone width. Lists then show one two-line summary per row instead of a sideways table. */
export function usePhoneRows(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia?.(PHONE_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(PHONE_QUERY);
    if (!query) return undefined;
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return phone;
}

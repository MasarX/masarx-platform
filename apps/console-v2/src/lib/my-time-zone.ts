import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/my-time-zone';
import { resolveIntlLocale, type Locale } from './i18n-catalog';

/** The name people use for a zone, such as "Saudi Arabia Time". */
export function timeZoneName(timeZone: string, locale: Locale): string {
  return (
    new Intl.DateTimeFormat(resolveIntlLocale(locale), { timeZone, timeZoneName: 'shortGeneric' })
      .formatToParts()
      .find((part) => part.type === 'timeZoneName')?.value ?? timeZone
  );
}

const KEY = ['my_timezone'] as const;

export function useMyTimeZone(enabled: boolean) {
  return useQuery({ queryKey: KEY, queryFn: source.readMyTimeZone, enabled });
}

export function useSaveMyTimeZone() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.saveMyTimeZone,
    onSuccess: (_result, zone) => client.setQueryData(KEY, zone),
  });
}

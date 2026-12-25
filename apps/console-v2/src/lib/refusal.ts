/** The catalog key for a server refusal such as `driver_kyc_own_papers`, or `fallback` for anything unknown. */
export function refusalKey(
  error: unknown,
  prefix: string,
  known: readonly string[],
  fallback: string,
): string {
  const message = error instanceof Error ? error.message : '';
  // Longest first, so a code that starts with another one still finds its own text.
  const code = [...known].sort((a, b) => b.length - a.length).find((item) => message.includes(item));
  if (code) return `${prefix}.${code}`;
  const denied = /capability[_ ]denied|requires capability|permission denied|_forbidden/i.test(message);
  return `${prefix}.${denied ? 'forbidden' : fallback}`;
}

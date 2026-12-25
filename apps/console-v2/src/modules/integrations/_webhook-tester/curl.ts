// curl.ts: the test request as a shell command. The envelope holds placeholders, never a real token.
import type { buildRequestEnvelope } from './envelopes';

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function buildCurlCommand(request: ReturnType<typeof buildRequestEnvelope>): string {
  const headers = Object.entries(request.headers)
    .filter(([, value]) => value)
    .map(([name, value]) => `-H ${quote(`${name}: ${value}`)}`);
  return [
    `curl -X ${request.method} ${quote(request.url)}`,
    ...headers,
    `--data ${quote(request.body)}`,
  ].join(' \\\n  ');
}

export function isLoopbackTestHost(host: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(host);
}

export function requireLoopbackTestUrl(
  value: string,
  label: string,
  protocols = ["http:", "https:", "postgres:", "postgresql:"],
): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${label}: local test URL required`); }
  if (!protocols.includes(url.protocol) || !isLoopbackTestHost(url.hostname) || url.search || url.hash) {
    throw new Error(`${label}: only an isolated loopback service is allowed`);
  }
  return url;
}

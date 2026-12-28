const path = require('path');
const { pathToFileURL } = require('url');

const modulePath = pathToFileURL(path.resolve(
  __dirname,
  '../../../supabase/functions/api-caller/proxy.mjs',
)).href;

describe('api-caller guarded proxy transport', () => {
  let proxy;

  beforeAll(async () => {
    proxy = await import(modulePath);
  });

  test('accepts only an exact HTTPS proxy origin', () => {
    expect(proxy.resolveGuardedProxyConfiguration({
      url: 'https://Proxy.Example:8443',
    })).toEqual({
      url: 'https://proxy.example:8443',
      basicAuth: undefined,
    });

    for (const url of [
      '',
      'not-a-url',
      'http://proxy.example',
      (['https',":","/","/",'user',":",'pass',"@",'proxy.example'].join("")),
      'https://proxy.example/tunnel',
      'https://proxy.example?mode=unsafe',
      'https://proxy.example#fragment',
    ]) {
      expect(() => proxy.resolveGuardedProxyConfiguration({ url }))
        .toThrow(/proxy URL|HTTPS origin/);
    }
  });

  test.each([
    ['loopback', '127.0.0.1'], ['decimal loopback', '2130706433'], ['hex loopback', '0x7f000001'], ['short loopback', '127.1'],
    ['private 10/8', '10.0.0.5'], ['private 172.16/12', '172.16.0.5'], ['private 192.168/16', '192.168.1.5'],
    ['link-local', '169.254.10.1'], ['metadata', '169.254.169.254'], ['CGNAT', '100.64.0.1'], ['unspecified', '0.0.0.0'],
    ['IPv6 loopback', '[::1]'], ['IPv6 unique-local', '[fd00::1]'], ['IPv6 metadata', '[fd00:ec2::254]'],
    ['IPv6 link-local', '[fe80::1]'], ['IPv4-mapped loopback', '[::ffff:127.0.0.1]'],
    ['localhost', 'localhost'], ['localhost with a trailing dot', 'localhost.'], ['localhost subdomain', 'proxy.localhost'],
    ['metadata hostname', 'metadata.google.internal'],
  ])('refuses a %s proxy before creating a client or sending', async (_label, host) => {
    const createHttpClient = jest.fn();
    const fetchImpl = jest.fn();
    const guardedFetch = proxy.createGuardedProxyFetch({ url: `https://${host}:8443`, createHttpClient, fetchImpl });
    await expect(guardedFetch('https://destination.example', { method: 'GET' })).rejects.toThrow('local or private address');
    expect(createHttpClient).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('accepts public proxy addresses and hostnames that only resemble local ones', () => {
    for (const url of ['https://8.8.8.8', 'https://[2606:4700:4700::1111]:8443', 'https://localhost.example', 'https://internal.example']) {
      expect(proxy.resolveGuardedProxyConfiguration({ url }).url).toBe(url);
    }
  });

  test('passes separately configured credentials through Deno proxy basicAuth', async () => {
    const client = { id: 'guarded-client' };
    const createHttpClient = jest.fn(() => client);
    const fetchImpl = jest.fn(async () => new Response('ok'));
    const guardedFetch = proxy.createGuardedProxyFetch({
      url: 'https://proxy.example',
      username: 'operator',
      password: 'high-entropy-secret',
      createHttpClient,
      fetchImpl,
    });

    await guardedFetch('https://destination.example/path', { method: 'GET' });
    await guardedFetch('https://destination.example/next', { method: 'GET' });

    expect(createHttpClient).toHaveBeenCalledTimes(1);
    expect(createHttpClient).toHaveBeenCalledWith({
      proxy: {
        url: 'https://proxy.example',
        basicAuth: { username: 'operator', password: 'high-entropy-secret' },
      },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://destination.example/path',
      expect.objectContaining({ client, method: 'GET' }),
    );
  });

  test('fails closed on partial or malformed credentials', () => {
    for (const credentials of [
      { username: 'operator', password: '' },
      { username: '', password: 'secret' },
      { username: 'bad:name', password: 'secret' },
      { username: 'bad\nname', password: 'secret' },
      { username: 'operator', password: 'bad\nsecret' },
    ]) {
      expect(() => proxy.resolveGuardedProxyConfiguration({
        url: 'https://proxy.example',
        ...credentials,
      })).toThrow(/configured together|credentials are invalid/);
    }
  });

  test('redacts proxy configuration from runtime failures', async () => {
    const secret = 'do-not-leak-this-secret';
    const guardedFetch = proxy.createGuardedProxyFetch({
      url: 'https://sensitive-proxy.example',
      username: 'sensitive-user',
      password: secret,
      createHttpClient: () => {
        throw new Error(`cannot connect sensitive-user:${secret}@sensitive-proxy.example`);
      },
      fetchImpl: jest.fn(),
    });

    let failure;
    try {
      await guardedFetch('https://destination.example', { method: 'GET' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe('Deno guarded proxy client initialization failed');
    expect(failure.message).not.toContain(secret);
    expect(failure.message).not.toContain('sensitive-user');
    expect(failure.message).not.toContain('sensitive-proxy.example');
  });

  test('redacts proxy configuration from request failures', async () => {
    const secret = 'request-secret-must-not-leak';
    const guardedFetch = proxy.createGuardedProxyFetch({
      url: 'https://sensitive-proxy.example',
      username: 'sensitive-user',
      password: secret,
      createHttpClient: () => ({ id: 'client' }),
      fetchImpl: async () => {
        throw new Error(`proxy sensitive-user:${secret}@sensitive-proxy.example rejected request`);
      },
    });

    let failure;
    try {
      await guardedFetch('https://destination.example', { method: 'GET' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe('Guarded egress proxy request failed');
    expect(failure.message).not.toContain(secret);
    expect(failure.message).not.toContain('sensitive-user');
    expect(failure.message).not.toContain('sensitive-proxy.example');
  });

  test('fails closed when the runtime proxy client is unavailable', async () => {
    const guardedFetch = proxy.createGuardedProxyFetch({
      url: 'https://proxy.example',
      createHttpClient: undefined,
      fetchImpl: jest.fn(),
    });
    await expect(guardedFetch('https://destination.example', { method: 'GET' }))
      .rejects.toThrow('proxy transport is unavailable');
  });
});

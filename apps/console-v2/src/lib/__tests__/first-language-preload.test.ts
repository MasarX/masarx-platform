import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HtmlTagDescriptor } from 'vite';

import { preloadFirstLanguage } from '../../../first-language-preload';

interface EmittedAsset {
  type: 'asset';
  name: string;
  source: string;
}

function runPlugin(enFileName: string, arFileName: string) {
  const plugin = preloadFirstLanguage();
  const emitted: EmittedAsset[] = [];
  const errors: string[] = [];

  const ctx = {
    emitFile(asset: EmittedAsset) {
      emitted.push(asset);
      return 'ref-1';
    },
    getFileName() {
      return 'assets/first-language-abc123.js';
    },
    error(message: string): never {
      errors.push(message);
      throw new Error(message);
    },
  };

  const rawGenerateBundle = plugin.generateBundle;
  const generateBundle = (typeof rawGenerateBundle === 'function'
    ? rawGenerateBundle
    : rawGenerateBundle?.handler) as unknown as (
    this: typeof ctx,
    options: unknown,
    bundle: Record<string, unknown>,
  ) => void;

  generateBundle.call(
    ctx,
    {},
    {
      en: {
        type: 'chunk',
        facadeModuleId: '/repo/apps/console-v2/src/lib/i18n/messages-en.ts',
        fileName: enFileName,
      },
      ar: {
        type: 'chunk',
        facadeModuleId: '/repo/apps/console-v2/src/lib/i18n/messages-ar.ts',
        fileName: arFileName,
      },
    },
  );

  const rawTransform = plugin.transformIndexHtml;
  const transformHandler = (typeof rawTransform === 'function'
    ? rawTransform
    : rawTransform?.handler) as unknown as () => HtmlTagDescriptor[] | undefined;

  return {
    emitted,
    errors,
    tags: transformHandler(),
  };
}

describe('console-v2 first-language-preload vite plugin', () => {
  afterEach(() => {
    localStorage.clear();
    document.head.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('emits a static script without interpolated chunk paths and passes hrefs via data attributes', () => {
    const { emitted, tags } = runPlugin('assets/messages-en-11111111.js', 'assets/messages-ar-22222222.js');

    expect(emitted).toHaveLength(1);
    const source = emitted[0]!.source;
    expect(source).not.toContain('messages-en-11111111.js');
    expect(source).not.toContain('messages-ar-22222222.js');

    expect(tags).toEqual([
      {
        tag: 'script',
        attrs: {
          async: true,
          src: '/assets/first-language-abc123.js',
          'data-en': '/assets/messages-en-11111111.js',
          'data-ar': '/assets/messages-ar-22222222.js',
        },
        injectTo: 'head-prepend',
      },
    ]);
  });

  it.each([
    ['en', '/assets/messages-en-11111111.js'],
    ['ar', '/assets/messages-ar-22222222.js'],
  ])('preloads the stored %s chunk and forwards the CSP nonce at runtime', (locale, expectedHref) => {
    localStorage.setItem('console-v2.locale', locale);
    const { emitted, tags } = runPlugin('assets/messages-en-11111111.js', 'assets/messages-ar-22222222.js');
    const attrs = tags?.[0]?.attrs ?? {};

    const scriptEl = document.createElement('script');
    scriptEl.nonce = 'nonce-test-value';
    if (typeof attrs['data-en'] === 'string') scriptEl.dataset.en = attrs['data-en'];
    if (typeof attrs['data-ar'] === 'string') scriptEl.dataset.ar = attrs['data-ar'];

    const descriptor = Object.getOwnPropertyDescriptor(document, 'currentScript');
    Object.defineProperty(document, 'currentScript', {
      configurable: true,
      get: () => scriptEl,
    });
    try {
      new Function(emitted[0]!.source)();
    } finally {
      if (descriptor) Object.defineProperty(document, 'currentScript', descriptor);
      else delete (document as { currentScript?: unknown }).currentScript;
    }

    const link = document.head.querySelector('link[rel="modulepreload"]') as HTMLLinkElement | null;
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe(expectedHref);
    expect(link?.nonce).toBe('nonce-test-value');
  });

  it.each([
    'assets/messages-en-</script>.js',
    'assets/messages-en-";alert(1)//.js',
    '../messages-en.js',
    '/assets/messages-en.js',
    'assets//messages-en.js',
    'assets/messages-en.css',
  ])('rejects invalid chunk filename %s fail-closed', (badFileName) => {
    expect(() => runPlugin(badFileName, 'assets/messages-ar-22222222.js')).toThrow(/language chunk/i);
  });
});

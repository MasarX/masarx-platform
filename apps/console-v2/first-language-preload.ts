import type { Plugin } from 'vite';

/**
 * The first render waits for the stored language's messages, which the browser would otherwise
 * find only after the entry has loaded and run. This adds a small script file that starts that
 * download with the entry. A file, not inline code, so a strict Content-Security-Policy allows it.
 */
export function preloadFirstLanguage(): Plugin {
  let script: string | undefined;
  return {
    name: 'console-v2-first-language-preload',
    apply: 'build',
    generateBundle(_options, bundle) {
      const messages: Record<string, string> = {};
      for (const chunk of Object.values(bundle)) {
        const locale = chunk.type === 'chunk' && chunk.facadeModuleId?.match(/\/i18n\/messages-(en|ar)\.ts$/)?.[1];
        if (locale) messages[locale] = `/${chunk.fileName}`;
      }
      if (!messages.en || !messages.ar) this.error('The language chunks are missing from the build.');
      // The same choice as readConsoleLocale in src/lib/i18n-catalog.ts.
      const source = `(()=>{let l;try{l=localStorage.getItem("console-v2.locale")}catch{}const e=document.createElement("link");e.rel="modulepreload";e.nonce=document.currentScript.nonce;e.href=l==="ar"?${JSON.stringify(messages.ar)}:${JSON.stringify(messages.en)};document.head.append(e)})();\n`;
      script = this.getFileName(this.emitFile({ type: 'asset', name: 'first-language.js', source }));
    },
    transformIndexHtml: {
      order: 'post',
      handler: () => (script ? [{ tag: 'script', attrs: { async: true, src: `/${script}` }, injectTo: 'head-prepend' }] : undefined),
    },
  };
}

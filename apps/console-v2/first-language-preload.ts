import type { Plugin } from 'vite';

const SAFE_CHUNK_FILE_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.js$/;

// Static browser asset: language chunk paths arrive via data-* attributes on the script element
// so build output never interpolates filenames into generated JavaScript source.
const PRELOAD_SCRIPT =
  '(()=>{let l;try{l=localStorage.getItem("console-v2.locale")}catch{}const s=document.currentScript;const h=s&&(l==="ar"?s.dataset.ar:s.dataset.en);if(!h)return;const e=document.createElement("link");e.rel="modulepreload";if(s.nonce)e.nonce=s.nonce;e.href=h;document.head.append(e)})();\n';

function validateLanguageChunkHref(fileName: string): string | null {
  if (!SAFE_CHUNK_FILE_RE.test(fileName)) return null;
  if (fileName.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  return `/${fileName}`;
}

/**
 * The first render waits for the stored language's messages, which the browser would otherwise
 * find only after the entry has loaded and run. This adds a small script file that starts that
 * download with the entry. A file, not inline code, so a strict Content-Security-Policy allows it.
 */
export function preloadFirstLanguage(): Plugin {
  let script: string | undefined;
  let messageHrefs: { en: string; ar: string } | undefined;
  return {
    name: 'console-v2-first-language-preload',
    apply: 'build',
    generateBundle(_options, bundle) {
      const messages: Record<string, string> = {};
      for (const chunk of Object.values(bundle)) {
        const locale = chunk.type === 'chunk' && chunk.facadeModuleId?.match(/\/i18n\/messages-(en|ar)\.ts$/)?.[1];
        if (!locale) continue;
        const href = validateLanguageChunkHref(chunk.fileName);
        if (!href) this.error(`Invalid language chunk path for ${locale}.`);
        messages[locale] = href;
      }
      if (!messages.en || !messages.ar) this.error('The language chunks are missing from the build.');
      messageHrefs = { en: messages.en, ar: messages.ar };
      script = this.getFileName(this.emitFile({ type: 'asset', name: 'first-language.js', source: PRELOAD_SCRIPT }));
    },
    transformIndexHtml: {
      order: 'post',
      handler: () =>
        script && messageHrefs
          ? [
              {
                tag: 'script',
                attrs: {
                  async: true,
                  src: `/${script}`,
                  'data-en': messageHrefs.en,
                  'data-ar': messageHrefs.ar,
                },
                injectTo: 'head-prepend',
              },
            ]
          : undefined,
    },
  };
}

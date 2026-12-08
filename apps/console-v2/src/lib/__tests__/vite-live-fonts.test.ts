import { describe, expect, it } from 'vitest';

import { applyConsoleV2LiveFontsHtml, buildConsoleV2LiveFontsMarkup } from '../../../live-fonts';

const SAMPLE_ASSETS = {
  webFonts: {
    preconnectApiOrigin: 'https://fonts.googleapis.com',
    preconnectStaticOrigin: 'https://fonts.gstatic.com',
    consoleV2StylesheetUrl:
      'https://fonts.googleapis.com/css2?family=Geist:wght@400;700&family=Geist+Mono:wght@400;600&display=swap',
  },
};

describe('console-v2 live fonts html builder', () => {
  it('emits escaped preconnect and stylesheet links for the default config', () => {
    const markup = buildConsoleV2LiveFontsMarkup(SAMPLE_ASSETS);
    expect(markup).toContain('<link rel="preconnect" href="https://fonts.googleapis.com" />');
    expect(markup).toContain('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />');
    expect(markup).toContain(
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;700&amp;family=Geist+Mono:wght@400;600&amp;display=swap" />',
    );
  });

  it('rejects invalid stylesheet overrides and invalid JSON origins fail-closed', () => {
    for (const invalidOverride of [
      'http://fonts.example/css2?family=Geist',
      'https://fonts.example\\evil/css2',
      ['https://user', 'synthetic@fonts.example/css2'].join(':'),
      'https://fonts.example/css2#frag',
      'javascript:alert(1)',
    ]) {
      expect(() => buildConsoleV2LiveFontsMarkup(SAMPLE_ASSETS, invalidOverride)).toThrow(
        /VITE_CONSOLE_V2_FONT_STYLESHEET_URL/,
      );
    }

    for (const badOrigin of [
      'http://fonts.googleapis.com',
      'https://fonts.googleapis.com/path',
      'https://fonts.googleapis.com?q=1',
      'https://fonts.googleapis.com#frag',
      'https://fonts.googleapis.com\\evil',
    ]) {
      expect(() =>
        buildConsoleV2LiveFontsMarkup({
          webFonts: { ...SAMPLE_ASSETS.webFonts, preconnectApiOrigin: badOrigin },
        }),
      ).toThrow(/preconnectApiOrigin/);
    }
  });

  it('prevents HTML attribute breakout and $-pattern corruption when injecting into index.html', () => {
    const markup = buildConsoleV2LiveFontsMarkup(
      SAMPLE_ASSETS,
      'https://cdn.example/fonts.css?q="><script>&x=$&$$$`$\'',
    );
    expect(markup).not.toContain('"><script>');
    expect(markup).toContain('<link rel="preconnect" href="https://cdn.example" />');

    const template = '<head>\n    <!-- live-fonts -->\n  </head>';
    const liveHtml = applyConsoleV2LiveFontsHtml(template, { seedEnabled: false, liveFontsMarkup: markup });
    expect(liveHtml).toContain(markup);
    expect(liveHtml).not.toContain('<!-- live-fonts -->');

    const seedHtml = applyConsoleV2LiveFontsHtml(template, { seedEnabled: true, liveFontsMarkup: markup });
    expect(seedHtml).toBe('<head>\n    \n  </head>');
  });
});

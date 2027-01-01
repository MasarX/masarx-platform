import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { TanStackRouterVite } from '@tanstack/router-vite-plugin';
import { visualizer } from 'rollup-plugin-visualizer';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { resolveDevServerAllowedHosts } from './dev-server-allowed-hosts';
import { preloadFirstLanguage } from './first-language-preload';
import { applyConsoleV2LiveFontsHtml, buildConsoleV2LiveFontsMarkup } from './live-fonts';

// CommonJS and shared with the deploy scripts, so it is loaded at run time instead of bundled into this config.
const { isHostedRelease, validatePublicBuildConfig } = createRequire(path.join(__dirname, 'package.json'))(
  '../../scripts/ops/vercel/validate-build.js',
);

const { rumRoutes, buildCommit } = createRequire(path.join(__dirname, 'package.json'))('../shared/rum-build.cjs');

// The dialog base under Drawer, Modal and Palette. Every screen loads it, so it is one file.
const DIALOG_PACKAGES =
  /\/node_modules\/(?:@radix-ui\/(?:primitive|react-(?:compose-refs|context|dialog|dismissable-layer|focus-guards|focus-scope|id|portal|presence|primitive|slot|use-[a-z-]+))|aria-hidden|get-nonce|react-remove-scroll(?:-bar)?|react-style-singleton|tslib|use-callback-ref|use-sidecar)\//;

// Small components that the shell always loads, in one file instead of one each.
const SHELL_COMPONENTS =
  /\/src\/(?:components\/(?:Button|CapabilityLock|Chip|DeferredPalette|DeferredView|Drawer|Icon|KvGrid|Modal|ReferencePicker|StateView|operatorMessages|toastStore)|hooks\/useOverlay)\.tsx?$/;

function consoleRuntimeChunk(id: string): string | undefined {
  if (id.includes('/node_modules/@tanstack/')) return 'tanstack';
  if (id.includes('commonjsHelpers') || /\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
  if (DIALOG_PACKAGES.test(id)) return 'vendor-dialog';
  if (SHELL_COMPONENTS.test(id)) return 'console-components';
  if (id.includes('/node_modules/iceberg-js/')) return 'supabase-storage-js';
  if (id.includes('/packages/config/src/tenant-branding.ts')) return 'console-tenant-branding';

  const supabasePackage = id.match(/\/node_modules\/@supabase\/([^/]+)\//)?.[1];
  if (supabasePackage) {
    // Keep the Auth entry and its eager class alias with the class they load.
    if (supabasePackage === 'auth-js' && /\/src\/(?:index|AuthClient|GoTrueClient)\.ts$/.test(id)) {
      return 'supabase-auth-client';
    }
    if (supabasePackage === 'functions-js') return 'supabase-supabase-js';
    return `supabase-${supabasePackage}`;
  }

  const sharedRuntime = id.match(/\/src\/lib\/(data-source|api|queries|i18n)\.tsx?$/)?.[1];
  return sharedRuntime ? `console-${sharedRuntime}` : undefined;
}

// Phase F (lazy seed). The seed catalog under src/lib/seed-raw/ is only
// consumed in seed/demo mode; production builds (`VITE_USE_SEED=false`) must
// tree-shake it entirely. Vite's standard `import.meta.env.VITE_USE_SEED`
// replacement is a string ('true' | 'false'); we additionally inject a true
// boolean compile-time constant `__SEED_ENABLED__` so Rollup can see a
// literal `if (false) { ... }` branch around the seed dynamic import in
// `src/lib/seed-loader.ts` and dead-code-eliminate it cleanly.
export default defineConfig(({ command, mode }) => {
  const npmPackageJson = process.env.npm_package_json;
  const logicalPackageRoot =
    npmPackageJson && path.basename(path.dirname(npmPackageJson)) === 'console-v2'
      ? path.dirname(npmPackageJson)
      : undefined;
  const cacheRoot = logicalPackageRoot ?? __dirname;
  // A developer's env files must not fill gaps in a staging or production build. It reads exported variables only.
  const envDir = command === 'build' && isHostedRelease(process.env) ? false : __dirname;
  const env = loadEnv(mode, envDir, '');
  const analyze = env.ANALYZE === '1' || process.env.ANALYZE === '1';
  const seedMode = process.env.VITE_USE_SEED ?? env.VITE_USE_SEED;
  const seedEnabled = seedMode !== 'false';
  if (command === 'build') {
    const buildEnv = { ...env, ...process.env };
    if (seedEnabled && isHostedRelease(buildEnv)) {
      throw new Error('Console V2 must build with VITE_USE_SEED=false for staging and production.');
    }
    // A live build without these settings would run on in-memory data instead of the backend.
    // Seed builds also copy the key into the bundle, so a privileged key is refused there too.
    validatePublicBuildConfig(buildEnv, {
      urlName: 'VITE_SUPABASE_URL',
      keyName: 'VITE_SUPABASE_ANON_KEY',
      required: !seedEnabled,
      optionalUrls: ['VITE_AUTH_REDIRECT_URL', 'VITE_CONSOLE_AUTH_REDIRECT_URL'],
    });
  }
  const cspNonce = process.env.CONSOLE_V2_CSP_NONCE_PLACEHOLDER;
  // Console V2 uses the shared UI for label design, for the signed-in role's name (#2261: the user_type lookup value
  // catalog and its fallback) and for seeded role template names (#2298: the role_template catalog). All other screens
  // use its own catalogs.
  const sharedUiMessages = Object.fromEntries(['en', 'ar'].map((locale) => {
    const catalogPath = path.resolve(__dirname, '../../packages/config/messages', `${locale}.json`);
    const { ui } = JSON.parse(readFileSync(catalogPath, 'utf8'));
    if (!ui?.labelDesigner) throw new Error(`Missing labelDesigner messages in ${locale}`);
    const userTypeValues = ui?.resourceDetail?.values?.user_type;
    if (!userTypeValues || !ui?.signedInRole) throw new Error(`Missing signed-in role messages in ${locale}`);
    const roleTemplateValues = ui?.resourceDetail?.values?.role_template;
    if (!roleTemplateValues) throw new Error(`Missing role template messages in ${locale}`);
    return [
      locale,
      {
        ui: {
          labelDesigner: ui.labelDesigner,
          resourceDetail: { values: { user_type: userTypeValues, role_template: roleTemplateValues } },
          signedInRole: ui.signedInRole,
        },
      },
    ];
  }));

  const publicAssets = JSON.parse(
    readFileSync(path.resolve(__dirname, '../../packages/config/public-assets.json'), 'utf8'),
  );
  const liveFontStylesheetOverride = (
    process.env.VITE_CONSOLE_V2_FONT_STYLESHEET_URL ??
    env.VITE_CONSOLE_V2_FONT_STYLESHEET_URL ??
    ''
  ).trim();
  // The same faces ship with the app; the override swaps in an external stylesheet.
  const liveFontsMarkup = liveFontStylesheetOverride
    ? buildConsoleV2LiveFontsMarkup(publicAssets, liveFontStylesheetOverride)
    : '<link rel="stylesheet" href="/src/styles/live-fonts.css" />';

  return {
    root: __dirname,
    envDir,
    cacheDir: path.join(cacheRoot, '.cache', 'vite'),
    html: { cspNonce },
    plugins: [
      {
        name: 'console-v2-live-fonts',
        transformIndexHtml: {
          order: 'pre',
          handler: (html) =>
            applyConsoleV2LiveFontsHtml(html, {
              seedEnabled,
              liveFontsMarkup,
            }),
        },
      },
      preloadFirstLanguage(),
      TanStackRouterVite({
        routesDirectory: './src/routes',
        generatedRouteTree: './src/routeTree.gen.ts',
        autoCodeSplitting: true,
      }),
      react(),
      ...(analyze
        ? [
            visualizer({
              filename: 'dist/bundle-stats.html',
              gzipSize: true,
              brotliSize: true,
              template: 'treemap',
              open: false,
            }),
          ]
        : []),
    ],
    // Compile-time literal injected into the build. Rollup folds
    // `if (__SEED_ENABLED__)` into `if (true)` / `if (false)` and removes the
    // unreachable branch (including the `await import('./seed-raw/seed.js')`).
    // Stringified per Vite's define contract.
    define: {
      __SEED_ENABLED__: JSON.stringify(seedEnabled),
      'import.meta.env.VITE_RUM_ROUTES': JSON.stringify(rumRoutes(path.join(__dirname, 'src/routes'), '**/*.tsx')),
      'import.meta.env.VITE_COMMIT_SHA': JSON.stringify(
        process.env.VITE_COMMIT_SHA || env.VITE_COMMIT_SHA || buildCommit(process.env),
      ),
      __UI_MESSAGE_CATALOGS__: JSON.stringify(JSON.stringify(sharedUiMessages)),
    },
    resolve: {
      alias: [
        // Compile the SDK's published Auth sources with the app's ES2022 target.
        ...(command === 'build'
          ? [{ find: /^@supabase\/auth-js$/, replacement: '@supabase/auth-js/src/index.ts' }]
          : []),
        { find: '@', replacement: path.resolve(__dirname, './src') },
        {
          find: /^@masarx\/config$/,
          replacement: path.resolve(__dirname, '../../packages/config/src/index.ts'),
        },
        {
          find: /^@masarx\/config\/(.+)$/,
          replacement: path.resolve(__dirname, '../../packages/config/src/$1'),
        },
        { find: /^@masarx\/ui$/, replacement: path.resolve(__dirname, '../../packages/ui/src/index.ts') },
        { find: /^@masarx\/ui\/label-designer\/canvas-types$/, replacement: path.resolve(__dirname, '../../packages/ui/src/label-designer/canvas/canvas-types.ts') },
        { find: /^@masarx\/ui\/(.+)$/, replacement: path.resolve(__dirname, '../../packages/ui/src/$1') },
      ],
    },
    server: {
      port: 5175,
      strictPort: true,
      allowedHosts: resolveDevServerAllowedHosts(),
    },
    build: {
      target: 'es2022',
      sourcemap: !cspNonce,
      // Inlined font files would all load with the stylesheet; as files, only the used ones load.
      assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
      rollupOptions: {
        // @sentry/react is an opt-in runtime dep: it's only dynamically imported when
        // VITE_SENTRY_DSN is set, and is intentionally NOT in package.json. Externalise so
        // Rollup does not fail trying to resolve the dynamic import; if a deployment opts
        // into Sentry it must install the package and provide the DSN.
        external: ['@sentry/react'],
        output: {
          onlyExplicitManualChunks: true,
          manualChunks: consoleRuntimeChunk,
        },
      },
    },
  };
});

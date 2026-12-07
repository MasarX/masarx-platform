// @vitest-environment node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(TEST_DIR, '../..');
const APP_ENTRY = resolve(TEST_DIR, '../App.tsx');

async function runProductionBuild(onDevtoolsResolved: () => void) {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    return await build({
      configFile: false,
      root: APP_ROOT,
      mode: 'production',
      logLevel: 'silent',
      publicDir: false,
      esbuild: {
        jsx: 'automatic',
        jsxDev: false,
      },
      plugins: [
        {
          name: 'detect-react-query-devtools-resolution',
          resolveId(source) {
            if (source.includes('react-query-devtools')) {
              onDevtoolsResolved();
              return { id: source, external: true };
            }
            return null;
          },
        },
      ],
      build: {
        write: false,
        minify: false,
        sourcemap: false,
        rollupOptions: {
          input: APP_ENTRY,
          preserveEntrySignatures: 'exports-only',
          external: (id, importer) =>
            Boolean(importer) &&
            !id.startsWith('\0') &&
            !id.includes('react-query-devtools') &&
            !id.includes('QueryDevtools'),
        },
      },
    });
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
  }
}

describe('App production bundle exclusion (#659)', () => {
  it('excludes toggleQueryDevtools and react-query-devtools from production builds', async () => {
    let resolvedDevtools = false;
    const result = await runProductionBuild(() => {
      resolvedDevtools = true;
    });

    const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : [];
    const chunks = outputs.flatMap((entry) => entry.output).filter((item) => item.type === 'chunk');
    const entryChunk = chunks.find((chunk) => chunk.isEntry);

    expect(resolvedDevtools).toBe(false);
    expect(chunks).toHaveLength(1);
    expect(entryChunk).toBeDefined();
    expect(entryChunk?.exports).toContain('App');
    expect(entryChunk?.code).toContain('react/jsx-runtime');
    expect(entryChunk?.code).not.toContain('react/jsx-dev-runtime');
    expect(entryChunk?.code).toContain('QueryClientProvider');
    expect(entryChunk?.code).toContain('RouterProvider');

    for (const chunk of chunks) {
      expect(chunk.dynamicImports).toEqual([]);
      expect(chunk.imports).not.toContain('@tanstack/react-query-devtools');
      expect(Object.keys(chunk.modules).some((mod) => mod.includes('react-query-devtools'))).toBe(false);
      expect(chunk.code).not.toContain('toggleQueryDevtools');
      expect(chunk.code).not.toContain('react-query-devtools');
      expect(chunk.code).not.toContain('ReactQueryDevtools');
      expect(chunk.code).not.toContain('QueryDevtools');
    }
  });
});

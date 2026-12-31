const path = require("path");
const { pathsToModuleNameMapper } = require("ts-jest");
const tsconfig = require("../../tsconfig.base.json");
const { WORKTREE_JEST_ROOTS, WORKTREE_TEMP_IGNORE_PATTERNS, JEST_CACHE_DIRECTORY, JEST_SCRIPT_WORKERS } = require("./jest.shared");

const tsPaths =
  (tsconfig &&
    tsconfig.compilerOptions &&
    tsconfig.compilerOptions.paths &&
    typeof tsconfig.compilerOptions.paths === "object" &&
    tsconfig.compilerOptions.paths) ||
  {};

const ESM_ONLY_PACKAGES = "(?:@xyflow|d3-[^/]+)";

module.exports = {
  rootDir: path.join(__dirname, "..", ".."),
  ...(JEST_CACHE_DIRECTORY ? { cacheDirectory: JEST_CACHE_DIRECTORY } : {}),
  ...JEST_SCRIPT_WORKERS,
  roots: WORKTREE_JEST_ROOTS,
  testSequencer: "<rootDir>/scripts/ci-hosted/ui-jest-sequencer.cjs",
  testEnvironment: "jsdom",
  ...(process.env.UI_JEST_PROGRESS === "1"
    ? { runner: "<rootDir>/config/tooling/jest.ui-progress-runner.cjs" }
    : {}),
  testTimeout: 15000,
  testMatch: ["**/tests/ui/**/*.test.ts?(x)"],
  testPathIgnorePatterns: WORKTREE_TEMP_IGNORE_PATTERNS,
  modulePathIgnorePatterns: WORKTREE_TEMP_IGNORE_PATTERNS,
  watchPathIgnorePatterns: WORKTREE_TEMP_IGNORE_PATTERNS,
  transform: {
    "^.+\\.(ts|tsx)$": [
      "ts-jest",
      {
        tsconfig: "<rootDir>/tsconfig.jest.json",
        astTransformers: { before: ["<rootDir>/config/tooling/jest.worker-url-transformer.js"] }
      }
    ],
    // React Flow 13 and the d3 packages it uses ship ES modules only; Jest runs CommonJS.
    [`/node_modules/${ESM_ONLY_PACKAGES}/.+\\.m?js$`]: [
      "babel-jest",
      {
        configFile: false,
        babelrc: false,
        presets: [["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }]]
      }
    ]
  },
  transformIgnorePatterns: [`/node_modules/(?!${ESM_ONLY_PACKAGES}/)`],
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json"],
  moduleNameMapper: {
    // DOM-rendered workspace components must share the renderer's React instance.
    "^react$": "<rootDir>/node_modules/react",
    "^react/(.*)$": "<rootDir>/node_modules/react/$1",
    "^react-dom$": "<rootDir>/node_modules/react-dom",
    "^react-dom/(.*)$": "<rootDir>/node_modules/react-dom/$1",
    "\\.(css|less|scss|sass)$": "<rootDir>/tests/ui/__mocks__/style.ts",
    "^next/cache$": "<rootDir>/tests/ui/__mocks__/next-cache.ts",
    "^next-intl$": "<rootDir>/tests/ui/__mocks__/next-intl.tsx",
    // UI Jest runs before the Edge function bundle creates label-renderer's local _shared path.
    "^\\./_shared/label-barcodes\\.ts$": "<rootDir>/supabase/functions/_shared/label-barcodes.ts",
    // Tests render the sign-in form at once; in the apps its code loads only when the form shows.
    "^\\./auth-sign-in-lazy$": "<rootDir>/packages/ui/src/auth-sign-in.tsx",
    "^server-only$": "<rootDir>/tests/ui/__mocks__/server-only.ts",
    ...(Object.keys(tsPaths).length
      ? pathsToModuleNameMapper(tsPaths, { prefix: "<rootDir>/" })
      : {})
  },
  setupFilesAfterEnv: [
    "<rootDir>/config/tooling/jest.runtime-env-isolation.js",
    "<rootDir>/tests/ui/setup.ts"
  ]
};

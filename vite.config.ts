import oxlintConfig, { fmtConfig } from '@yieldkit/oxlint-config';
import { defineConfig } from 'vite-plus';

/**
 * Package scopes whose subpath imports are checked like local files by the `slop/*` import rules.
 */
const WORKSPACE_IMPORT_OPTIONS = { workspaceScopes: ['@agent-box/'] };

/**
 * Error classes defined in this repository that callers may test with `instanceof`.
 */
const OWN_ERROR_CLASSES = [
  'AuthError',
  'CliError',
  'GitError',
  'HostAuthorityExpiredError',
  'HostGrantRejectedError',
  'ImageError',
  'UsageError',
];

/**
 * Embedded script bundles written by `scripts/build-embedded.mjs`; `check:scripts` compares them
 * byte for byte, so neither the formatter nor the linter may touch them.
 */
const GENERATED_SOURCES = ['**/generated/*.gen.ts'];

export default defineConfig({
  fmt: {
    ...fmtConfig,
    ignorePatterns: [...fmtConfig.ignorePatterns, ...GENERATED_SOURCES, 'pnpm-lock.yaml'],
    sortImports: {
      ...fmtConfig.sortImports,
      internalPattern: ['@agent-box/*', ...fmtConfig.sortImports.internalPattern],
    },
  },

  lint: {
    ...oxlintConfig,
    ignorePatterns: [...oxlintConfig.ignorePatterns, ...GENERATED_SOURCES],
    rules: {
      ...oxlintConfig.rules,
      // Terminal escape sequences are matched with control characters on purpose.
      'eslint/no-control-regex': 'off',
      // The CLI is compiled into one native binary, so the repository's own error classes have a
      // single identity and `instanceof` is the check scriptc compiles reliably.
      'slop/no-instanceof': ['error', { allow: OWN_ERROR_CLASSES }],
      'slop/kebab-case-imports': ['error', WORKSPACE_IMPORT_OPTIONS],
      'slop/no-tests-directory': ['error', WORKSPACE_IMPORT_OPTIONS],
    },
    overrides: [
      ...oxlintConfig.overrides,
      {
        // The CLI writes its output to the terminal.
        files: ['apps/cli/**/*.ts'],
        rules: {
          'no-console': 'off',
        },
      },
      {
        // The packages' JSON helpers are the only `JSON.parse` call sites and the boundary where
        // untyped input enters: they return `unknown` and `Record<string, unknown>` on purpose, so
        // every caller narrows the result into a concrete type before using it.
        files: [
          'packages/agent-api/src/json.ts',
          'packages/guest/src/json.ts',
          'packages/smolvm/src/json.ts',
        ],
        rules: {
          'slop/no-raw-json-parse': 'off',
          'quality/no-unknown-returns': 'off',
          'quality/no-unsafe-dictionary-type': 'off',
        },
      },
    ],
  },

  check: {
    fmt: true,
    lint: true,
  },

  staged: {
    '*': 'vp check --fix',
  },

  test: {
    setupFiles: ['./packages/host-platform/src/linux-mount.fixture.ts'],
    testTimeout: 30_000,
    environment: 'node',
    include: ['apps/**/*.test.ts', 'packages/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});

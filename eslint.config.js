import tseslint from 'typescript-eslint';

// Files that read the wall clock today. The list only shrinks: new code takes the instant from its caller or from
// `instanceClock()` (packages/instance/src/clock.ts), which is what test mode fixes.
const wallClockBaseline = [
  'apps/cli/src/release-verification.ts',
  'apps/web/app/admin/page.tsx',
  'apps/web/app/bootstrap/page.tsx',
  'apps/web/app/exercise-panel.tsx',
  'apps/web/app/project-dashboard.tsx',
  'apps/web/app/provisional-state.ts',
  'apps/web/app/register/page.tsx',
  'apps/web/app/telemetry-settings.tsx',
  'apps/worker/src/provider-verifications.ts',
  'apps/worker/src/web-push.ts',
  'packages/db/src/assessment-runs.ts',
  'packages/db/src/learning-sessions.ts',
  'packages/db/src/migrate.ts',
  'packages/llm/src/clarification-agent.ts',
  'packages/llm/src/provider-runtime.ts',
  'packages/llm/src/tutor-agent.ts',
  'packages/secrets/src/vault.ts',
];

export default [
  {
    ignores: ['**/node_modules/**', '**/.next/**', '**/.next-test-*/**', '**/dist/**', 'coverage/**', 'playwright-report/**', 'test-results/**'],
  },
  ...tseslint.configs.recommended,
  {
    files: ['apps/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', 'packages/testing/**', 'packages/instance/src/clock.ts', 'packages/engine/src/clock.ts', ...wallClockBaseline],
    rules: {
      'no-restricted-syntax': ['error',
        { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: 'Wall clock: take the instant from the caller or from instanceClock().' },
        { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: 'Wall clock: take the instant from the caller or from instanceClock().' },
      ],
    },
  },
  {
    files: ['**/*.test.{ts,tsx}', '**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': ['error',
        { selector: "CallExpression[callee.name=/^before(All|Each)$/] CallExpression[callee.object.name='expect'][callee.property.name='poll']", message: 'expect.poll inside a hook makes vitest skip the tests: prepare the state in a first test.' },
      ],
    },
  },
];

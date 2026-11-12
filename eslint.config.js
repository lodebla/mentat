import tseslint from 'typescript-eslint';

export default [
  {
    ignores: ['**/node_modules/**', '**/.next/**', '**/.next-test-*/**', '**/dist/**', 'coverage/**', 'playwright-report/**', 'test-results/**'],
  },
  ...tseslint.configs.recommended,
];

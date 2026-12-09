import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/.next/**', '**/.next-dev/**', 'design/**', 'apps/web/public/**', '**/dist/**', '**/.local-storage*/**', 'apps/web/next-env.d.ts', '**/test-results/**', '**/playwright-report/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', Buffer: 'readonly', fetch: 'readonly', URL: 'readonly', AbortSignal: 'readonly', performance: 'readonly', setTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', clearTimeout: 'readonly', TextEncoder: 'readonly', window: 'readonly', document: 'readonly', localStorage: 'readonly', crypto: 'readonly', File: 'readonly', FormData: 'readonly', Response: 'readonly', Headers: 'readonly', require: 'readonly', URLSearchParams: 'readonly' },
    },
    rules: {
      // Database rows and event payloads are validated at the boundary (zod) and typed loosely inside.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', destructuredArrayIgnorePattern: '^_' }],
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-control-regex': 'off',
      eqeqeq: ['error', 'always'],
      'no-console': 'off',
    },
  },
);

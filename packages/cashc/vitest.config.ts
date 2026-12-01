import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: ['**/types/**'],
    globals: true,
    silent: 'passed-only',
    coverage: {
      provider: 'v8',
      // The BitAuth Script formatter of @cashscript/utils is tested in this package (test/bitauth-script),
      // so the utils source code that those tests run is part of this package's coverage report
      include: ['src/**/*.ts', '**/packages/utils/src/**/*.ts'],
      allowExternal: true,
      exclude: ['src/grammar/**/*.ts'],
    },
    setupFiles: ['./vitest.setup.ts'],
  },
});

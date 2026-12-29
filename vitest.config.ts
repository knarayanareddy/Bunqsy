import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/**/src/**/*.test.ts'],
    // signing.test.ts is a standalone node:assert runner invoked by test:signing.
    exclude: ['**/node_modules/**', 'packages/daemon/src/bunq/signing.test.ts'],
  },
});

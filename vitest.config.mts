import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Database-backed property tests run 100 iterations each (design: raise the
    // timeout rather than lower the run count), and all files run in parallel.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // Leave CPU for PostgreSQL, which runs on the same machine in development.
    maxWorkers: '50%',
  },
});

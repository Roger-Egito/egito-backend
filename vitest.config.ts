import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/*.test.ts'],
    // Each file runs a Postgres of its own, and one on every thread is slow enough to time out.
    maxWorkers: '40%',
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  test: {
    environment: 'node',
    isolate: false,
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/scale/**', 'tests/acceptance/**', '**/node_modules/**'],
    // Keep the human-readable reporter and also record per-file durations, so
    // the slowest test files can be ranked instead of guessed (RIN-414 T4).
    reporters: ['default', 'json'],
    outputFile: { json: 'test-results/vitest.json' },
  },
});

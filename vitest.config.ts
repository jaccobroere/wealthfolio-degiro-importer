import { defineConfig } from 'vitest/config';

// Ordinary test config. Acceptance, integration, and e2e suites are excluded
// here; they run under their own configs and never in CI.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['tests/acceptance/**', 'tests/integration/**', 'tests/e2e/**', 'node_modules/**'],
    // Preview-row property tests use the real pipeline; under full-suite
    // parallel load they can exceed the 5s default (observed ~5.3s).
    testTimeout: 15000,
  },
});

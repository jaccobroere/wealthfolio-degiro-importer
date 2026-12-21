import { defineConfig } from 'vitest/config';

// Ordinary test config. Acceptance, integration, and e2e suites are excluded
// here; they run under their own configs and never in CI.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['tests/acceptance/**', 'tests/integration/**', 'tests/e2e/**', 'node_modules/**'],
    // The fixture-wide preview parity test runs the real pipeline once per row
    // and can exceed Vitest's 5s default on slow or loaded machines.
    testTimeout: 20000,
  },
});

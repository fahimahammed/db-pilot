import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // GitHub's 2-vCPU servers hash passwords and install databases several times slower than a laptop.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});

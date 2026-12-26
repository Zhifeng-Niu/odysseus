import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The scripted suites run the real waypoint runner in temp repos; under
    // full-suite parallel load a 5s default is not enough on slower machines.
    testTimeout: 30_000,
    // Each worker is a full node + TypeScript process; on a ten-core machine
    // the default pool pushed the box into swap while a live run was measuring.
    poolOptions: {
      threads: { minThreads: 1, maxThreads: 4 },
      forks: { minForks: 1, maxForks: 4 },
    },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
      },
    },
  },
});

import { defineConfig } from 'vitest/config';

// End-to-end suites run against the real stack (docker compose up). They stop and start containers,
// so they run one file at a time.
export default defineConfig({
  test: {
    include: ['e2e/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 240_000,
    sequence: { concurrent: false },
    reporters: ['verbose'],
  },
});

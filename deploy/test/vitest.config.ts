import { defineConfig } from 'vitest/config';

// Not a project of the main config, because this test needs Docker and minutes.
export default defineConfig({
  test: {
    dir: import.meta.dirname,
    include: ['**/*.docker.ts'],
    // Each test goes on where the last one stopped.
    bail: 1,
    testTimeout: 120_000,
    hookTimeout: 900_000,
  },
});

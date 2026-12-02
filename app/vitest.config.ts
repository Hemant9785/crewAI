import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['src/**/*.rules.test.ts', 'src/**/*.live.test.ts'],
    testTimeout: 30000,
    // Longer screen waits on slow machines (see the file).
    setupFiles: ['src/testing/waitForSetup.ts'],
    // GitHub's Windows runner is sometimes too slow for screen tests that press a key right after a screen appears
    // (Ink listens for keys only after drawing). A real failure fails every attempt; a slow moment does not.
    retry: process.env.GITHUB_ACTIONS ? 2 : 0,
    // Ink draws only the last frame when it detects a CI environment. The screen tests need every frame, as in a
    // person's terminal, so switch that detection off (it reads CI at import time, so it must be set here).
    env: { CI: '0' },
  },
});

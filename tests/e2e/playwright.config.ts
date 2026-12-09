import { defineConfig } from '@playwright/test';

/**
 * Browser tests run against the RUNNING local stack (start it first with `pnpm demo` or `pnpm dev`).
 * global-setup resets the local demo database so every run starts from the same seeded state.
 */
export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.WEB_URL ?? 'http://localhost:3000',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 20_000,
  },
});

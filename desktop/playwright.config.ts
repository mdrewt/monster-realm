import { defineConfig } from '@playwright/test';

// One spec, written against `ShellDriver` (e2e/driver.ts), against one loopback SpacetimeDB the
// global setup starts. One worker: the spec's cases share that world.
export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  globalSetup: './e2e/global-setup.ts',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'dot' : 'list',
});

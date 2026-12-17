import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'apps/web/e2e',
  // GitHub's 2-vCPU servers need about three times as long to install a database as a laptop.
  timeout: process.env.CI ? 120_000 : 30_000,
  forbidOnly: true,
  reporter: 'list',
  use: { browserName: 'chromium', trace: 'off', screenshot: 'off' },
});

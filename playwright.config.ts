import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'apps/web/e2e',
  timeout: 30_000,
  forbidOnly: true,
  reporter: 'list',
  use: { browserName: 'chromium', trace: 'off', screenshot: 'off' },
});

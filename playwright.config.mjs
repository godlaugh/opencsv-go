import { defineConfig } from '@playwright/test';

const run = (process.env.ALPHA_RUN || 'baseline').replace(/[^a-zA-Z0-9_-]/g, '_');

export default defineConfig({
  testDir: './tests/ui',
  globalSetup: './tests/ui/setup.mjs',
  outputDir: `.cache/alpha/${run}-ui-results`,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [['list'], ['json', { outputFile: `.cache/alpha/${run}-ui-results.json` }]],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    headless: false,
    permissions: ['clipboard-read', 'clipboard-write'],
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'workflows', testMatch: /workflows\.spec\.mjs/ },
    { name: 'performance', testMatch: /performance\.spec\.mjs/, use: { headless: false, trace: 'off' } },
    { name: 'large-read-perf', testMatch: /large-read-perf\.spec\.mjs/, use: { trace: 'off' } },
  ],
});

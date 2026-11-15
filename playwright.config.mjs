import { defineConfig } from '@playwright/test';
import { desktopTestPolicy } from './tests/ui/desktop-policy.mjs';

const run = (process.env.ALPHA_RUN || 'baseline').replace(/[^a-zA-Z0-9_-]/g, '_');
const desktopPolicy = desktopTestPolicy();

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
    headless: desktopPolicy.headless,
    permissions: desktopPolicy.permissions,
    launchOptions: { args: desktopPolicy.launchArgs },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'workbench', testMatch: /workbench\.spec\.mjs/ },
    { name: 'desktop-preflight', testMatch: /desktop-preflight\.spec\.mjs/, use: { permissions: [], trace: 'off' } },
    { name: 'query-scroll', testMatch: /query-scroll\.spec\.mjs/, use: { permissions: [], trace: 'off' } },
    { name: 'native-clipboard', testMatch: /native-clipboard\.spec\.mjs/, use: { trace: 'off' } },
    { name: 'workflows', testMatch: /workflows\.spec\.mjs/ },
    { name: 'saved-views', testMatch: /saved-views\.spec\.mjs/, timeout: 120_000 },
    { name: 'search-scope', testMatch: /search-scope\.spec\.mjs/, timeout: 120_000 },
    { name: 'search-options', testMatch: /search-options\.spec\.mjs/, timeout: 180_000 },
    { name: 'encoded-csv', testMatch: /encoded-csv\.spec\.mjs/, timeout: 120_000 },
    { name: 'quoted-csv', testMatch: /quoted-csv\.spec\.mjs/, timeout: 120_000 },
    { name: 'sort-modes', testMatch: /sort-modes\.spec\.mjs/, timeout: 120_000 },
    { name: 'large-read', testMatch: /large-read\.spec\.mjs/ },
    { name: 'long-display', testMatch: /long-display\.spec\.mjs/, timeout: 120_000 },
    { name: 'formula-cache', testMatch: /formula-cache\.spec\.mjs/, timeout: 120_000 },
    { name: 'workbook-semantics', testMatch: /workbook-semantics\.spec\.mjs/, timeout: 120_000 },
    { name: 'large-composition', testMatch: /large-composition\.spec\.mjs/, timeout: 1_800_000, use: { trace: 'off' } },
    { name: 'large-workflows-perf', testMatch: /large-workflows-perf\.spec\.mjs/, timeout: 900_000, use: { headless: true, permissions: [], trace: 'off' } },
    { name: 'large-workflows-cancel', testMatch: /large-workflows-cancel\.spec\.mjs/, timeout: 300_000, use: { headless: true, permissions: [], trace: 'off' } },
    { name: 'large-workflows-lifecycle', testMatch: /large-workflows-lifecycle\.spec\.mjs/, timeout: 1_800_000, use: { headless: true, permissions: [], trace: 'off' } },
    { name: 'large-workflows-resources', testMatch: /large-workflows-resources\.spec\.mjs/, timeout: 900_000, use: { headless: true, permissions: [], trace: 'off' } },
    { name: 'native-storage-diagnostics', testMatch: /native-storage-diagnostics\.spec\.mjs/, timeout: 240_000, use: { headless: true, permissions: [], trace: 'off' } },
    { name: 'large-filter', testMatch: /large-filter\.spec\.mjs/, timeout: 120_000 },
    { name: 'large-sort', testMatch: /large-sort\.spec\.mjs/, timeout: 120_000 },
    { name: 'large-read-lifecycle', testMatch: /large-read-lifecycle\.spec\.mjs/, timeout: 120_000 },
    { name: 'large-read-telemetry', testMatch: /large-read-telemetry\.spec\.mjs/ },
    { name: 'performance', testMatch: /performance\.spec\.mjs/, use: { trace: 'off' } },
    { name: 'large-read-perf', testMatch: /large-read-perf\.spec\.mjs/, use: { trace: 'off' } },
  ],
});

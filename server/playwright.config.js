// @ts-check
import { defineConfig } from '@playwright/test';

const PORT = process.env.E2E_PORT || '3011';
const REAL = process.env.E2E_REAL === '1';

export default defineConfig({
  testDir: './tests',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
  },
  webServer: {
    command: REAL
      ? `DASHBOARD_PORT=${PORT} HOSTEDCLAWS_MOCK=0 HOSTEDCLAWS_DB=./claws.e2e.real.db node server.js`
      : `DASHBOARD_PORT=${PORT} HOSTEDCLAWS_MOCK=1 HOSTEDCLAWS_DB=./claws.e2e.db HOSTEDCLAWS_BASE_DIR=./.e2e-hostedclaws node server.js`,
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});

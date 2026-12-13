import { defineConfig } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every run gets its own empty database folder, so the demo data is seeded fresh and tests never touch real data.
const PORT = Number(process.env.E2E_PORT || 4321);
const dataDir = process.env.E2E_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'navigator-one-e2e-'));
process.env.E2E_DATA_DIR = dataDir;
// A database far away answers slowly: E2E_SLOW=8 gives every wait eight times as long.
const slow = Number(process.env.E2E_SLOW || 1);

export default defineConfig({
  testDir: '.',
  outputDir: './test-results',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000 * slow,
  expect: { timeout: 10_000 * slow },
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: 'npm run build -w web && node server/src/index.ts',
    cwd: path.resolve(import.meta.dirname, '..'),
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000 * slow,
    // E2E_DATABASE_URL (an empty PostgreSQL database) runs the suite against a real server instead of the embedded engine
    env: { PORT: String(PORT), DATA_DIR: dataDir, HOST: '127.0.0.1', DATABASE_URL: process.env.E2E_DATABASE_URL ?? '' },
  },
});

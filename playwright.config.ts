import { defineConfig, devices } from '@playwright/test';
import os from 'node:os';
import path from 'node:path';

const dataDir = path.join(os.tmpdir(), `open-hosting-panel-e2e-${process.pid}`);

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:5173', trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  webServer: [
    {
      command: 'node packages/api/dist/main.js',
      url: 'http://127.0.0.1:8080/api/health',
      reuseExistingServer: false,
      timeout: 60_000,
      env: { PANEL_HOST: '127.0.0.1', PANEL_PORT: '8080', PANEL_DATA_DIR: dataDir, PANEL_LOG_LEVEL: 'silent' },
    },
    {
      command: 'packages/web/node_modules/.bin/vite packages/web --config packages/web/vite.config.ts --host 127.0.0.1 --strictPort',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});

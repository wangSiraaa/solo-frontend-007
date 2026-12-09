import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const PORT = 5179;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// 无 root 环境下，系统库缺失时用 wrapper 注入 LD_LIBRARY_PATH（本机演示用）
const chromeWrapper = process.env.CHROME_WRAPPER || '/home/node/.local/bin/chrome-wrapper';
const launchOptions = {
  args: ['--js-flags=--expose-gc'],
};
if (existsSync(chromeWrapper)) launchOptions.executablePath = chromeWrapper;

export default defineConfig({
  testDir: './test',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'test-results/report.json' }]],
  use: {
    baseURL: BASE_URL,
    // 验收要求：1440×900 的全新 Chrome 上下文
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        // 每次测试独立上下文（默认行为），无持久化缓存
        launchOptions,
      },
    },
  ],
  webServer: {
    command: 'node src/server.js --prod',
    url: `${BASE_URL}/api/test/state`,
    reuseExistingServer: !process.env.CI,
    timeout: 15_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});

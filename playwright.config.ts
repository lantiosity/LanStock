import { defineConfig } from '@playwright/test';

const port = Number(process.env.E2E_PORT || 8787);
// 默认使用本机 Chrome；CI 或其他环境可通过 PLAYWRIGHT_CHANNEL=bundled 使用随 Playwright 安装的 Chromium。
const channel = process.env.PLAYWRIGHT_CHANNEL?.trim() || 'chrome';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...(channel === 'bundled' ? {} : { channel }),
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off'
  },
  webServer: {
    command: 'pnpm run build && pnpm run start',
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: true,
    timeout: 180_000,
    env: { PORT: String(port) }
  }
});

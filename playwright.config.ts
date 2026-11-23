import { defineConfig } from '@playwright/test'

/** E2E：用 Playwright 的 Electron 支持驱动构建产物（out/），覆盖 导入 -> 多段剪辑 -> 导出 的完整链路 */
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never', outputFolder: 'test-results/e2e-report' }]]
    : [['list']],
  outputDir: 'test-results/e2e-artifacts',
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  }
})

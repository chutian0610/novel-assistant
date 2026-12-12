import { defineConfig } from '@playwright/test';

/**
 * e2e 交互冒烟（issue #56）：隔离实例（独立 SQLite 临时库 + 独立端口）+ 未配置 LLM 路由。
 * 被测交互均为纯 UI 状态迁移/表单 CRUD，不依赖真实 LLM；涉及生成的按钮只断言「未配置」提示。
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  retries: 0,
  workers: 1, // 串行：共享同一个隔离后端实例
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5176',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      // 库清空必须发生在后端启动前：globalSetup 实际跑在 webServer 之后（会删掉刚建的库）
      command: 'npm run e2e:server',
      url: 'http://localhost:8811/health',
      reuseExistingServer: false,
      env: {
        DB_PATH: 'data/e2e-playwright.sqlite',
        PORT: '8811',
        ...process.env,
      } as Record<string, string>,
      timeout: 30_000,
    },
    {
      command: 'npx vite --port 5176 --strictPort',
      url: 'http://localhost:5176/',
      reuseExistingServer: false,
      env: {
        BACKEND_ORIGIN: 'http://localhost:8811',
        ...process.env,
      } as Record<string, string>,
      timeout: 30_000,
    },
  ],
});

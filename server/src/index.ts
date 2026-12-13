import fs from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app';
import { PRODUCTION_DB_PATH } from './db/paths';
import { openDatabase } from './db/open';
import { settleAllOrphans } from './references/extract-runner';
import { settleAllOrphanBatchRuns } from './pipeline/batch-runner';
import { createRoutedProvider } from './llm/routed';

// 相对路径均以仓库根为工作目录（npm scripts 已保证）
const port = Number(process.env.PORT ?? 8788);
// 生产启动（npm start / serve.sh，NOVEL_ENV=production）默认库走用户主目录——数据与代码分离，
// 不随项目 checkout 的清理/迁移丢数据（#110）；开发/隔离/e2e 维持仓库内 data/ 路径。显式 DB_PATH 永远优先。
const dbPath = process.env.DB_PATH ?? (process.env.NOVEL_ENV === 'production' ? PRODUCTION_DB_PATH : 'data/dev.sqlite');
const webDist = process.env.WEB_DIST ?? 'web/dist';

const db = openDatabase(dbPath);
const llm = createRoutedProvider(db);
const app = createApp({ db, llm });

// 拆书任务启动清理（#124）：上一进程的 running/stopping 标 interrupted（worker Promise 随进程消亡，
// 已抽章节已落盘，重新发起即续跑）
settleAllOrphans(db);
// 连跑任务启动清理（#159）：上一进程遗留的 running/stopping 行标 interrupted——纯 API 连跑
// 不再被 requireNoActiveTask 409 挡到先 GET 为止（UI 的惰性收口仍保留作兜底）
const orphanBatchRuns = settleAllOrphanBatchRuns(db);
if (orphanBatchRuns > 0) console.log(`已清理 ${orphanBatchRuns} 条上一进程遗留的连跑任务行（interrupted）`);

// 生产模式托管前端构建产物；前端使用 hash 路由，无需 SPA fallback
if (fs.existsSync(`${webDist}/index.html`)) {
  app.use('*', serveStatic({ root: webDist }));
}

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`novel-assistant 后端已启动：http://localhost:${info.port}`);
  console.log(`数据库文件：${dbPath}`);
});

function shutdown(): void {
  server.close();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

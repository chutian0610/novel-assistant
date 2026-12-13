import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app';
import { openDatabase } from './db/open';
import { createRoutedProvider } from './llm/routed';

// 相对路径均以仓库根为工作目录（npm scripts 已保证）
const port = Number(process.env.PORT ?? 8788);
// 生产启动（npm start / serve.sh，NOVEL_ENV=production）默认库走用户主目录——数据与代码分离，
// 不随项目 checkout 的清理/迁移丢数据（#110）；开发/隔离/e2e 维持仓库内 data/ 路径。显式 DB_PATH 永远优先。
const productionDbPath = path.join(os.homedir(), '.novel-assistant', 'data.sqlite');
const dbPath = process.env.DB_PATH ?? (process.env.NOVEL_ENV === 'production' ? productionDbPath : 'data/dev.sqlite');
const webDist = process.env.WEB_DIST ?? 'web/dist';

const db = openDatabase(dbPath);
const llm = createRoutedProvider(db);
const app = createApp({ db, llm });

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

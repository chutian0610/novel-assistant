import fs from 'node:fs';

/**
 * 手动场景库的统一清理入口（测试场景：单测用临时库、e2e 由 e2e:server 脚本清理，均不经此处）。
 * 用法：npm run db:reset <dev|local|e2e|all>
 */
const SCOPES = {
  dev: 'data/dev.sqlite',
  local: 'data/local.sqlite',
  e2e: 'data/e2e.sqlite',
} as const;

const arg = process.argv[2];
const scopes = arg === 'all' ? (Object.keys(SCOPES) as (keyof typeof SCOPES)[]) : [arg as keyof typeof SCOPES];
if (!arg || scopes.some((scope) => !(scope in SCOPES))) {
  console.error(`用法：npm run db:reset <dev|local|e2e|all>
  dev   开发/生产默认库（data/dev.sqlite）
  local 手动仿真/验收库（data/local.sqlite）
  e2e   Playwright 冒烟库（data/e2e.sqlite）
库由各自启动流程按需重建（迁移自动跑）；清库前请先停掉使用它的前后端进程。`);
  process.exit(1);
}

for (const scope of scopes) {
  const base = SCOPES[scope];
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    fs.rmSync(base + suffix, { force: true });
  }
  console.log(`已清空 ${scope} 库：${base}（下次启动自动重建）`);
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 手动场景库的统一清理入口（测试场景：单测用临时库、e2e 由 e2e:server 脚本清理，均不经此处）。
 * 用法：npm run db:reset <dev|local|e2e|prod|all>
 */
const SCOPES = {
  dev: 'data/dev.sqlite',
  local: 'data/local.sqlite',
  e2e: 'data/e2e.sqlite',
  prod: path.join(os.homedir(), '.novel-assistant', 'data.sqlite'),
} as const;

const arg = process.argv[2];
// all 不含 prod：生产库是真实资产，清它必须显式点名（防 db:reset all 误操作波及，#110）
const RESETTABLE_ALL = ['dev', 'local', 'e2e'] as const;
const scopes = arg === 'all' ? [...RESETTABLE_ALL] : [arg as keyof typeof SCOPES];
if (!arg || scopes.some((scope) => !(scope in SCOPES))) {
  console.error(`用法：npm run db:reset <dev|local|e2e|prod|all>
  dev   开发库（data/dev.sqlite）
  local 手动仿真/验收库（data/local.sqlite）
  e2e   Playwright 冒烟库（data/e2e.sqlite）
  prod  生产库（~/.novel-assistant/data.sqlite，#110）
all 不含 prod（生产库须显式 prod 清理）；库由各自启动流程按需重建（迁移自动跑）；清库前请先停掉使用它的前后端进程。`);
  process.exit(1);
}

for (const scope of scopes) {
  const base = SCOPES[scope];
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    fs.rmSync(base + suffix, { force: true });
  }
  console.log(`已清空 ${scope} 库：${base}（下次启动自动重建）`);
}

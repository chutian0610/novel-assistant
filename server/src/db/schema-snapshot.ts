/**
 * 数据库结构快照（retro P1/P2）：dump 全部表的列定义 + CHECK 约束 + 索引，
 * 输出 docs/db-schema.md——agent 写 SQL 前的单点真相（列名/枚举值不再靠猜）。
 *
 * 用法：npx tsx server/src/db/schema-snapshot.ts [dbPath]
 * 默认对一个空库跑全部迁移（反映 schema.ts 的当前形态，不含任何数据）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { openDatabase } from './open';

const outPath = 'docs/db-schema.md';

// openDatabase 自身会按 user_version 跑全部迁移（:memory: 库即最终 schema 形态）
const db = openDatabase(':memory:');

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function tableSql(name: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { sql: string } | undefined;
  return row?.sql ?? '';
}

const tables = (
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
    name: string;
  }[]
).map((r) => r.name);

const lines: string[] = [
  '# 数据库结构快照',
  '',
  '> 由 `npx tsx server/src/db/schema-snapshot.ts` 从迁移定义自动生成——**不要手改**，schema 变更后重新生成。',
  '> 写 SQL（测试夹具/查询/迁移）前先查本文件核对列名、NOT NULL 与 CHECK 枚举值。',
  '',
];

for (const name of tables) {
  const cols = db.prepare(`PRAGMA table_info(${name})`).all() as Column[];
  lines.push(`## ${name}`);
  lines.push('');
  lines.push('| 列 | 类型 | NOT NULL | 默认值 | PK |');
  lines.push('|---|---|---|---|---|');
  for (const c of cols) {
    lines.push(`| ${c.name} | ${c.type} | ${c.notnull ? '✓' : ''} | ${c.dflt_value ?? ''} | ${c.pk ? '✓' : ''} |`);
  }
  // CHECK 约束（枚举值）单独提取：从建表 SQL 里抓 status IN (...) 这类片段
  const checks = [...tableSql(name).matchAll(/CHECK \(([^)]+ IN \([^)]+\))\)/g)].map((m) => m[1]);
  if (checks.length > 0) {
    lines.push('');
    lines.push(`**CHECK 枚举**：${checks.map((c) => `\`${c}\``).join('；')}`);
  }
  lines.push('');
}

const indexes = (
  db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as {
    name: string;
    sql: string;
  }[]
).filter((i) => !i.name.startsWith('sqlite_'));
if (indexes.length > 0) {
  lines.push('## 索引');
  lines.push('');
  for (const i of indexes) lines.push(`- \`${i.sql.replace(/\s+/g, ' ')}\``);
}

mkdirSync('docs', { recursive: true });
writeFileSync(outPath, lines.join('\n') + '\n');
console.log(`已生成 ${outPath}：${tables.length} 张表，${indexes.length} 个索引`);

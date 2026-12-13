import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MIGRATIONS } from '../src/db/schema';

/** 手工执行前 v 个迁移（模拟存量库），返回可断言的 db */
function migrateTo(version: number): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (let v = 0; v < version; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}

it('v20：embed 路由指向的存量供应商标为 embedding，其余默认 chat，路由关系不丢（#76）', () => {
  const db = migrateTo(20 - 1); // 跑到 v19
  expect(Number(db.pragma('user_version', { simple: true }))).toBe(19);

  // 存量场景：chat 大模型 + 已被 embed 路由引用的嵌入模型（迁移前均无 kind 概念）
  const chatId = Number(
    db.prepare("INSERT INTO llm_providers (name, base_url, api_key, model, enabled) VALUES ('大模型', 'http://x/v1', '', 'chat-m', 1)").run().lastInsertRowid
  );
  const embedId = Number(
    db.prepare("INSERT INTO llm_providers (name, base_url, api_key, model, enabled) VALUES ('bge-m3', 'http://x/v1', '', 'bge-m3', 1)").run().lastInsertRowid
  );
  db.prepare('UPDATE llm_task_routes SET provider_id = ?, enabled = 1 WHERE task = ?').run(embedId, 'embed');
  db.prepare('UPDATE llm_task_routes SET provider_id = ?, enabled = 1 WHERE task = ?').run(chatId, 'draft');

  db.transaction(() => {
    db.exec(MIGRATIONS[19]!);
    db.pragma('user_version = 20');
  })();

  const kinds = db.prepare('SELECT id, kind FROM llm_providers').all() as { id: number; kind: string }[];
  expect(kinds.find((p) => p.id === chatId)?.kind).toBe('chat');
  expect(kinds.find((p) => p.id === embedId)?.kind).toBe('embedding');

  // 路由关系原样保留
  const routes = db.prepare('SELECT task, provider_id FROM llm_task_routes WHERE provider_id IS NOT NULL').all() as {
    task: string;
    provider_id: number;
  }[];
  expect(routes).toEqual([
    { task: 'draft', provider_id: chatId },
    { task: 'embed', provider_id: embedId },
  ]);
  db.close();
});

it('v20：新库直接跑迁移后 provider 默认 chat、可插入 embedding', () => {
  const db = migrateTo(20);
  const id = Number(
    db
      .prepare("INSERT INTO llm_providers (name, base_url, api_key, model, kind, enabled) VALUES ('bge', 'http://x/v1', '', 'bge-m3', 'embedding', 1)")
      .run().lastInsertRowid
  );
  const row = db.prepare('SELECT kind FROM llm_providers WHERE id = ?').get(id) as { kind: string };
  expect(row.kind).toBe('embedding');
  db.close();
});

it('v22：存量供应商 models_json 默认空列表，行数据不丢（#99）', () => {
  const db = migrateTo(22 - 1); // 跑到 v21
  const id = Number(
    db.prepare("INSERT INTO llm_providers (name, base_url, api_key, model, kind, enabled) VALUES ('存量', 'http://x/v1', '', 'chat-m', 'chat', 1)").run().lastInsertRowid
  );
  expect(Number(db.pragma('user_version', { simple: true }))).toBe(21);

  // 与 open.ts 迁移器一致：逐段事务执行（对齐 v20 用例范式）
  db.transaction(() => {
    db.exec(MIGRATIONS[21]!);
    db.pragma('user_version = 22');
  })();

  const row = db.prepare('SELECT * FROM llm_providers WHERE id = ?').get(id) as { name: string; base_url: string; model: string; models_json: string };
  expect(row.name).toBe('存量');
  expect(row.base_url).toBe('http://x/v1');
  expect(row.model).toBe('chat-m');
  expect(row.models_json).toBe('[]');
  db.close();
});

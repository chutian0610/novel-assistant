import { request } from '@playwright/test';

/** 隔离后端的库文件路径（与 playwright.config.ts webServer env 一致，直插夹具用） */
export const E2E_DB_PATH = 'data/e2e.sqlite';

/** 隔离后端（playwright.config 的 webServer 起）的 API 客户端 */
export async function api() {
  return await request.newContext({ baseURL: 'http://localhost:8811' });
}

/** 建一本测试书，返回 id */
export async function createBook(title: string): Promise<number> {
  const ctx = await api();
  const res = await ctx.post('/api/books', { data: { title, genre: '仙侠', tone: '测试', promise: '测试承诺' } });
  const body = await res.json();
  await ctx.dispose();
  return body.id as number;
}

/** 删测试书 */
export async function deleteBook(id: number): Promise<void> {
  const ctx = await api();
  await ctx.delete(`/api/books/${id}`);
  await ctx.dispose();
}

import { openDatabase } from '../server/src/db/open';

/** 直插一章挂起态：suspended run（带检测报告，放行后续跑可 commit）+ N 条 pending 检测项。
 *  真实挂起依赖 LLM 多轮不达标，错误路径的 e2e 到不了闸门。 */
export function seedSuspension(bookId: number, idx: number, count: number): void {
  const db = openDatabase(E2E_DB_PATH);
  try {
    const detectionReport = JSON.stringify({
      sentences: [],
      metrics: [{ key: 'trigramRepetition', value: 0.9, threshold: 0.14, pass: false, score: 1, hits: [], skipped: false }],
      aiScore: 80,
      confidence: 1,
      adjustedScore: 80,
      wordCount: 100,
      insufficient: false,
    });
    db.prepare(
      `INSERT INTO pipeline_runs (book_id, idx, stage, status, attempts, error, draft_content, fix_rounds, detection_report, semantic_report)
       VALUES (?, ?, 'fix', 'suspended', 3, NULL, ?, 2, ?, ?)`
    ).run(bookId, idx, '这一章的正文草稿，供放行后续跑提交。', detectionReport, JSON.stringify({ conflicts: [] }));
    for (let i = 0; i < count; i++) {
      db.prepare(
        `INSERT INTO pipeline_suspensions (book_id, idx, source, title, reason, detail, round, status)
         VALUES (?, ?, 'detection', ?, '句内 3-gram 复读率未达标', '{}', 2, 'pending')`
      ).run(bookId, idx, `复读率未达标 · 证据组${i + 1}`);
    }
  } finally {
    db.close();
  }
}

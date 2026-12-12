import { test, expect } from '@playwright/test';
import { openDatabase } from '../server/src/db/open';
import { api, createBook, deleteBook, E2E_DB_PATH } from './helpers';

/**
 * 审批收件箱（D4 #70）：分组渲染 + 批量裁决。
 * 挂起夹具直插 e2e 库（挂起 run + 检测报告 JSON + pending 项）——真实挂起依赖
 * LLM 多轮不达标，错误路径的 e2e 到不了闸门。
 */

const DB_PATH = E2E_DB_PATH;

/** 直插一章的挂起状态：suspended run（带双报告，放行后续跑可 commit）+ N 条 pending 检测项 */
function seedSuspension(bookId: number, idx: number, count: number): void {
  const db = openDatabase(DB_PATH);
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

test('审批收件箱：按章分组渲染，批量勾选放行 + 已处理折叠（#70）', async ({ page }) => {
  const bookId = await createBook('e2e收件箱书');
  seedSuspension(bookId, 1, 3);

  await page.goto(`/#/books/${bookId}/suspensions`);
  // 分组头：第 1 章 · 3 条待裁决（默认展开）
  await expect(page.getByText(/第1章 · 3 条待裁决/)).toBeVisible();
  await expect(page.getByText(/收件箱为空/)).toHaveCount(0);

  // 分级色：检测项 = 中性灰 chip（非错误红）
  const chips = page.locator('.suspension-chip-neutral');
  await expect(chips).toHaveCount(3);

  // 勾选全组 → 批量忽略放行 → 确认模态（证据摘要）→ 确认
  await page.locator('.suspension-group input[type="checkbox"]').first().check();
  await page.getByRole('button', { name: '批量忽略放行' }).click();
  await expect(page.getByText(/将处理/)).toBeVisible();
  await page.getByRole('button', { name: /确认批量处理 3 条/ }).click();

  // 结果：批量提示 + 待处理清零 + 已处理按章折叠（3 条归并）
  await expect(page.getByText(/批量忽略放行：3 条已处理/)).toBeVisible();
  await expect(page.getByText(/待处理（0）/)).toBeVisible();
  await expect(page.getByText(/第1章 · 3 条已处理/)).toBeVisible();

  // 注：放行后自动提交链路（continueFromSuspensions → verify/commit）依赖 LLM 路由，
  // e2e 无 LLM——该链路由 server/test/suspensions-batch.test.ts 全链路覆盖。
  await deleteBook(bookId);
});

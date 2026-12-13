import { test, expect } from '@playwright/test';
import { openDatabase } from '../server/src/db/open';
import { api, createBook, deleteBook, seedSuspension } from './helpers';

/**
 * 审批收件箱（D4 #70）：分组渲染 + 批量裁决。
 * 挂起夹具直插 e2e 库（挂起 run + 检测报告 JSON + pending 项）——真实挂起依赖
 * LLM 多轮不达标，错误路径的 e2e 到不了闸门。
 */

test('审批收件箱：按章分组渲染，批量勾选放行 + 已处理折叠（#70）', async ({ page }) => {
  // 目标章长 300（带 180~450）：夹具草稿 241 字落带内——字数轮（#169）不干扰批量放行断言
  const bookId = await createBook('e2e收件箱书', { targetChapterLength: 300 });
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

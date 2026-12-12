import { test, expect } from '@playwright/test';
import { api, createBook, deleteBook } from './helpers';

/** 经 API 造已批准+锁定的章纲，并把管线预设切到 auto（连跑入口的前置） */
async function seedAutoBook(bookId: number) {
  const ctx = await api();
  const vol = await (await ctx.post(`/api/books/${bookId}/outlines/volumes`, { data: { title: '第一卷', summary: '概述' } })).json();
  const ch = await (await ctx.post(`/api/books/${bookId}/outlines/volumes/${vol.id}/chapters`, { data: { title: '第一章', summary: '概要' } })).json();
  await ctx.post(`/api/books/${bookId}/outlines/chapters/${ch.id}/status`, { data: { status: 'approved' } });
  await ctx.post(`/api/books/${bookId}/outlines/chapters/${ch.id}/status`, { data: { status: 'locked' } });
  const put = await ctx.put('/api/settings/pipeline', { data: { mode: 'auto' } });
  expect(put.status()).toBe(200);
  await ctx.dispose();
}

test('连跑异步化骨架：202 发起→轮询→错误汇总卡可见（#67；LLM 未配置走错误路径）', async ({ page }) => {
  const bookId = await createBook('e2e异步连跑书');
  await seedAutoBook(bookId);

  await page.goto(`/#/books/${bookId}/writing`);
  await page.getByRole('button', { name: /连跑/ }).click();

  // 202 化：连跑不再同步锁页；任务经轮询收尾，错误落汇总卡（draft 路由未配置）
  await expect(page.getByText(/生成失败|尚未配置/).first()).toBeVisible({ timeout: 15_000 });
  // 汇总卡四要素之一可见（完成章数）
  await expect(page.getByText(/完成 \d+ 章/).first()).toBeVisible();

  await deleteBook(bookId);
});

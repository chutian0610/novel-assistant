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

test('跑批仪表盘：/batch 可达，队列可见，连跑 202→轮询→错误汇总卡（#67/#69；LLM 未配置走错误路径）', async ({ page }) => {
  const bookId = await createBook('e2e跑批仪表盘书');
  await seedAutoBook(bookId);

  // 可达性 + 队列视图（随章纲实时生成）
  await page.goto(`/#/books/${bookId}/batch`);
  await expect(page.getByRole('heading', { name: /跑批仪表盘/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /队列（\d+）/ })).toBeVisible();

  // 202 化骨架：发起后轮询收尾，错误落汇总卡（draft 路由未配置 → 生成失败）
  await page.getByRole('button', { name: /连跑/ }).click();
  await expect(page.getByText(/生成失败|尚未配置/).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/完成 \d+ 章/).first()).toBeVisible();

  await deleteBook(bookId);
});

import { test, expect } from '@playwright/test';
import { api, createBook, deleteBook } from './helpers';

/** 经 API 造卷纲+章纲（聚焦 UI 状态按钮测试） */
async function seedOutline(bookId: number) {
  const ctx = await api();
  const vol = await (await ctx.post(`/api/books/${bookId}/outlines/volumes`, { data: { title: '第一卷', summary: '概述' } })).json();
  const ch = await (await ctx.post(`/api/books/${bookId}/outlines/volumes/${vol.id}/chapters`, { data: { title: '第一章', summary: '概要' } })).json();
  await ctx.dispose();
  return { volId: vol.id, chId: ch.id };
}

test('章纲状态机：draft→批准→锁定（含锁定确认框），locked 后编辑禁用', async ({ page }) => {
  const bookId = await createBook('e2e章纲状态机书');
  const { chId } = await seedOutline(bookId);
  const ctx = await api();

  await page.goto(`/#/books/${bookId}/outline`);
  // F25：行内留 AI 展开/编辑，状态流转按钮收 ⋯ 菜单——先开菜单再点批准
  const menu = page.locator('.row-menu').first();
  await menu.locator('summary').click();
  await page.getByRole('button', { name: '批准', exact: true }).first().click();
  // approved 态锁定按钮出现（菜单内，重开）
  await menu.locator('summary').click();
  const lockBtn = page.getByRole('button', { name: '锁定', exact: true }).first();
  await expect(lockBtn).toBeVisible();
  // 锁定触发确认框（锁定是不可逆显式操作）
  await lockBtn.click();
  await expect(page.getByText(/不可再被编辑/)).toBeVisible();
  await page.getByRole('button', { name: '锁定' }).last().click();
  // API 双验证：locked
  await expect
    .poll(async () => JSON.stringify(await (await ctx.get(`/api/books/${bookId}/outlines`)).json()))
    .toContain('locked');
  // locked 态：编辑按钮消失（v-if 不渲染），菜单内出现解锁按钮（重开菜单）
  await expect(page.getByRole('button', { name: '编辑', exact: true }).first()).toBeDisabled();
  await menu.locator('summary').click();
  await expect(page.getByRole('button', { name: '解锁', exact: true }).first()).toBeVisible();
  void chId;
  await ctx.dispose();
  await deleteBook(bookId);
});

test('写作台生成按钮：LLM 路由未配置时给出可读提示而非静默失败', async ({ page }) => {
  const bookId = await createBook('e2e未配置生成书');
  const { chId } = await seedOutline(bookId);
  const ctx = await api();
  await ctx.post(`/api/books/${bookId}/outlines/chapters/${chId}/status`, { data: { status: 'approved' } });
  await ctx.post(`/api/books/${bookId}/outlines/chapters/${chId}/status`, { data: { status: 'locked' } });

  await page.goto(`/#/books/${bookId}/writing`);
  await page.getByRole('button', { name: /生成/ }).first().click();
  // 未配置 draft 路由 → 可读错误提示（toast/行内），而非静默
  await expect(page.getByText(/路由未配置|尚未配置|无法生成/).first()).toBeVisible({ timeout: 15_000 });
  await ctx.dispose();
  await deleteBook(bookId);
});

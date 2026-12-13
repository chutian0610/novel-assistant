import { test, expect } from '@playwright/test';
import { api, createBook, deleteBook } from './helpers';

test('伏笔状态机：登记→推进（planted→progressing）→回收（终态确认框文案）', async ({ page }) => {
  const bookId = await createBook('e2e伏笔状态机书');

  // API 预置一条伏笔（直接走登记接口，聚焦 UI 的状态按钮测试）
  const ctx = await api();
  const res = await ctx.post(`/api/books/${bookId}/facts/foreshadows`, {
    data: { title: 'e2e测试伏笔', content: '测试悬念', plantedChapter: 1, targetChapter: 3, evidence: '悬念句' },
  });
  expect(res.status()).toBe(201);

  await page.goto(`/#/books/${bookId}/facts`);
  const card = page.locator('[class*=card], [class*=item], [class*=row]').filter({ hasText: 'e2e测试伏笔' }).first();

  // planted 态按钮序：推进/回收/放弃/编辑/删除
  await card.getByRole('button', { name: '推进' }).click();
  await expect(page.getByText('推进中').first()).toBeVisible(); // UI 徽标（中文标签）
  // DB 验证
  const afterPush = await (await ctx.get(`/api/books/${bookId}/facts/foreshadows`)).json();
  const pushed = (afterPush.items ?? afterPush).find((f: { title: string }) => f.title === 'e2e测试伏笔');
  expect(pushed.status).toBe('progressing');

  // progressing 态：回收 → 终态确认框文案必须明确「不可再流转」
  await card.getByRole('button', { name: '回收' }).click();
  await expect(page.getByText(/不可再流转/)).toBeVisible();
  await page.getByRole('button', { name: '确认' }).last().click();
  await expect(page.getByText('已回收').first()).toBeVisible();
  const afterResolve = await (await ctx.get(`/api/books/${bookId}/facts/foreshadows`)).json();
  const resolvedItem = (afterResolve.items ?? afterResolve).find((f: { title: string }) => f.title === 'e2e测试伏笔');
  expect(resolvedItem.status).toBe('resolved');

  await ctx.dispose();
  await deleteBook(bookId);
});

test('伏笔放弃：终态确认框可 dismiss 反悔，状态不变', async ({ page }) => {
  const bookId = await createBook('e2e伏笔反悔书');
  const ctx = await api();
  await ctx.post(`/api/books/${bookId}/facts/foreshadows`, {
    data: { title: 'e2e反悔伏笔', content: '悬念', plantedChapter: 1, targetChapter: 5, evidence: '句' },
  });

  await page.goto(`/#/books/${bookId}/facts`);
  const card = page.locator('[class*=card], [class*=item], [class*=row]').filter({ hasText: 'e2e反悔伏笔' }).first();
  await card.getByRole('button', { name: '放弃' }).click();
  await expect(page.getByText(/不可再流转/)).toBeVisible();
  await page.getByRole('button', { name: '取消' }).last().click();
  // dismiss 后状态不变（仍 planted，按钮还在）
  await expect(card.getByRole('button', { name: '放弃' })).toBeVisible();
  const after = await (await ctx.get(`/api/books/${bookId}/facts/foreshadows`)).json();
  const item = (after.items ?? after).find((f: { title: string }) => f.title === 'e2e反悔伏笔');
  expect(item.status).toBe('planted');

  await ctx.dispose();
  await deleteBook(bookId);
});

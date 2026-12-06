import { test, expect } from '@playwright/test';
import { api } from './helpers';

test('新建书表单：只填书名可创建，书架出现新书卡片', async ({ page }) => {
  await page.goto('/#/books');
  await page.getByRole('button', { name: '新建书' }).click();
  await page.getByLabel('书名').fill('e2e交互测试书');
  await page.getByRole('button', { name: '保存' }).click();
  // UI 验证：书架出现新书
  await expect(page.getByText('e2e交互测试书')).toBeVisible();
  // API 双验证：落库
  const ctx = await api();
  const res = await ctx.get('/api/books');
  const books = await res.json();
  const found = Array.isArray(books) ? books.find((b: { title: string }) => b.title === 'e2e交互测试书') : books.items?.find((b: { title: string }) => b.title === 'e2e交互测试书');
  expect(found).toBeTruthy();
  // 清场
  await ctx.delete(`/api/books/${found.id}`);
  await ctx.dispose();
});

test('新建书表单：取消不创建', async ({ page }) => {
  await page.goto('/#/books');
  const before = await page.getByText('共', { exact: false }).textContent();
  await page.getByRole('button', { name: '新建书' }).click();
  await page.getByLabel('书名').fill('不该出现的书');
  await page.getByRole('button', { name: '取消' }).click();
  await expect(page.getByText('不该出现的书')).toHaveCount(0);
  void before;
});

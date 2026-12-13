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

test('新建书表单：AI 起草契约入口存在，无 LLM 时点击可见错误（#135）', async ({ page }) => {
  await page.goto('/#/books');
  await page.getByRole('button', { name: '新建书' }).click();
  // 仅新建态展示想法输入与起草按钮
  await expect(page.getByLabel(/一句话核心想法/)).toBeVisible();
  await page.getByLabel('书名').fill('e2e起草书');
  await page.getByLabel(/一句话核心想法/).fill('重生复仇，步步为营');
  // e2e 环境无 outline 路由 → 409 错误信息可见
  await page.getByRole('button', { name: 'AI 起草契约' }).click();
  await expect(page.getByText(/尚未配置可用的模型路由/)).toBeVisible({ timeout: 8_000 });
  // 错误态不阻塞手动保存路径
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('e2e起草书')).toBeVisible();
  const ctx = await api();
  const res = await ctx.get('/api/books');
  const books = await res.json();
  const found = (books.items ?? books).find((b: { title: string }) => b.title === 'e2e起草书');
  expect(found).toBeTruthy();
  await ctx.delete(`/api/books/${found.id}`);
  await ctx.dispose();
});

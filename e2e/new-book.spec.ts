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

test('书详情 AI 推荐素材：推荐清单 → 勾选采纳 → 出现在书内素材（#137）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', {
    data: { title: 'e2e推荐书', genre: '东方玄幻', tone: '热血爽文', promise: '宗门修行的少年踏上巅峰' },
  })).json();
  // 全局库里建一条契约字面相关的素材（e2e 无 embed 路由 → BM25 路召回）
  const material = await (await ctx.post('/api/materials', {
    data: { type: 'setting', title: '宗门试炼', content: '宗门大比是少年登顶的第一关', payload: { category: '势力' }, tags: [] },
  })).json();

  try {
    await page.goto(`/#/books/${book.id}`);
    await expect(page.getByRole('heading', { name: /书内素材/ })).toBeVisible();
    await page.getByRole('button', { name: 'AI 推荐素材' }).click();
    // 推荐清单出现契约相关素材
    const dialog = page.locator('.modal-panel', { hasText: 'AI 推荐素材' });
    await expect(dialog.getByText('宗门试炼')).toBeVisible({ timeout: 8_000 });
    // 勾选采纳
    await dialog.getByRole('checkbox').first().check();
    await dialog.getByRole('button', { name: /采纳（1）/ }).click();
    // 弹窗关闭，书内素材出现该条
    await expect(page.getByRole('heading', { name: /书内素材（1）/ })).toBeVisible();
    await expect(page.getByText('宗门试炼')).toBeVisible();
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.delete(`/api/materials/${material.id}`);
    await ctx.dispose();
  }
});

test('新建书：填规划卷数与主线弧可正常保存，编辑回读（#155）', async ({ page }) => {
  await page.goto('/#/books');
  await page.getByRole('button', { name: '新建书' }).click();
  await page.getByLabel('书名').fill('e2e规划崩溃回归书');
  // type=number 输入 v-model 赋数字——修复前此处保存即崩
  await page.getByLabel('规划卷数（可选）').fill('5');
  await page.getByLabel('主线弧（可选）').fill('两卷争锋一卷收束');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('e2e规划崩溃回归书')).toBeVisible();

  // API 双验证 + 编辑回读再保存
  const ctx = await api();
  const res = await ctx.get('/api/books');
  const books = await res.json();
  const found = (books.items ?? books).find((b: { title: string }) => b.title === 'e2e规划崩溃回归书');
  expect(found.plannedVolumes).toBe(5);
  expect(found.arcPlan).toBe('两卷争锋一卷收束');

  await page.getByText('e2e规划崩溃回归书').click();
  await page.getByRole('button', { name: '编辑' }).click();
  await page.getByLabel('书名').fill('e2e规划崩溃回归书·改');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('e2e规划崩溃回归书·改')).toBeVisible();

  await ctx.delete(`/api/books/${found.id}`);
  await ctx.dispose();
});

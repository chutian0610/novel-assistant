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

test('卷纲 AI 生成：无骨骼引用时开关隐藏，无 LLM 生成可见错误（#139）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e卷方案书', genre: '东方玄幻', tone: '热血爽文', promise: '少年宗门登顶' } })).json();

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    await expect(page.getByRole('button', { name: 'AI 生成卷纲' })).toBeVisible();
    // 书内无 skeleton 素材引用 → 参照开关不显示
    await expect(page.getByText('参照拆书骨骼')).toHaveCount(0);

    // 两段式（#143）：弹窗先见输入段与生成按钮，挂载不自动请求
    await page.getByRole('button', { name: 'AI 生成卷纲' }).click();
    await expect(page.locator('.modal-panel').getByRole('button', { name: '生成方案' })).toBeVisible();
    // e2e 环境无 outline 路由 → 点生成后弹窗内错误可见（回输入段）
    await page.locator('.modal-panel').getByRole('button', { name: '生成方案' }).click();
    await expect(page.locator('.modal-panel').getByText(/尚未配置可用的模型路由/)).toBeVisible({ timeout: 8_000 });
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.dispose();
  }
});

test('卷纲 AI 生成：书内引用 skeleton 素材时参照开关可见（#139）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e骨骼开关书' } })).json();
  const material = await (await ctx.post('/api/materials', {
    data: { type: 'skeleton', title: 'e2e骨骼', content: '节奏曲线：三章一爽。', payload: { pacingCurve: '三章一爽', volumeStructure: '起承转合', archetypes: '稳健流' }, tags: [] },
  })).json();
  await ctx.post(`/api/books/${book.id}/materials`, { data: { materialId: material.id } });

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    await expect(page.getByText('参照拆书骨骼')).toBeVisible();
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.delete(`/api/materials/${material.id}`);
    await ctx.dispose();
  }
});

test('章纲整卷铺排：空卷可点、非空卷禁用、无 LLM 错误可见（#141）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e铺排书' } })).json();
  const v1 = await (await ctx.post(`/api/books/${book.id}/outlines/volumes`, { data: { title: '第一卷', summary: '开局' } })).json();
  await ctx.post(`/api/books/${book.id}/outlines/volumes/${v1.id}/chapters`, { data: { title: '第一章', summary: '手铺的一章' } });
  const v2 = await (await ctx.post(`/api/books/${book.id}/outlines/volumes`, { data: { title: '第二卷', summary: '空卷' } })).json();

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    const panel2 = page.locator('.panel', { hasText: '空卷' });
    await expect(panel2.getByRole('button', { name: 'AI 铺排章纲' })).toBeEnabled();
    const panel1 = page.locator('.panel', { hasText: '第一卷' });
    await expect(panel1.getByRole('button', { name: 'AI 铺排章纲' })).toBeDisabled();

    // 空卷点击 → 无 LLM → 错误信息可见
    await panel2.getByRole('button', { name: 'AI 铺排章纲' }).click();
    await expect(page.getByText(/尚未配置可用的模型路由/)).toBeVisible({ timeout: 8_000 });
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.dispose();
  }
});

test('批准全部草稿：确认后卷内草稿全部转已批准（#141）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e批准书' } })).json();
  const v1 = await (await ctx.post(`/api/books/${book.id}/outlines/volumes`, { data: { title: '第一卷', summary: '开局' } })).json();
  await ctx.post(`/api/books/${book.id}/outlines/volumes/${v1.id}/chapters`, { data: { title: '第一章', summary: '草稿甲' } });
  await ctx.post(`/api/books/${book.id}/outlines/volumes/${v1.id}/chapters`, { data: { title: '第二章', summary: '草稿乙' } });

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    const panel1 = page.locator('.panel', { hasText: '第一卷' });
    await panel1.getByRole('button', { name: '批准全部草稿' }).click();
    // D8 ConfirmDialog 语义锚
    const dialog = page.locator('.modal-panel', { hasText: '批准全部草稿' });
    await expect(dialog.getByText(/全部 2 条草稿章纲/)).toBeVisible();
    await dialog.getByRole('button', { name: '全部批准' }).click();
    // 两章均转已批准（用状态徽章类名精确匹配——页头流转说明文字也含「已批准/草稿」字样）
    await expect(panel1.locator('.badge-status-approved')).toHaveCount(2);
    await expect(panel1.locator('.badge-status-draft')).toHaveCount(0, { timeout: 8_000 });
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.dispose();
  }
});

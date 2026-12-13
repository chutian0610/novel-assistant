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

test('章纲整卷铺排：大结局开关进请求体，铺排成功后自动复位（#149）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e铺排结局书' } })).json();
  const v1 = await (await ctx.post(`/api/books/${book.id}/outlines/volumes`, { data: { title: '第一卷', summary: '开局' } })).json();
  const requestBodies: string[] = [];
  await page.route('**/chapter-proposals', async (route) => {
    requestBodies.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ created: [], count: 0, model: 'mock' }),
    });
  });

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    const panel1 = page.locator('.panel', { hasText: '第一卷' });
    await expect(panel1.getByRole('button', { name: 'AI 铺排章纲' })).toBeEnabled();

    // 勾选大结局 → 铺排 → 请求体 isFinal:true；成功后开关自动复位
    await page.getByText('本卷是大结局').check();
    await panel1.getByRole('button', { name: 'AI 铺排章纲' }).click();
    await expect(requestBodies.length).toBe(1);
    expect(JSON.parse(requestBodies[0]).isFinal).toBe(true);
    await expect(page.getByText('本卷是大结局')).not.toBeChecked({ timeout: 8_000 });
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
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

test('卷方案按全书规划预勾选大结局：最后一卷自动 isFinal（#153）', async ({ page }) => {
  const ctx = await api();
  // 规划 1 卷 → 打开弹窗即为最后一卷 → 预勾选大结局，请求体 isFinal:true
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e规划书', plannedVolumes: 1, arcPlan: '单卷收束' } })).json();
  const requestBodies: string[] = [];
  await page.route('**/volume-proposals', async (route) => {
    requestBodies.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        options: [
          { index: 1, title: '全一卷', summary: '开局到收束。', chapterCount: 30 },
          { index: 2, title: '方案乙', summary: '弧线乙。', chapterCount: 24 },
          { index: 3, title: '方案丙', summary: '弧线丙。', chapterCount: 28 },
        ],
        model: 'mock',
      }),
    });
  });

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    await page.getByRole('button', { name: 'AI 生成卷纲' }).click();
    const dialog = page.locator('.modal-panel');
    // 规划提示行可见 + checkbox 已预勾选
    await expect(dialog.getByText(/按全书规划（共 1 卷），这是最后一卷/)).toBeVisible();
    const checkbox = dialog.getByText('这是大结局卷');
    await expect(checkbox).toBeVisible();
    const input = page.locator('.modal-panel input[type=checkbox]');
    await expect(input).toBeChecked();
    // 直接点生成（不手动勾选）→ isFinal:true
    await dialog.getByRole('button', { name: '生成方案' }).click();
    await expect(dialog.getByText('全一卷（建议约 30 章）')).toBeVisible();
    expect(requestBodies.length).toBe(1);
    expect(JSON.parse(requestBodies[0]).isFinal).toBe(true);
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.dispose();
  }
});

test('卷方案两段式：挂载不自动请求、hint 传递与保留、重新生成、采纳建卷（#145）', async ({ page }) => {
  const ctx = await api();
  const book = await (await ctx.post('/api/books', { data: { title: 'e2e两段式书' } })).json();

  // 拦截 volume-proposals 并 mock 成功响应（e2e 无 LLM，route 拦截即可测成功路径）
  const requestBodies: string[] = [];
  await page.route('**/volume-proposals', async (route) => {
    requestBodies.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        options: [
          { index: 1, title: '方案甲', summary: '弧线甲。', chapterCount: 20 },
          { index: 2, title: '方案乙', summary: '弧线乙。', chapterCount: 24 },
          { index: 3, title: '方案丙', summary: '弧线丙。', chapterCount: 28 },
        ],
        model: 'mock',
      }),
    });
  });

  try {
    await page.goto(`/#/books/${book.id}/outline`);
    await page.getByRole('button', { name: 'AI 生成卷纲' }).click();
    const dialog = page.locator('.modal-panel');

    // 挂载不自动请求：输入段可见且请求数为 0
    await expect(dialog.getByRole('button', { name: '生成方案' })).toBeVisible();
    expect(requestBodies.length).toBe(0);

    // 填 hint + 勾选大结局（#147，checkbox 仅输入段渲染）→ 生成 → 请求体含 hint 与 isFinal:true
    await dialog.getByLabel(/对卷方向的附加要求/).fill('引入反派势力');
    await dialog.getByText('这是大结局卷').check();
    await dialog.getByRole('button', { name: '生成方案' }).click();
    await expect(dialog.getByText('方案甲（建议约 20 章）')).toBeVisible();
    expect(requestBodies.length).toBe(1);
    expect(requestBodies[0]).toContain('引入反派势力');
    expect(requestBodies[0]).toContain('"isFinal":true');

    // 重新生成 → 回输入段且 hint 保留；取消勾选再生成 → isFinal:false
    await dialog.getByRole('button', { name: '重新生成' }).click();
    await expect(dialog.getByLabel(/对卷方向的附加要求/)).toHaveValue('引入反派势力');
    await expect(dialog.getByText('这是大结局卷')).toBeVisible();
    await dialog.getByText('这是大结局卷').uncheck();
    await dialog.getByRole('button', { name: '生成方案' }).click();
    await expect(dialog.getByText('方案甲（建议约 20 章）')).toBeVisible();
    expect(requestBodies.length).toBe(2);
    expect(requestBodies[1]).toContain('引入反派势力');
    expect(requestBodies[1]).toContain('"isFinal":false');

    // 采纳 → 走真实建卷接口，卷出现在树里
    await dialog.getByRole('radio').first().check();
    await dialog.getByRole('button', { name: /采纳建卷/ }).click();
    await expect(page.getByRole('heading', { name: /卷纲（1）/ })).toBeVisible();
    await expect(page.getByText('方案甲')).toBeVisible();
  } finally {
    await ctx.delete(`/api/books/${book.id}`);
    await ctx.dispose();
  }
});

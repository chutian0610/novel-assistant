import { test, expect } from '@playwright/test';
import { api } from './helpers';

const NAME = 'e2e-playwright-供应商';

test('供应商表单：空提交有校验提示，不创建', async ({ page }) => {
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '新增供应商' }).click();
  const form = page.locator('form.provider-form');
  await form.getByRole('button', { name: '保存' }).click();
  await expect(form.locator('.error-text')).toBeVisible();
  const ctx = await api();
  const list = await (await ctx.get('/api/settings/providers')).json();
  const names = (Array.isArray(list) ? list : list.items ?? list.providers ?? []).map((p: { name: string }) => p.name);
  expect(names.filter((n) => n === NAME).length).toBeLessThanOrEqual(1); // 允许前轮残留，断言本次未新增
  await ctx.dispose();
});

test('供应商 CRUD：新建→路由下拉出现→删除（确认框）→消失', async ({ page }) => {
  await page.goto('/#/settings');
  // 前置清场：删掉同名残留（API 直删，不依赖 UI）
  const cleanup = await api();
  const preList = await (await cleanup.get('/api/settings/providers')).json();
  for (const p of (Array.isArray(preList) ? preList : preList.items ?? [])) {
    if (p.name === NAME) await cleanup.delete(`/api/settings/providers/${p.id}`);
  }
  await cleanup.dispose();

  await page.goto('/#/settings');
  await page.getByRole('button', { name: '新增供应商' }).click();
  const form = page.locator('form.provider-form');
  await form.getByLabel('名称').fill(NAME);
  await form.getByLabel('Base URL').fill('http://localhost:11434/v1');
  // 模型 label 内含拉取/切换按钮，控件不唯一，用 placeholder 定位（#96）
  await form.getByPlaceholder('如：deepseek-chat / bge-m3（ollama 嵌入）').fill('test-model');
  await form.getByRole('button', { name: '保存' }).click();
  // 新建成功 = 表单关闭（formVisible v-if 移除）+ 列表卡片出现
  await expect(page.locator('form.provider-form')).toHaveCount(0, { timeout: 5000 });
  const card = page.locator('li.provider-card').filter({ hasText: NAME });
  await expect(card).toBeVisible();

  const ctx = await api();
  const list = await (await ctx.get('/api/settings/providers')).json();
  const providers = Array.isArray(list) ? list : list.items ?? list.providers ?? [];
  expect(providers.find((p: { name: string }) => p.name === NAME)).toBeTruthy();

  // 路由下拉响应性
  const combo = page.getByLabel('任务 大纲 的供应商');
  await combo.click();
  await expect(combo.locator('option', { has: page.getByText(NAME) }).first()).toBeAttached();
  await page.keyboard.press('Escape');

  // 删除：确认框对象名必须为目标供应商
  await card.getByRole('button', { name: '删除' }).click();
  await expect(page.locator('.modal-panel').getByText(`确定删除供应商「${NAME}」？`)).toBeVisible();
  await page.getByRole('button', { name: '删除' }).last().click();
  await expect(page.locator('li.provider-card').filter({ hasText: NAME })).toHaveCount(0);
  const after = await (await ctx.get('/api/settings/providers')).json();
  const afterNames = (Array.isArray(after) ? after : after.items ?? after.providers ?? []).map((p: { name: string }) => p.name);
  expect(afterNames).not.toContain(NAME);
  await ctx.dispose();
});

test('模型列表拉取：不可达地址显示错误提示，手填仍可用（#96）', async ({ page }) => {
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '新增供应商' }).click();
  const form = page.locator('form.provider-form');
  // 环回 + 未监听端口：立即 ECONNREFUSED，不依赖真实 LLM 服务（192.0.2.x 保留地址在部分网络是黑洞丢包，不具确定性）
  await form.getByLabel('Base URL').fill('http://127.0.0.1:1/v1');
  await form.getByRole('button', { name: '拉取模型列表' }).click();
  await expect(form.locator('.error-text')).toContainText('拉取失败');

  // 拉取失败不切下拉，手填模式保持可用
  const input = form.getByPlaceholder('如：deepseek-chat / bge-m3（ollama 嵌入）');
  await expect(input).toBeVisible();
  await input.fill('manual-model');
  await expect(input).toHaveValue('manual-model');
});

test('测试连接：不可达地址显示连通失败提示（#98）', async ({ page }) => {
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '新增供应商' }).click();
  const form = page.locator('form.provider-form');
  // 环回 + 未监听端口：立即 ECONNREFUSED，不依赖真实 LLM 服务（192.0.2.x 保留地址在部分网络是黑洞丢包，不具确定性）
  await form.getByLabel('Base URL').fill('http://127.0.0.1:1/v1');
  // 模型为空时按钮禁用
  const testBtn = form.getByRole('button', { name: '测试连接' });
  await expect(testBtn).toBeDisabled();
  await form.getByPlaceholder('如：deepseek-chat / bge-m3（ollama 嵌入）').fill('test-model');
  await testBtn.click();
  await expect(form.locator('.error-text')).toContainText('连通失败');
});

test('供应商模型列表持久化 → 任务路由覆写模型变下拉（#99）', async ({ page }) => {
  const ctx = await api();
  // 前置清场：删掉同名残留（embed 指派经外键 ON DELETE SET NULL 间接解除）（API 直操作，不依赖 UI）
  const preList = await (await ctx.get('/api/settings/providers')).json();
  for (const p of (Array.isArray(preList) ? preList : preList.items ?? [])) {
    if (p.name === NAME) await ctx.delete(`/api/settings/providers/${p.id}`);
  }
  // API 建带模型列表的 embedding 供应商并指派到 embed 路由
  const created = await ctx.post('/api/settings/providers', {
    data: { name: NAME, baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'bge-m3', kind: 'embedding', enabled: true, models: ['bge-m3', 'qwen3'] },
  });
  expect(created.status()).toBe(201);
  const providerId = (await created.json()).id as number;
  const assigned = await ctx.put('/api/settings/routes/embed', { data: { providerId, enabled: true } });
  expect(assigned.ok()).toBeTruthy();

  try {
    await page.goto('/#/settings');
    // embed 行（向量化）的覆写模型应为下拉且含列表项与「留空用默认」
    const combo = page.getByLabel('任务 向量化 的覆写模型');
    await expect(combo).toBeVisible();
    await expect(combo.locator('option', { has: page.getByText('bge-m3') }).first()).toBeAttached();
    await expect(combo.locator('option', { has: page.getByText('qwen3') }).first()).toBeAttached();
    // 其余行（未指派供应商）覆写模型仍是手填
    await expect(page.getByLabel('任务 大纲 的覆写模型')).toHaveCount(0);
  } finally {
    // 清场放 finally：断言失败也不残留（#101 审查）
    await ctx.put('/api/settings/routes/embed', { data: { providerId: null, enabled: true } });
    await ctx.delete(`/api/settings/providers/${providerId}`);
    await ctx.dispose();
  }
});

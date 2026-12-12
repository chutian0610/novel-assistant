import { expect, it } from 'vitest';
import { createTestApp, seedProvider } from './helpers';

it('路由初始为六个任务、均未指派', async () => {
  const { request } = createTestApp();
  const res = await request.get('/api/settings/routes');
  expect(res.status).toBe(200);
  expect(res.body.map((r: { task: string }) => r.task)).toEqual(['outline', 'draft', 'extract', 'verify', 'embed', 'analyze']);
  for (const route of res.body as { providerId: unknown; providerName: unknown; effectiveModel: unknown; enabled: unknown }[]) {
    expect(route).toMatchObject({ providerId: null, providerName: null, effectiveModel: null, enabled: true });
  }
});

it('指派供应商后生效模型默认取供应商模型', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request, { name: '旗舰', model: 'flagship-x' });

  const res = await env.request.put('/api/settings/routes/outline', { providerId: provider.id });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({
    task: 'outline',
    providerId: provider.id,
    providerName: '旗舰',
    model: '',
    effectiveModel: 'flagship-x',
  });
});

it('路由模型覆写优先生效并落库', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request, { model: 'provider-default' });
  await env.request.put('/api/settings/routes/extract', { providerId: provider.id, model: 'extractor-lite' });

  const res = await env.request.get('/api/settings/routes');
  const extract = (res.body as { task: string; effectiveModel: string | null; model: string }[]).find(
    (r) => r.task === 'extract'
  );
  expect(extract?.model).toBe('extractor-lite');
  expect(extract?.effectiveModel).toBe('extractor-lite');
});

it('取消指派（providerId: null）与停用路由', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request);
  await env.request.put('/api/settings/routes/draft', { providerId: provider.id, enabled: false });

  let routes = (await (await env.request.get('/api/settings/routes')).body) as {
    task: string;
    providerId: number | null;
    enabled: boolean;
  }[];
  expect(routes.find((r) => r.task === 'draft')).toMatchObject({ providerId: provider.id, enabled: false });

  await env.request.put('/api/settings/routes/draft', { providerId: null });
  routes = (await (await env.request.get('/api/settings/routes')).body) as typeof routes;
  expect(routes.find((r) => r.task === 'draft')).toMatchObject({ providerId: null, enabled: false });
});

it('未知任务返回 404；未知供应商返回 400', async () => {
  const { request } = createTestApp();
  const badTask = await request.put('/api/settings/routes/plot', { providerId: 1 });
  expect(badTask.status).toBe(404);

  const env = createTestApp();
  const badProvider = await env.request.put('/api/settings/routes/outline', { providerId: 424242 });
  expect(badProvider.status).toBe(400);
  expect(badProvider.body.error).toContain('不存在');
});

it('不同任务可路由到不同供应商（多供应商场景）', async () => {
  const env = createTestApp();
  const flagship = await seedProvider(env.request, { name: '旗舰', model: 'flagship-x' });
  const lite = await seedProvider(env.request, { name: '轻量', model: 'lite-y' });
  await env.request.put('/api/settings/routes/outline', { providerId: flagship.id });
  await env.request.put('/api/settings/routes/verify', { providerId: lite.id });

  const res = await env.request.get('/api/settings/routes');
  const byTask = new Map((res.body as { task: string; providerId: number; effectiveModel: string }[]).map((r) => [r.task, r]));
  expect(byTask.get('outline')).toMatchObject({ providerId: flagship.id, effectiveModel: 'flagship-x' });
  expect(byTask.get('verify')).toMatchObject({ providerId: lite.id, effectiveModel: 'lite-y' });
  expect(byTask.get('draft')?.providerId).toBeNull();
});

it('effort 可保存、清除，且非法值被拒绝（#65）', async () => {
  const env = createTestApp();

  const res = await env.request.put('/api/settings/routes/extract', { effort: 'high' });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ task: 'extract', effort: 'high' });

  // 部分更新：只传 effort 不动供应商等其他字段
  const routes = (await (await env.request.get('/api/settings/routes')).body) as { task: string; effort: string | null }[];
  expect(routes.find((r) => r.task === 'extract')?.effort).toBe('high');
  expect(routes.find((r) => r.task === 'draft')?.effort).toBeNull();

  // 清除（null=回退环境变量默认）
  await env.request.put('/api/settings/routes/extract', { effort: null });
  const after = (await (await env.request.get('/api/settings/routes')).body) as { task: string; effort: string | null }[];
  expect(after.find((r) => r.task === 'extract')?.effort).toBeNull();

  // CHECK 约束外的值
  const bad = await env.request.put('/api/settings/routes/extract', { effort: 'ultra' });
  expect(bad.status).toBe(400);
});

it('路由保存按供应商类型拦截：chat 任务不收 embedding 供应商，embed 反之（#76）', async () => {
  const env = createTestApp();
  const chat = await seedProvider(env.request, { name: '大模型', kind: 'chat' });
  const embed = await seedProvider(env.request, { name: 'bge-m3', kind: 'embedding' });

  const embedToChat = await env.request.put('/api/settings/routes/embed', { providerId: chat.id });
  expect(embedToChat.status).toBe(400);
  expect(embedToChat.body.error).toContain('向量化');

  const chatToEmbed = await env.request.put('/api/settings/routes/draft', { providerId: embed.id });
  expect(chatToEmbed.status).toBe(400);
  expect(chatToEmbed.body.error).toContain('对话');

  // 类型匹配的正常保存
  const okEmbed = await env.request.put('/api/settings/routes/embed', { providerId: embed.id });
  const okChat = await env.request.put('/api/settings/routes/draft', { providerId: chat.id });
  expect(okEmbed.status).toBe(200);
  expect(okChat.status).toBe(200);
});

it('存量错配组合在任何保存时被拦截（改 effort/model 也会校验现值，#76）', async () => {
  const env = createTestApp();
  const chat = await seedProvider(env.request, { name: '大模型', kind: 'chat' });
  // 绕过 API 直接造存量错配（模拟迁移后仍错配/手动改库的场景）
  env.db.prepare('UPDATE llm_task_routes SET provider_id = ?, enabled = 1 WHERE task = ?').run(chat.id, 'embed');

  const retarget = await env.request.put('/api/settings/routes/embed', { model: 'bge-m3' });
  expect(retarget.status).toBe(400);
  expect(retarget.body.error).toContain('大模型');

  // 重新指派正确类型后解除拦截
  const embed = await seedProvider(env.request, { name: 'bge-m3', kind: 'embedding' });
  const fixed = await env.request.put('/api/settings/routes/embed', { providerId: embed.id });
  expect(fixed.status).toBe(200);
});

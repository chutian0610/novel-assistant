import { expect, it } from 'vitest';
import { pickModelIds } from '../src/llm/openai';
import { createTestApp, seedProvider } from './helpers';

const VALID = {
  name: '主力',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-abc',
  model: 'model-a',
};

it('供应商初始列表为空', async () => {
  const { request } = createTestApp();
  const res = await request.get('/api/settings/providers');
  expect(res.status).toBe(200);
  expect(res.body).toEqual([]);
});

it('创建供应商并落库（真实 SQLite 断言）', async () => {
  const { db, request } = createTestApp();
  const res = await request.post('/api/settings/providers', { ...VALID, enabled: true });

  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({
    id: expect.any(Number),
    name: '主力',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-abc',
    model: 'model-a',
    enabled: true,
  });

  const row = db.prepare('SELECT * FROM llm_providers WHERE id = ?').get(res.body.id) as Record<string, unknown>;
  expect(row).toMatchObject({ name: '主力', base_url: 'https://api.example.com/v1', api_key: 'sk-abc', enabled: 1 });
  expect(row.created_at).toBeTypeOf('string');
});

it('缺少必填字段或 Base URL 非法时返回 400', async () => {
  const { request } = createTestApp();
  const missing = await request.post('/api/settings/providers', { name: '缺字段' });
  expect(missing.status).toBe(400);

  const badUrl = await request.post('/api/settings/providers', {
    ...VALID,
    name: '坏地址',
    baseUrl: 'ftp://x.example.com',
  });
  expect(badUrl.status).toBe(400);
  expect(badUrl.body.error).toContain('Base URL');
});

it('kind 默认 chat，显式 embedding 落库；非法值 400（#76）', async () => {
  const env = createTestApp();

  const chat = await seedProvider(env.request, { name: '大模型' });
  expect(chat.kind).toBe('chat');

  const embed = await seedProvider(env.request, { name: 'bge-m3', model: 'bge-m3', kind: 'embedding' });
  expect(embed.kind).toBe('embedding');
  const row = env.db.prepare('SELECT kind FROM llm_providers WHERE id = ?').get(embed.id) as { kind: string };
  expect(row.kind).toBe('embedding');

  const bad = await env.request.post('/api/settings/providers', { ...VALID, name: '坏类型', kind: 'audio' });
  expect(bad.status).toBe(400);
});

it('PATCH 可改 kind（#76）', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request, { name: '转型' });
  const res = await env.request.patch(`/api/settings/providers/${provider.id}`, { kind: 'embedding' });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ kind: 'embedding', name: '转型' });
});

it('重名供应商返回 409', async () => {
  const { request } = createTestApp();
  await seedProvider(request, { name: '同名' });
  const res = await request.post('/api/settings/providers', { ...VALID, name: '同名' });
  expect(res.status).toBe(409);
  expect(res.body.error).toContain('同名');
});

it('PATCH 更新部分字段并刷新 updated_at', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request);
  const before = provider.updatedAt;

  const res = await env.request.patch(`/api/settings/providers/${provider.id}`, {
    model: 'model-new',
    enabled: false,
  });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({
    model: 'model-new',
    enabled: false,
    name: '测试供应商',
    baseUrl: provider.baseUrl,
  });

  const row = env.db.prepare('SELECT * FROM llm_providers WHERE id = ?').get(provider.id) as Record<string, unknown>;
  expect(row.enabled).toBe(0);
  expect(String(row.updated_at) >= before).toBe(true);
});

it('PATCH 改名为已有名称返回 409', async () => {
  const env = createTestApp();
  const first = await seedProvider(env.request, { name: '甲' });
  const second = await seedProvider(env.request, { name: '乙' });
  const res = await env.request.patch(`/api/settings/providers/${second.id}`, { name: first.name });
  expect(res.status).toBe(409);
});

it('PATCH / DELETE 不存在的供应商返回 404；非法 id 返回 400', async () => {
  const { request } = createTestApp();
  expect((await request.patch('/api/settings/providers/999', { model: 'x' })).status).toBe(404);
  expect((await request.delete('/api/settings/providers/999')).status).toBe(404);
  expect((await request.patch('/api/settings/providers/abc', { model: 'x' })).status).toBe(400);
});

it('DELETE 删除供应商；引用它的路由被自动置空', async () => {
  const env = createTestApp();
  const provider = await seedProvider(env.request, { name: '被引用' });
  const assigned = await env.request.put('/api/settings/routes/outline', { providerId: provider.id });
  expect(assigned.status).toBe(200);

  const del = await env.request.delete(`/api/settings/providers/${provider.id}`);
  expect(del.status).toBe(204);
  expect(env.db.prepare('SELECT id FROM llm_providers WHERE id = ?').get(provider.id)).toBeUndefined();

  const routes = await env.request.get('/api/settings/routes');
  const outline = (routes.body as { task: string; providerId: number | null }[]).find((r) => r.task === 'outline');
  expect(outline?.providerId).toBeNull();
});

// ---------- 模型列表拉取（#96 供应商模型下拉） ----------

it('provider-models 缺 baseUrl 或 URL 非法返回 400', async () => {
  const { request } = createTestApp();
  const missing = await request.post('/api/settings/provider-models', {});
  expect(missing.status).toBe(400);

  const badUrl = await request.post('/api/settings/provider-models', { baseUrl: 'ftp://x.example.com' });
  expect(badUrl.status).toBe(400);
  expect(badUrl.body.error).toContain('Base URL');
});

it('provider-models 上游不可达返回 502 且带可读原因', async () => {
  const { request } = createTestApp();
  // 保留地址（RFC 5737 测试网段）+ 关闭端口，连接必然拒绝；不 mock 外部服务（测试范式）
  const res = await request.post('/api/settings/provider-models', { baseUrl: 'http://192.0.2.1:1/v1' });
  expect(res.status).toBe(502);
  expect(res.body.error).toContain('无法连接模型列表服务');
});

it('pickModelIds：标准响应解析 + 去重保序；条目缺 id 返回 null', () => {
  expect(pickModelIds({ data: [{ id: 'bge-m3' }, { id: 'qwen3' }, { id: 'bge-m3' }] })).toEqual(['bge-m3', 'qwen3']);
  expect(pickModelIds({ data: [{ id: 'ok' }, { nope: true }] })).toBeNull();
  expect(pickModelIds({ data: [{ id: '' }] })).toBeNull();
  expect(pickModelIds({ data: 'nope' })).toBeNull();
  expect(pickModelIds(null)).toBeNull();
});

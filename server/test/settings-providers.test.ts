import { expect, it } from 'vitest';
import type { AddressInfo, IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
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

/** 测试内起 canned 上游服务（真 HTTP，非 mock——测试范式）：响应状态码/体由用例指定 */
async function startCannedUpstream(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

it('provider-models 缺 baseUrl 或 URL 非法返回 400', async () => {
  const { request } = createTestApp();
  const missing = await request.post('/api/settings/provider-models', {});
  expect(missing.status).toBe(400);

  const badUrl = await request.post('/api/settings/provider-models', { baseUrl: 'ftp://x.example.com' });
  expect(badUrl.status).toBe(400);
  expect(badUrl.body.error).toContain('Base URL');
});

it('provider-models 200 成功路径：去重保序返回模型列表', async () => {
  const { request } = createTestApp();
  const upstream = await startCannedUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'bge-m3' }, { id: 'qwen3' }, { id: 'bge-m3' }] }));
  });
  try {
    const res = await request.post('/api/settings/provider-models', { baseUrl: upstream.url });
    expect(res.status).toBe(200);
    expect(res.body.models).toEqual(['bge-m3', 'qwen3']);
  } finally {
    await upstream.close();
  }
});

it('provider-models 上游各异常形态均映射 502 且带可读原因', async () => {
  const { request } = createTestApp();

  const cases: { name: string; status?: number; body: string; expect: string }[] = [
    { name: '空列表', status: 200, body: JSON.stringify({ data: [] }), expect: '未返回任何模型' },
    { name: '缺 data', status: 200, body: JSON.stringify({ object: 'list' }), expect: '缺少 data[].id' },
    { name: '条目缺 id', status: 200, body: JSON.stringify({ data: [{ id: 'ok' }, { nope: true }] }), expect: '缺少 data[].id' },
    { name: '非 JSON', status: 200, body: '<html>gateway error</html>', expect: '无法解析的 JSON' },
    { name: '上游 5xx', status: 500, body: 'internal error', expect: 'HTTP 500' },
  ];
  for (const tc of cases) {
    const upstream = await startCannedUpstream((_req, res) => {
      res.writeHead(tc.status ?? 200, { 'content-type': 'application/json' });
      res.end(tc.body);
    });
    try {
      const res = await request.post('/api/settings/provider-models', { baseUrl: upstream.url });
      expect(res.status, tc.name).toBe(502);
      expect(res.body.error, tc.name).toContain(tc.expect);
    } finally {
      await upstream.close();
    }
  }
});

it('provider-models 上游不可达返回 502 且带可读原因', async () => {
  const { request } = createTestApp();
  // 环回 + 未监听端口：所有 fetch 实现下都立即 ECONNREFUSED（192.0.2.x 保留地址在部分网络是黑洞丢包，不具确定性）；不 mock 外部服务（测试范式）
  const res = await request.post('/api/settings/provider-models', { baseUrl: 'http://127.0.0.1:1/v1' });
  expect(res.status).toBe(502);
  expect(res.body.error).toContain('无法连接模型列表服务');
});

// ---------- 供应商级连通检测（#98） ----------

it('provider-test 缺模型 / 非法 kind / 非法 URL 返回 400', async () => {
  const { request } = createTestApp();
  const missingModel = await request.post('/api/settings/provider-test', {
    baseUrl: 'http://api.example.com/v1',
    kind: 'chat',
  });
  expect(missingModel.status).toBe(400);

  const badKind = await request.post('/api/settings/provider-test', {
    baseUrl: 'http://api.example.com/v1',
    model: 'm',
    kind: 'embeddingx',
  });
  expect(badKind.status).toBe(400);

  const badUrl = await request.post('/api/settings/provider-test', { baseUrl: 'ftp://x', model: 'm', kind: 'chat' });
  expect(badUrl.status).toBe(400);
  expect(badUrl.body.error).toContain('Base URL');
});

it('provider-test 上游不可达：200 + ok:false + 可读原因（chat 探针）', async () => {
  const { request } = createTestApp();
  // 环回 + 未监听端口：所有 fetch 实现下都立即 ECONNREFUSED（确定性）
  const res = await request.post('/api/settings/provider-test', {
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'm',
    kind: 'chat',
  });
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(false);
  expect(res.body.error).toContain('无法连接 LLM 服务');
});

it('provider-test chat 探针成功：ok:true + 延迟', async () => {
  const { request } = createTestApp();
  const upstream = await startCannedUpstream((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }], model: 'm1' }));
  });
  try {
    const res = await request.post('/api/settings/provider-test', {
      baseUrl: upstream.url,
      model: 'm1',
      kind: 'chat',
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(res.body.model).toBe('m1');
  } finally {
    await upstream.close();
  }
});

it('provider-test embedding 探针成功 + 鉴权失败均如实上报', async () => {
  const { request } = createTestApp();
  const upstream = await startCannedUpstream((req, res) => {
    if (req.url?.endsWith('/embeddings')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }], model: 'e1' }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad key' }));
  });
  try {
    const okRes = await request.post('/api/settings/provider-test', {
      baseUrl: upstream.url,
      model: 'e1',
      kind: 'embedding',
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);

    const badRes = await request.post('/api/settings/provider-test', {
      baseUrl: upstream.url,
      model: 'm1',
      kind: 'chat',
    });
    expect(badRes.status).toBe(200);
    expect(badRes.body.ok).toBe(false);
    expect(badRes.body.error).toContain('HTTP 401');
  } finally {
    await upstream.close();
  }
});

// ---------- 供应商持久化模型列表（#99） ----------

it('POST 带 models 落库、GET 返回解析数组', async () => {
  const { db, request } = createTestApp();
  const res = await request.post('/api/settings/providers', {
    ...VALID,
    name: '带列表',
    models: ['bge-m3', 'qwen3', 'bge-m3'],
  });
  expect(res.status).toBe(201);
  // 保存路径原样往返（去重只发生在拉取端 pickModelIds，不在保存时）
  expect(res.body.models).toEqual(['bge-m3', 'qwen3', 'bge-m3']);

  const row = db.prepare('SELECT models_json FROM llm_providers WHERE id = ?').get(res.body.id) as { models_json: string };
  expect(row.models_json).toBe(JSON.stringify(['bge-m3', 'qwen3', 'bge-m3']));

  const list = await request.get('/api/settings/providers');
  expect(list.body.find((p: { id: number }) => p.id === res.body.id).models).toEqual(['bge-m3', 'qwen3', 'bge-m3']);
});

it('POST 不带 models 落空列表；PATCH 不传 models 保留库中值，传则覆盖', async () => {
  const { request } = createTestApp();
  const created = await request.post('/api/settings/providers', { ...VALID, name: '默认空' });
  expect(created.body.models).toEqual([]);

  const seeded = await request.post('/api/settings/providers', { ...VALID, name: '有列表', models: ['a', 'b'] });
  expect(seeded.status).toBe(201);

  const keep = await request.patch(`/api/settings/providers/${seeded.body.id}`, { name: '改名' });
  expect(keep.status).toBe(200);
  expect(keep.body.models).toEqual(['a', 'b']);

  const overwrite = await request.patch(`/api/settings/providers/${seeded.body.id}`, { models: ['c'] });
  expect(overwrite.body.models).toEqual(['c']);
});

it('models 非法形态返回 400（非数组 / 空 / 超长项 / 超限条数）', async () => {
  const { request } = createTestApp();
  const bad = await request.post('/api/settings/providers', { ...VALID, name: '坏列表', models: 'nope' });
  expect(bad.status).toBe(400);

  const emptyItem = await request.post('/api/settings/providers', { ...VALID, name: '空项', models: ['ok', '  '] });
  expect(emptyItem.status).toBe(400);

  const tooLong = await request.post('/api/settings/providers', { ...VALID, name: '超长项', models: ['x'.repeat(201)] });
  expect(tooLong.status).toBe(400);

  const tooMany = await request.post('/api/settings/providers', {
    ...VALID,
    name: '超限',
    models: Array.from({ length: 201 }, (_, i) => `m${i}`),
  });
  expect(tooMany.status).toBe(400);
});

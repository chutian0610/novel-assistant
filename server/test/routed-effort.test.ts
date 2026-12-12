import { describe, expect, it, vi, beforeEach } from 'vitest';
import { openDatabase } from '../src/db/open';
import { createRoutedProvider } from '../src/llm/routed';
import type { ChatRequest } from '../src/llm/types';

// mock 网络出口，捕获透传的请求体字段
const chatCompletion = vi.hoisted(() => vi.fn());
vi.mock('../src/llm/openai', () => ({
  chatCompletion,
  embedCompletion: vi.fn(),
}));

function setup() {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO llm_providers (name, base_url, api_key, model, enabled) VALUES ('p', 'http://x/v1', '', 'm', 1)").run();
  for (const task of ['outline', 'draft', 'extract', 'verify', 'analyze']) {
    db.prepare('UPDATE llm_task_routes SET provider_id = 1, enabled = 1 WHERE task = ?').run(task);
  }
  return { db, provider: createRoutedProvider(db) };
}

describe('结构化任务注入 reasoning_effort（V4 effort 接入）', () => {
  beforeEach(() => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: '{}', model: 'm' });
  });

  it.each(['extract', 'verify', 'analyze'] as const)('%s：自动注入 reasoning_effort=low', async (task) => {
    const { db, provider } = setup();
    const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }] };
    await provider.complete(task, req);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBe('low');
    void db;
  });

  it('draft/outline（创意任务）不注入——保持网关默认', async () => {
    const { provider } = setup();
    const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }] };
    await provider.complete('draft', req);
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBeUndefined();
  });

  it('调用点显式指定的 effort 优先于任务默认', async () => {
    const { provider } = setup();
    const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }], reasoningEffort: 'high' };
    await provider.complete('extract', req);
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBe('high');
  });

});

describe('路由行 effort 覆写（#65 设置页调整思考力度）', () => {
  beforeEach(() => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: '{}', model: 'm' });
  });

  it.each(['extract', 'verify', 'analyze'] as const)('%s：路由覆写优先于环境变量默认', async (task) => {
    const { db, provider } = setup();
    db.prepare('UPDATE llm_task_routes SET effort = ? WHERE task = ?').run('high', task);
    await provider.complete(task, { messages: [{ role: 'user', content: 'x' }] });
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBe('high');
    void db;
  });

  it('创意任务 draft/outline 配置后同样注入', async () => {
    const { db, provider } = setup();
    for (const [task, effort] of [['draft', 'low'], ['outline', 'medium']] as const) {
      chatCompletion.mockClear();
      db.prepare('UPDATE llm_task_routes SET effort = ? WHERE task = ?').run(effort, task);
      await provider.complete(task, { messages: [{ role: 'user', content: 'x' }] });
      const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
      expect(passed.reasoningEffort).toBe(effort);
    }
    void db;
  });

  it('路由 effort 置 null 回退环境变量任务默认', async () => {
    const { db, provider } = setup();
    db.prepare('UPDATE llm_task_routes SET effort = ? WHERE task = ?').run('high', 'extract');
    db.prepare('UPDATE llm_task_routes SET effort = NULL WHERE task = ?').run('extract');
    await provider.complete('extract', { messages: [{ role: 'user', content: 'x' }] });
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBe('low');
    void db;
  });

  it('路由 effort 置 null 的创意任务仍不注入', async () => {
    const { db, provider } = setup();
    db.prepare('UPDATE llm_task_routes SET effort = ? WHERE task = ?').run('high', 'draft');
    db.prepare('UPDATE llm_task_routes SET effort = NULL WHERE task = ?').run('draft');
    await provider.complete('draft', { messages: [{ role: 'user', content: 'x' }] });
    const passed = chatCompletion.mock.calls[0][1] as ChatRequest;
    expect(passed.reasoningEffort).toBeUndefined();
    void db;
  });

});

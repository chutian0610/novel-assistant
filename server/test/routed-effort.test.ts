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

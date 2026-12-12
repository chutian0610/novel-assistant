import { expect, it } from 'vitest';
import { runExtraction } from '../src/references/extract';
import {
  LLMError,
  type ChatRequest,
  type ChatResult,
  type EmbedRequest,
  type EmbedResult,
  type LLMProvider,
  type TaskType,
} from '../src/llm/types';
import { configureRoute, createTestApp, extractResult, seedReference } from './helpers';

const SKELETON_PAYLOAD = {
  pacingCurve: '黄金三章开局，随后放缓',
  volumeStructure: '四卷：宗门/游历/夺嫡/终战',
  archetypes: '隐忍主角+严厉师尊',
};

/** 逐章抽取成功响应的通用产出 */
function okResult(): ChatResult {
  return extractResult([{ type: 'setting', title: '素材', content: '内容', payload: { category: '势力' } }]);
}

/** 可观测 in-flight 的 LLM 假实现：20ms 延迟制造并发窗口；hit(标题) 命中时抛错模拟失败 */
function makeTrackingLLM(failWhen?: (prompt: string) => boolean): { llm: LLMProvider; maxInFlight: () => number } {
  let inFlight = 0;
  let peak = 0;
  const llm: LLMProvider = {
    async complete(_task: TaskType, req: ChatRequest): Promise<ChatResult> {
      const prompt = req.messages.map((m) => m.content).join('\n');
      if (failWhen?.(prompt)) throw new LLMError('模拟供应商超时');
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return okResult();
    },
    async embed(_req: EmbedRequest): Promise<EmbedResult> {
      throw new Error('抽取流程不应调用 embed');
    },
  };
  return { llm, maxInFlight: () => peak };
}

it('超长章正文截取前 4000 字进 prompt 并如实标注；短章全文进入（#77）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [
    { title: '第一章 长章', content: '甲'.repeat(4000) + '九尾彩蛋' },
    { title: '第二章 短章', content: '短章正文。' },
  ]);
  env.llm.script.respondSequence = { extract: [extractResult([]), extractResult([])] };

  const run = await env.request.post(`/api/references/${reference.id}/extract`, { limit: 2 });
  expect(run.status).toBe(200);
  expect(run.body.failed).toEqual([]);
  expect(env.llm.calls).toHaveLength(2);

  const longPrompt = env.llm.calls[0]!.req.messages.map((m) => m.content).join('\n');
  expect(longPrompt).toContain('共 4004 字，已截取前 4000 字');
  expect(longPrompt).not.toContain('九尾彩蛋');

  const shortPrompt = env.llm.calls[1]!.req.messages.map((m) => m.content).join('\n');
  expect(shortPrompt).toContain('短章正文。');
  expect(shortPrompt).not.toContain('已截取');
});

it('批内受限并发：多章同时 in-flight，processed 按章序返回（#77）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [
    { title: '第一章 甲', content: '甲。' },
    { title: '第二章 乙', content: '乙。' },
    { title: '第三章 丙', content: '丙。' },
  ]);
  const { llm, maxInFlight } = makeTrackingLLM();

  const run = await runExtraction(env.db, llm, reference.id, { limit: 3 });
  expect(run.failed).toEqual([]);
  expect(run.remaining).toBe(0);
  expect(maxInFlight()).toBe(3); // 并发度 3，三章同时在途（串行实现恒为 1）
  expect(run.processed.map((p) => p.chapterTitle)).toEqual(['第一章 甲', '第二章 乙', '第三章 丙']);
});

it('并发下单章失败不拖累其余章：失败章保持 pending，processed 按章序（#77）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [
    { title: '第一章 甲', content: '甲。' },
    { title: '第二章 乙', content: '乙。' },
    { title: '第三章 丙', content: '丙。' },
  ]);
  const { llm } = makeTrackingLLM((prompt) => prompt.includes('第二章'));

  const run = await runExtraction(env.db, llm, reference.id, { limit: 3 });
  expect(run.processed.map((p) => p.chapterTitle)).toEqual(['第一章 甲', '第三章 丙']);
  expect(run.failed).toEqual([
    { chapterId: run.failed[0]!.chapterId, chapterTitle: '第二章 乙', error: expect.stringContaining('超时') },
  ]);
  expect(run.remaining).toBe(1);

  const detail = (await env.request.get(`/api/references/${reference.id}`)).body;
  expect(detail.chapters.map((c: { extractStatus: string }) => c.extractStatus)).toEqual(['done', 'pending', 'done']);
});

it('超长书骨骼：全书均匀采样（含首尾章），scope 如实标注（#77）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const chapters = Array.from({ length: 200 }, (_, i) => ({ title: `第${i + 1}章 章${i + 1}`, content: '情节推进。'.repeat(20) }));
  const reference = await seedReference(env.request, chapters);
  env.llm.script.respondSequence = {
    extract: [extractResult([{ type: 'skeleton', title: '全书骨骼', content: '结构。', payload: SKELETON_PAYLOAD }])],
  };

  const res = await env.request.post(`/api/references/${reference.id}/extract-skeleton`, {});
  expect(res.status).toBe(201);

  const prompt = env.llm.calls[0]!.req.messages.map((m) => m.content).join('\n');
  expect(prompt).toContain('全书 200 章均匀采样 60 章');
  expect(prompt).toContain('第1章'); // 首章
  expect(prompt).toContain('第200章'); // 尾章——头部截取时代完全不可见
  expect(prompt).not.toContain('第3章'); // 未采样点不出现（等距步长 >3）
});

it('恰为 60 章时不采样，scope 保持全书口径（#77）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const chapters = Array.from({ length: 60 }, (_, i) => ({ title: `第${i + 1}章 章${i + 1}`, content: '情节推进。' }));
  const reference = await seedReference(env.request, chapters);
  env.llm.script.respondSequence = {
    extract: [extractResult([{ type: 'skeleton', title: '全书骨骼', content: '结构。', payload: SKELETON_PAYLOAD }])],
  };

  const res = await env.request.post(`/api/references/${reference.id}/extract-skeleton`, {});
  expect(res.status).toBe(201);

  const prompt = env.llm.calls[0]!.req.messages.map((m) => m.content).join('\n');
  expect(prompt).toContain('全书 60 章');
  expect(prompt).not.toContain('均匀采样');
  expect(prompt).toContain('第60章');
});

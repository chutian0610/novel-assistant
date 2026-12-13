import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import request from 'supertest';
import { afterEach } from 'vitest';
import { createApp } from '../src/app';
import { waitTaskSettled } from '../src/pipeline/batch-runner';
import { getChapter, getChapterId, getRun, listSnapshots } from '../src/pipeline/store';
import { openDatabase, type DB } from '../src/db/open';
import { FakeLLM } from '../src/llm/fake';
import type { LLMProvider } from '../src/llm/types';

const pending: { db: DB; dir: string }[] = [];

afterEach(() => {
  for (const { db, dir } of pending.splice(0)) {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export interface TestEnv {
  db: DB;
  llm: FakeLLM;
  request: {
    get(url: string): request.Test;
    post(url: string, body?: unknown): request.Test;
    patch(url: string, body?: unknown): request.Test;
    put(url: string, body?: unknown): request.Test;
    delete(url: string): request.Test;
    /** 发送原始请求体（非 JSON），用于上传接口 */
    postRaw(url: string, body: string | Buffer, contentType: string): request.Test;
  };
}

/**
 * 测试范式（spec）：从 HTTP API 打进（supertest）+ 真实 SQLite 临时库，
 * LLM 接缝注入 FakeLLM —— 除此之外不 mock 任何东西。
 */
export function createTestApp(llm: LLMProvider = new FakeLLM()): TestEnv {
  if (!(llm instanceof FakeLLM)) throw new Error('测试必须注入 FakeLLM');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-assistant-test-'));
  const db = openDatabase(path.join(dir, 'test.sqlite'));
  const app = createApp({ db, llm });
  const server = http.createServer(getRequestListener(app.fetch));
  pending.push({ db, dir });

  const agent = request(server);
  const withBody = (method: 'post' | 'patch' | 'put') => (url: string, body?: unknown) =>
    body === undefined ? agent[method](url) : agent[method](url).send(body);

  return {
    db,
    llm,
    request: {
      get: (url) => agent.get(url),
      post: withBody('post'),
      patch: withBody('patch'),
      put: withBody('put'),
      delete: (url) => agent.delete(url),
      postRaw: (url, body, contentType) => agent.post(url).set('content-type', contentType).send(body),
    },
  };
}

export interface TestProvider {
  id: number;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  kind: 'chat' | 'embedding';
  models: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 通过 API 预置一个供应商 */
export async function seedProvider(
  request: TestEnv['request'],
  overrides: Partial<Pick<TestProvider, 'name' | 'baseUrl' | 'apiKey' | 'model' | 'kind' | 'enabled'>> = {}
): Promise<TestProvider> {
  const res = await request.post('/api/settings/providers', {
    name: '测试供应商',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'test-model',
    kind: 'chat',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置供应商失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

import type { MaterialRecord, MaterialType } from '../src/materials/store';

/** 素材 JSON 形状与 server 的 MaterialRecord 同构，直接复用其类型 */
export type TestMaterial = MaterialRecord;

const MATERIAL_DEFAULTS: Record<MaterialType, { title: string; content: string; payload: Record<string, string> }> = {
  setting: {
    title: '玄天宗',
    content: '北境修真世界的头号宗门，掌门陆沉舟。',
    payload: { category: '势力' },
  },
  trope: {
    title: '开局即冲突',
    content: '主角开场便被卷入灭门之祸，无铺垫直接进入冲突。',
    payload: { structure: '危机前置，倒计时压迫' },
  },
  style: {
    title: '雪原行军',
    content: '风雪掠过旷野，他勒住缰绳，呼吸在寒气里凝成白霜。',
    payload: { rhythm: '短句为主，句长波动大' },
  },
  skeleton: {
    title: '废柴流书骨骼',
    content: '前三章连续小高潮，随后进入第一卷宗门线。',
    payload: {
      pacingCurve: '开局黄金三章，随后节奏放缓',
      volumeStructure: '第一卷宗门试炼，第二卷外出游历',
      archetypes: '隐忍型主角，严厉型师尊',
    },
  },
};

/** 通过 API 预置一条素材 */
export async function seedMaterial(
  request: TestEnv['request'],
  input: {
    type: MaterialType;
    title?: string;
    content?: string;
    payload?: Record<string, string>;
    tags?: string[];
    source?: { kind?: 'manual' | 'reference'; book?: string; chapter?: string };
  }
): Promise<TestMaterial> {
  const defaults = MATERIAL_DEFAULTS[input.type];
  const res = await request.post('/api/materials', {
    type: input.type,
    title: input.title ?? defaults.title,
    content: input.content ?? defaults.content,
    payload: input.payload ?? defaults.payload,
    tags: input.tags ?? ['测试'],
    source:
      input.source ??
      (input.type === 'setting'
        ? { kind: 'reference', book: '参考书甲', chapter: '第3章' }
        : { kind: 'manual' }),
  });
  if (res.status !== 201) throw new Error(`预置素材失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 书 JSON 形状与 server 的 BookRecord 同构，直接复用其类型 */
export type TestBook = import('../src/books/store').BookRecord;

/** 通过 API 预置一本书（书契约元数据：题材/基调/承诺） */
export async function seedBook(
  request: TestEnv['request'],
  overrides: Partial<Pick<TestBook, 'title' | 'genre' | 'tone' | 'promise' | 'targetChapterLength'>> = {}
): Promise<TestBook> {
  const res = await request.post('/api/books', {
    title: '北境玄天录',
    genre: '东方玄幻',
    tone: '热血爽文',
    promise: '主角稳步升级，无虐主，伏笔必回收',
    // 目标章长 300 → 字数容忍带 180~450：夹具正文（PASS_TEXT 运行时 225 字等）全部落带内，
    // 字数轮（#169）不在既有用例中触发；字数轮自身行为由超长夹具的专项用例覆盖
    targetChapterLength: 300,
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置书失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 书内素材条目 JSON 形状与 server 的 BookMaterialRecord 同构 */
export type TestBookMaterialItem = import('../src/books/store').BookMaterialRecord;

/** 通过 API 把素材引用进书 */
export async function seedBookMaterial(
  request: TestEnv['request'],
  bookId: number,
  materialId: number
): Promise<TestBookMaterialItem> {
  const res = await request.post(`/api/books/${bookId}/materials`, { materialId });
  if (res.status !== 201) throw new Error(`预置书内引用失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// ---- 拆书提取（T4）----

/** 参考书 JSON 形状与 server 的 ReferenceDetail 同构 */
export type TestReference = import('../src/references/store').ReferenceDetail;

export interface TestChapterInput {
  title: string;
  content: string;
}

/** 通过 API 上传一本 txt 参考书（章标题行 + 正文的纯文本拼接） */
export async function seedReference(
  request: TestEnv['request'],
  chapters: TestChapterInput[],
  title = '参考书·拆书测试'
): Promise<TestReference> {
  const text = chapters.map((c) => `${c.title}\n${c.content}`).join('\n\n');
  const res = await request.postRaw(
    `/api/references?format=txt&title=${encodeURIComponent(title)}`,
    text,
    'text/plain; charset=utf-8'
  );
  if (res.status !== 201) throw new Error(`预置参考书失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 给指定任务配置可解析的路由（供应商 + 启用）；embed 任务种 embedding 类型供应商（#76 类型校验） */
export async function configureRoute(
  request: TestEnv['request'],
  task: import('../src/llm/types').TaskType
): Promise<void> {
  const provider = await seedProvider(request, { name: `供应商·${task}`, kind: task === 'embed' ? 'embedding' : 'chat' });
  const res = await request.put(`/api/settings/routes/${task}`, {
    providerId: provider.id,
    model: `${task}-model`,
    enabled: true,
  });
  if (res.status !== 200) throw new Error(`配置 ${task} 路由失败：${res.status} ${JSON.stringify(res.body)}`);
}

import type { ChatResult } from '../src/llm/types';

/** 把抽取条目包装成 FakeLLM 的脚本化响应 */
export function extractResult(items: unknown): ChatResult {
  return { content: JSON.stringify({ materials: items }), model: 'fake-extract' };
}

/** 抽取条目 JSON 形状与 server 的 ExtractionItemRecord 同构 */
export type TestExtractionItem = import('../src/references/store').ExtractionItemRecord;

/** 获取某本参考书的抽取确认队列（可按状态过滤） */
export async function extractQueue(
  request: TestEnv['request'],
  referenceId: number,
  status?: 'pending' | 'accepted' | 'rejected'
): Promise<{ items: TestExtractionItem[]; total: number }> {
  const res = await request.get(`/api/references/${referenceId}/extractions${status ? `?status=${status}` : ''}`);
  if (res.status !== 200) throw new Error(`获取抽取队列失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// ---- 两级大纲（T6）----

/** 卷纲 JSON 形状与 server 的 VolumeRecord 同构 */
export type TestVolume = import('../src/outlines/store').VolumeRecord;

/** 章纲 JSON 形状与 server 的 ChapterOutlineRecord 同构 */
export type TestChapterOutline = import('../src/outlines/store').ChapterOutlineRecord;

/** 通过 API 预置一卷卷纲 */
export async function seedVolume(
  request: TestEnv['request'],
  bookId: number,
  overrides: Partial<Pick<TestVolume, 'title' | 'summary'>> = {}
): Promise<TestVolume> {
  const res = await request.post(`/api/books/${bookId}/outlines/volumes`, {
    title: '第一卷·宗门试炼',
    summary: '主角入门，黄金三章小高潮，卷末大比夺魁。',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置卷纲失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 通过 API 在卷下预置一条章纲（默认草稿态） */
export async function seedChapterOutline(
  request: TestEnv['request'],
  bookId: number,
  volumeId: number,
  overrides: Partial<Pick<TestChapterOutline, 'title' | 'summary'>> = {}
): Promise<TestChapterOutline> {
  const res = await request.post(`/api/books/${bookId}/outlines/volumes/${volumeId}/chapters`, {
    title: '第1章 废柴觉醒',
    summary: '测灵仪前受辱，当夜觉醒神秘功法。',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置章纲失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 读取某书的完整大纲树（卷 + 其下章纲） */
export async function getOutlineTree(
  request: TestEnv['request'],
  bookId: number
): Promise<{ volumes: (TestVolume & { chapters: TestChapterOutline[] })[] }> {
  const res = await request.get(`/api/books/${bookId}/outlines`);
  if (res.status !== 200) throw new Error(`获取大纲树失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 把展开方案包装成 FakeLLM 的脚本化响应 */
export function outlineResult(options: { title: string; summary: string }[]): ChatResult {
  return { content: JSON.stringify({ options }), model: 'fake-outline' };
}

// ---- 事实四表（T8）----

export type TestCharacterState = import('../src/facts/store').CharacterStateRecord;
export type TestCharacterRelation = import('../src/facts/store').CharacterRelationRecord;
export type TestTimelineEvent = import('../src/facts/store').TimelineEventRecord;
export type TestForeshadow = import('../src/facts/store').ForeshadowRecord;

/** 通过 API 预置一条角色运行时 */
export async function seedCharacterState(
  request: TestEnv['request'],
  bookId: number,
  overrides: Partial<Pick<TestCharacterState, 'name' | 'chapter' | 'category' | 'content' | 'evidence'>> = {}
): Promise<TestCharacterState> {
  const res = await request.post(`/api/books/${bookId}/facts/characters`, {
    name: '陆沉舟',
    chapter: 3,
    category: 'injury',
    content: '左臂经脉尽断，靠玄天宗秘药勉强续上。',
    evidence: '「你这条左臂，三个月内是握不住剑了。」',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置角色运行时失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 通过 API 预置一条人物关系（有向边） */
export async function seedRelation(
  request: TestEnv['request'],
  bookId: number,
  overrides: Partial<Pick<TestCharacterRelation, 'fromName' | 'toName' | 'relation' | 'chapter' | 'evidence'>> = {}
): Promise<TestCharacterRelation> {
  const res = await request.post(`/api/books/${bookId}/facts/relations`, {
    fromName: '陆沉舟',
    toName: '玄阳真人',
    relation: '师徒',
    chapter: 3,
    evidence: '「拜师礼毕，你便是我玄阳一脉的关门弟子。」',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置人物关系失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 通过 API 预置一条时间轴事件 */
export async function seedTimelineEvent(
  request: TestEnv['request'],
  bookId: number,
  overrides: Partial<Pick<TestTimelineEvent, 'chapter' | 'title' | 'content' | 'evidence'>> = {}
): Promise<TestTimelineEvent> {
  const res = await request.post(`/api/books/${bookId}/facts/timeline`, {
    chapter: 3,
    title: '测灵大典',
    content: '陆沉舟测出废灵根，当夜觉醒神秘功法。',
    evidence: '「废灵根。」执事扔下玉牌，转身就走。',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置时间轴事件失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 通过 API 预置一条伏笔（默认 planted） */
export async function seedForeshadow(
  request: TestEnv['request'],
  bookId: number,
  overrides: Partial<Pick<TestForeshadow, 'title' | 'content' | 'plantedChapter' | 'targetChapter' | 'evidence'>> = {}
): Promise<TestForeshadow> {
  const res = await request.post(`/api/books/${bookId}/facts/foreshadows`, {
    title: '残玉中的低语',
    content: '觉醒的神秘功法似乎与残玉中的低语同源。',
    plantedChapter: 1,
    targetChapter: 12,
    evidence: '玉佩贴肉的地方，忽然烫了一下。',
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`预置伏笔失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// ---------- 异步任务适配（#67） ----------

/**
 * 同步语义的单章生成（测试适配 202 化）：POST 202 → 等任务收尾 → 还原旧响应契约。
 * - 收尾 done：200 { chapter, run }（从库读回，与旧同步响应同形）
 * - 收尾 suspended：200 { chapter: null, run }（挂起未落稿，与旧契约一致）
 * - 收尾 error/precondition：502/409 { error }（对应旧 mapPipelineError 映射）
 * - 同步拒绝（409 互斥等）：原样透传
 */
export async function generateAndWait(env: TestEnv, bookId: number, idx: number) {
  const post = await env.request.post(`/api/books/${bookId}/chapters/${idx}/generate`, {});
  if (post.status !== 202) return post;
  const row = await waitTaskSettled(env.db, bookId);
  const summary = row.summary ? JSON.parse(row.summary) : null;
  const stopped = summary?.stopped;
  if (stopped?.reason === 'precondition') return { status: 409, body: { error: stopped.message } };
  if (stopped?.reason === 'error') {
    // 路由未配置旧契约是 409（mapPipelineError），其余阶段失败 502；errorKind 由服务端落 summary
    return { status: stopped.errorKind === 'route' ? 409 : 502, body: { error: stopped.message } };
  }
  const chapter = getChapter(env.db, bookId, idx);
  const chapterId = getChapterId(env.db, bookId, idx);
  return {
    status: 200,
    body: { chapter, run: getRun(env.db, bookId, idx), snapshots: chapterId ? listSnapshots(env.db, chapterId) : [] },
  };
}

/** 同步语义的连跑（测试适配 202 化）：completed 压缩为章号数组 */
export async function batchAndWait(env: TestEnv, bookId: number) {
  const post = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  if (post.status !== 202) return post;
  const done = await waitSettled(env, bookId);
  return {
    status: 200,
    body: {
      completedIdx: done.summary?.completedIdx ?? [],
      stopped: done.summary?.stopped ?? { reason: 'error', idx: null, message: '任务无汇总' },
      nextIdx: done.summary?.nextIdx ?? null,
    },
  };
}

/** 等最新任务收尾，返回行状态 + 解析后的汇总（测试断言任务生命周期用） */
export async function waitSettled(env: TestEnv, bookId: number) {
  const row = await waitTaskSettled(env.db, bookId);
  return {
    status: row.status,
    scope: row.scope,
    stopMessage: row.stop_message,
    summary: row.summary ? JSON.parse(row.summary) : null,
  };
}

/** 发起拆书任务并轮询到终态（#124 后台化）：替代旧同步 POST /extract 语义，返回终态 run（summary 已解析） */
export type ExtractRunView = { id: number; status: string; summary: { processedChapters: number; failedChapters: { chapterId: number; chapterTitle: string; error: string }[]; stoppedReason: string; errorMessage: string | null } | null };

/** 只轮询不发起：等当前最新任务收尾（已发起任务的收尾等待用，避免二次创建任务） */
export async function waitExtractRunSettled(request: TestEnv['request'], referenceId: number, timeoutMs = 5000): Promise<ExtractRunView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const poll = await request.get(`/api/references/${referenceId}/extract-run`);
    const run = poll.body.run;
    if (run && run.status !== 'running' && run.status !== 'stopping') return run;
    if (Date.now() > deadline) throw new Error(`拆书任务未在 ${timeoutMs}ms 内收尾：${run ? run.status : '无任务'}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 发起拆书任务并等待终态（#124）：替代旧同步 POST /extract 语义 */
export async function runExtractTask(request: TestEnv['request'], referenceId: number, timeoutMs = 5000): Promise<ExtractRunView> {
  const res = await request.post(`/api/references/${referenceId}/extract`, {});
  if (res.status !== 202) throw new Error(`发起拆书任务失败：${res.status} ${JSON.stringify(res.body)}`);
  return waitExtractRunSettled(request, referenceId, timeoutMs);
}

/** 拆书解析失败重试（#130）的测试注入：零退避消除失败路径的真实等待；
 * finally 兜底防断言失败时把环境变量泄漏给同 worker 后续测试 */
export async function withZeroRetryDelay(run: () => Promise<void>): Promise<void> {
  process.env.EXTRACT_RETRY_DELAY_MS = '0';
  try {
    await run();
  } finally {
    delete process.env.EXTRACT_RETRY_DELAY_MS;
  }
}

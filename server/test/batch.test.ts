import { expect, it } from 'vitest';
import { FakeLLM } from '../src/llm/fake';
import type { FakeLLMScript } from '../src/llm/fake';
import { draftResult, FAIL_TEXT, PASS_TEXT, semanticResult, STILL_BAD_REWRITE } from './text-fixtures';
import { settleAllOrphanBatchRuns } from '../src/pipeline/batch-runner';
import type { ChatRequest, ChatResult, TaskType } from '../src/llm/types';
import {
  batchAndWait,
  configureRoute,
  createTestApp,
  generateAndWait,
  seedBook,
  seedChapterOutline,
  seedRelation,
  seedVolume,
  waitSettled,
} from './helpers';

/** 回灌夹具：证据均为 PASS_TEXT 子串 */
const EXTRACT_PAYLOAD = {
  characterStates: [
    { name: '陆沉舟', category: 'injury', content: '恐惧像潮水一样漫过心头，但他稳住了。', evidence: '恐惧像潮水一样漫过心头' },
  ],
  relations: [],
  timeline: [{ title: '夜战退敌', content: '守军击退城下敌军。', evidence: '帐帘掀开' }],
  foreshadows: [],
};

function extractResult(payload: unknown): ChatResult {
  return { content: JSON.stringify(payload), model: 'fake-extract' };
}

/** 预置 N 条已批准章纲 + 三条路由 */
async function seedBatchBook(llm: FakeLLM, outlineCount: number) {
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);
  const volume = await seedVolume(request, book.id);
  for (let i = 1; i <= outlineCount; i++) {
    const outline = await seedChapterOutline(request, book.id, volume.id, { title: `第${i}章 夜战${i}` });
    const res = await request.post(`/api/books/${book.id}/outlines/chapters/${outline.id}/status`, {
      status: 'approved',
    });
    if (res.status !== 200) throw new Error(`批准章纲失败：${res.status}`);
  }
  for (const task of ['draft', 'verify', 'extract'] as const) {
    await configureRoute(request, task);
  }
  await seedRelation(request, book.id); // 让事实库非空（回灌/核查上下文有内容）
  return { env, bookId: book.id };
}

/** 切换管线预设 */
async function setConfig(
  request: ReturnType<typeof createTestApp>['request'],
  patch: { mode?: string; autoRunLimit?: number }
) {
  return request.put('/api/settings/pipeline', patch);
}

/** 发起全自动连跑（#67 异步任务：202 发起，等收尾还原同步契约） */
async function batch(env: ReturnType<typeof createTestApp>, bookId: number) {
  return batchAndWait(env, bookId);
}

/** 门控 FakeLLM：第 N 次 draft 调用挂起，release() 放行（优雅停/互斥的确定性测试） */
class GatedFakeLLM extends FakeLLM {
  private startedDrafts = 0;
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;

  constructor(script: FakeLLMScript, private readonly gateOnDraftCall: number) {
    super(script);
  }

  async complete(task: TaskType, req: ChatRequest): Promise<ChatResult> {
    if (task === 'draft') {
      // 先计数再门控：被门挂起的调用尚未进 calls（super 记录在放行后）
      this.startedDrafts += 1;
      const isGatedCall = this.startedDrafts === this.gateOnDraftCall;
      if (isGatedCall && this.gate === null) {
        this.gate = new Promise<void>((resolve) => {
          this.releaseGate = resolve;
        });
      }
      if (isGatedCall && this.gate !== null) await this.gate;
    }
    return super.complete(task, req);
  }

  release(): void {
    this.releaseGate?.();
  }

  /** 已启动（含被门挂起中）的 draft 调用数 */
  get draftCalls(): number {
    return this.startedDrafts;
  }
}

/** 等到第 N 次 draft 调用出现（进入门），轮询兜底异步边界 */
async function waitForDraftCalls(llm: GatedFakeLLM, count: number) {
  const deadline = Date.now() + 2000;
  while (llm.draftCalls < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(llm.draftCalls).toBe(count);
}

async function queue(env: ReturnType<typeof createTestApp>, bookId: number) {
  return env.request.get(`/api/books/${bookId}/pipeline-queue`);
}

// ---------- 预设设置 ----------

it('管线预设默认值：协作模式 + 连跑上限 5', async () => {
  const env = createTestApp();
  const res = await env.request.get('/api/settings/pipeline');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ mode: 'collaborative', autoRunLimit: 5, recentSummariesLimit: 3, radarDepressionWindow: 3, similarityExcludeWindow: 5, similarityThreshold: 0.85, similarityTopK: 20 });
});

it('设置中可切换预设与调整连跑上限', async () => {
  const env = createTestApp();
  const put = await setConfig(env.request, { mode: 'auto', autoRunLimit: 3 });
  expect(put.status).toBe(200);
  expect(put.body).toEqual({ mode: 'auto', autoRunLimit: 3, recentSummariesLimit: 3, radarDepressionWindow: 3, similarityExcludeWindow: 5, similarityThreshold: 0.85, similarityTopK: 20 });

  const get = await env.request.get('/api/settings/pipeline');
  expect(get.body).toEqual({ mode: 'auto', autoRunLimit: 3, recentSummariesLimit: 3, radarDepressionWindow: 3, similarityExcludeWindow: 5, similarityThreshold: 0.85, similarityTopK: 20 });

  // 非法取值被拒
  expect((await setConfig(env.request, { mode: 'yolo' })).status).toBe(400);
  expect((await setConfig(env.request, { autoRunLimit: 0 })).status).toBe(400);
  expect((await setConfig(env.request, { autoRunLimit: 21 })).status).toBe(400);
});

// ---------- 连跑 ----------

it('协作预设下连跑被拒（逐章审阅语义）', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) } });
  const { env, bookId } = await seedBatchBook(llm, 2);

  const res = await batch(env, bookId);
  expect(res.status).toBe(409);
  expect(res.body.error).toContain('协作');

  // 协作模式不产生任何运行
  const runs = env.db.prepare('SELECT COUNT(*) AS count FROM pipeline_runs').get() as { count: number };
  expect(runs.count).toBe(0);
});

it('全自动连跑至上限自动暂停待审', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 4);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 3 });

  const res = await batch(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.completedIdx).toEqual([1, 2, 3]);
  expect(res.body.stopped).toMatchObject({ reason: 'limit', idx: null });
  expect(res.body.stopped.message).toContain('上限');
  expect(res.body.nextIdx).toBe(4);

  // 三章全部落稿，第 4 章未启动
  const chapters = env.db.prepare('SELECT COUNT(*) AS count FROM chapters').get() as { count: number };
  expect(chapters.count).toBe(3);
  const runRow = env.db.prepare('SELECT status FROM pipeline_runs WHERE idx = 4').get();
  expect(runRow).toBeUndefined();

  // 每章 draft/verify/extract 各一次
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(3);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(3);
  expect(llm.calls.filter((call) => call.task === 'extract')).toHaveLength(3);

  // 再次连跑从断点章继续（已完成章不重跑）
  llm.script.respond = {
    draft: draftResult(PASS_TEXT.replace('夜风掠过城头', '朔风撕过城头')),
    verify: semanticResult([]),
    extract: extractResult(EXTRACT_PAYLOAD),
  };
  const second = await batch(env, bookId);
  expect(second.body.completedIdx).toEqual([4]);
  expect(second.body.nextIdx).toBe(5);
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(4); // 只补第 4 章
});

it('挂起章节阻塞后续，处理后再次连跑可恢复', async () => {
  const conflicts = [{ quote: '皇帝在金銮殿上抚掌大笑，当场赐下蟒袍玉带。', explanation: '皇帝已被软禁', factHint: '' }];
  const llm = new FakeLLM({
    // respond.verify：#165 自动修复轮的复检回落——仍报同一矛盾 → 语义轮用尽 → 挂起
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult(conflicts), extract: extractResult(EXTRACT_PAYLOAD) },
    respondSequence: {
      verify: [semanticResult([]), semanticResult(conflicts)], // 第 2 章核查出矛盾
    },
  });
  const { env, bookId } = await seedBatchBook(llm, 3);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const res = await batch(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.completedIdx).toEqual([1]);
  expect(res.body.stopped).toMatchObject({ reason: 'suspended', idx: 2 });
  expect(res.body.stopped.message).toContain('挂起');
  expect(res.body.nextIdx).toBe(2);

  // 第 3 章未启动（无运行记录）
  expect(env.db.prepare('SELECT status FROM pipeline_runs WHERE idx = 3').get()).toBeUndefined();

  // 队列视图实时反映各章阶段与断点
  const view = await queue(env, bookId);
  expect(view.status).toBe(200);
  expect(view.body.items).toHaveLength(3);
  expect(view.body.items[0]).toMatchObject({ idx: 1, run: { status: 'done' } });
  expect(view.body.items[1]).toMatchObject({ idx: 2, run: { status: 'suspended', stage: 'fix' } });
  expect(view.body.items[1].chapter).toBeNull(); // 挂起未落稿
  expect(view.body.items[2]).toMatchObject({ idx: 3, run: null });

  // 处理挂起项（忽略放行）→ 自动提交第 2 章
  const [item] = (await env.request.get(`/api/books/${bookId}/suspensions?status=pending`)).body.items;
  const resolve = await env.request.post(`/api/books/${bookId}/chapters/2/suspensions/${item.id}/resolve`, {
    resolution: 'ignore',
  });
  expect(resolve.body.run).toMatchObject({ status: 'done' });

  // 再次连跑从第 3 章恢复（verify 序列已耗尽，回退到静态无冲突响应）
  llm.script.respond = {
    draft: draftResult(PASS_TEXT),
    verify: semanticResult([]),
    extract: extractResult(EXTRACT_PAYLOAD),
  };
  const second = await batch(env, bookId);
  expect(second.body.completedIdx).toEqual([3]);
  // 本用例只有 3 条章纲：第 3 章完成后即前置停止（章纲用尽）
  expect(second.body.stopped).toMatchObject({ reason: 'precondition', idx: 4 });
});

it('同书互斥：存在 running/suspended 运行记录时 batch 拒绝 409（issue #63）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), extract: extractResult(EXTRACT_PAYLOAD), verify: semanticResult([]) },
  });
  const { env, bookId } = await seedBatchBook(llm, 3);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  // 手工置一条 suspended 运行记录（模拟一个还在挂起等裁决的批）
  env.db
    .prepare("INSERT INTO pipeline_runs (book_id, idx, stage, status, created_at, updated_at) VALUES (?, 2, 'fix', 'suspended', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')")
    .run(bookId);

  const res = await batch(env, bookId);
  expect(res.status).toBe(409);
  expect(JSON.stringify(res.body)).toContain('挂起待裁决');

  // 陈旧 running（updated_at 超过 10 分钟）是进程中断断点，放行续跑而非拒绝。
  // 夹具必须用与生产一致的 ISO 写入格式（字面 'T' 分隔）——datetime('now') 的空格
  // 格式与 ISO 文本比较时恰好恒判旧，掩盖过阈值比较的格式错位 bug（#157）
  env.db
    .prepare("UPDATE pipeline_runs SET status = 'running', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 minutes') WHERE book_id = ? AND idx = 2")
    .run(bookId);
  const resumed = await batch(env, bookId);
  expect(resumed.status).toBe(200);

  // 反向守卫：新鲜 running（ISO 格式，10 分钟内）仍要 409 活跃互斥
  env.db
    .prepare("UPDATE pipeline_runs SET status = 'running', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE book_id = ? AND idx = 2")
    .run(bookId);
  const active = await batch(env, bookId);
  expect(active.status).toBe(409);
  expect(JSON.stringify(active.body)).toContain('10 分钟内有活动');

  // done/failed 断点同样不阻塞
  env.db.prepare("UPDATE pipeline_runs SET status = 'failed' WHERE book_id = ? AND idx = 2").run(bookId);
  const second = await batch(env, bookId);
  expect(second.status).toBe(200);
});

it('阶段失败停止连跑并暴露错误', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
    respondSequence: { draft: [draftResult(PASS_TEXT), new Error('连接超时')] },
  });
  const { env, bookId } = await seedBatchBook(llm, 3);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const res = await batch(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.completedIdx).toEqual([1]);
  expect(res.body.stopped).toMatchObject({ reason: 'error', idx: 2 });
  expect(res.body.stopped.message).toContain('连接超时');
  expect(res.body.nextIdx).toBe(2);

  // 第 3 章未被尝试
  expect(env.db.prepare('SELECT status FROM pipeline_runs WHERE idx = 3').get()).toBeUndefined();
});

it('章纲用尽即前置停止（无已批准章纲）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 2);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const res = await batch(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.completedIdx).toEqual([1, 2]);
  expect(res.body.stopped).toMatchObject({ reason: 'precondition', idx: 3 });
  expect(res.body.stopped.message).toContain('章纲');
});

it('全部章纲已提交时连跑空转返回提示', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 1);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });
  await batch(env, bookId); // 第 1 章完成，之后前置停止

  const second = await batch(env, bookId);
  expect(second.status).toBe(200);
  expect(second.body.completedIdx).toEqual([]);
  expect(second.body.stopped).toMatchObject({ reason: 'none', idx: null });
  expect(second.body.stopped.message).toContain('没有待生成');
});

// ---------- 异步任务模型（#67） ----------

it('连跑改异步：202 返回任务 id，收尾后 summary 落汇总卡数据（#67）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 2);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 2 });

  const post = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  expect(post.status).toBe(202);
  expect(post.body.runId).toBeGreaterThan(0);

  const done = await waitSettled(env, bookId);
  expect(done.status).toBe('done');
  expect(done.scope).toBe('batch');
  expect(done.summary.completedIdx).toEqual([1, 2]);
  expect(done.summary.charCount).toBeGreaterThan(0);
  expect(done.summary.suspensions).toBe(0);
  expect(done.summary.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(done.summary.stopped).toMatchObject({ reason: 'limit', idx: null });

  // GET batch-run 读回同一份汇总（轮询端点）
  const res = await env.request.get(`/api/books/${bookId}/batch-run`);
  expect(res.status).toBe(200);
  expect(res.body.run.status).toBe('done');
  expect(res.body.run.summary.stopped).toMatchObject({ reason: 'limit' });
});

it('优雅停：不再开新章，当前章跑完正常提交（#67）', async () => {
  const llm = new GatedFakeLLM(
    { respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) } },
    2
  );
  const { env, bookId } = await seedBatchBook(llm, 5);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const post = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  expect(post.status).toBe(202);
  await waitForDraftCalls(llm, 2); // 第 2 章 draft 已进入门

  const stop = await env.request.post(`/api/books/${bookId}/batch-run/stop`, {});
  expect(stop.status).toBe(200);
  expect(stop.body.status).toBe('stopping');

  llm.release();
  const done = await waitSettled(env, bookId);
  expect(done.status).toBe('done');
  expect(done.summary.stopped).toMatchObject({ reason: 'stopped', idx: null });
  expect(done.summary.stopped.message).toContain('人工停止');
  expect(done.summary.completedIdx).toEqual([1, 2]); // 停止时在跑的第 2 章跑完 commit 并计入，第 3 章不开
  // 第 2 章 commit 完整落盘（无半成品），第 3 章未启动
  expect(env.db.prepare('SELECT COUNT(*) AS count FROM chapters').get()).toMatchObject({ count: 2 });
  expect(env.db.prepare('SELECT status FROM pipeline_runs WHERE idx = 3').get()).toBeUndefined();
});

it('活跃任务互斥：任务进行中，batch 与单章 generate 都 409（#67）', async () => {
  const llm = new GatedFakeLLM(
    { respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) } },
    1
  );
  const { env, bookId } = await seedBatchBook(llm, 3);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const post = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  expect(post.status).toBe(202);
  await waitForDraftCalls(llm, 1);

  const secondBatch = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  expect(secondBatch.status).toBe(409);
  expect(JSON.stringify(secondBatch.body)).toContain('已有生成任务');

  const single = await env.request.post(`/api/books/${bookId}/chapters/2/generate`, {});
  expect(single.status).toBe(409);
  expect(JSON.stringify(single.body)).toContain('已有生成任务');

  llm.release();
  await waitSettled(env, bookId);
});

it('启动清理 batch_runs 孤儿行：重启后纯 API 连跑不再 409（#159）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 2);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 2 });
  // 上一进程遗留的 running 行（带中断章号）——启动清理后必须放行连跑
  env.db
    .prepare("INSERT INTO batch_runs (book_id, scope, status, current_idx) VALUES (?, 'batch', 'running', 2)")
    .run(bookId);

  expect(settleAllOrphanBatchRuns(env.db)).toBe(1);
  const row = env.db.prepare('SELECT status, stop_message FROM batch_runs WHERE book_id = ?').get(bookId);
  expect(row).toMatchObject({ status: 'interrupted', stop_message: '进程重启中断（中断于第 2 章）' });

  // 纯 API 发起（无任何先导 GET）：requireNoActiveTask 不再 409
  const post = await env.request.post(`/api/books/${bookId}/chapters/batch-generate`, {});
  expect(post.status).toBe(202);
  const done = await waitSettled(env, bookId);
  expect(done.status).toBe('done');
});

it('进程重启的孤儿任务行：GET 轮询时惰性标 interrupted（#67）', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) } });
  const { env, bookId } = await seedBatchBook(llm, 2);
  env.db.prepare("INSERT INTO batch_runs (book_id, scope, status) VALUES (?, 'batch', 'running')").run(bookId);

  const res = await env.request.get(`/api/books/${bookId}/batch-run`);
  expect(res.status).toBe(200);
  expect(res.body.run.status).toBe('interrupted');
  expect(res.body.run.stopMessage).toContain('进程重启');
  expect(res.body.run.summary).toBeNull();
});

it('单章生成走同一任务模型：202 发起、收尾 done 且落 summary（#67）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
  });
  const { env, bookId } = await seedBatchBook(llm, 2);

  const post = await env.request.post(`/api/books/${bookId}/chapters/1/generate`, {});
  expect(post.status).toBe(202);
  const done = await waitSettled(env, bookId);
  expect(done.scope).toBe('single');
  expect(done.summary.completedIdx).toEqual([1]);
  expect(done.summary.stopped).toMatchObject({ reason: 'none' });
  expect(env.db.prepare('SELECT COUNT(*) AS count FROM chapters').get()).toMatchObject({ count: 1 });
});

it('auto 预设：检测类挂起闸门内自动放行（留痕），连跑不停机（#70）', async () => {
  const badRewrite = draftResult(STILL_BAD_REWRITE);
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
    respondSequence: { draft: [draftResult(FAIL_TEXT), badRewrite, badRewrite] },
  });
  const { env, bookId } = await seedBatchBook(llm, 1);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const fs = await import('node:fs');
  const logPath = `data/batch-verdicts-book${bookId}.json`;
  fs.rmSync(logPath, { force: true }); // 先清残留（bookId 跨运行复用 1）

  const res = await batch(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.completedIdx).toEqual([1]); // 检测未达标也自动放行提交，连跑继续

  // 挂起项全部 ignore 消化
  const items = env.db.prepare('SELECT status, resolution FROM pipeline_suspensions').all() as Array<{ status: string; resolution: string }>;
  expect(items.length).toBeGreaterThan(0);
  expect(items.every((item) => item.status === 'resolved' && item.resolution === 'ignore')).toBe(true);

  // 汇总卡可见性：autoResolved 计数
  const done = await waitSettled(env, bookId);
  expect(done.summary.autoResolved).toBe(items.length);
  expect(done.summary.stopped).toMatchObject({ reason: 'precondition' }); // 只 1 条章纲，跑完前置停

  // 裁决留痕 JSON
  expect(fs.existsSync(logPath)).toBe(true);
  const log = JSON.parse(fs.readFileSync(logPath, 'utf-8')) as Array<{ rule: string; idx: number }>;
  expect(log.length).toBe(items.length);
  expect(log.every((entry) => entry.rule === 'detection-auto-ignore' && entry.idx === 1)).toBe(true);
  fs.rmSync(logPath, { force: true }); // 测试不污染仓库 data/
});

it('协作预设：检测类挂起仍停人（#70 不改变协作语义）', async () => {
  const badRewrite = draftResult(STILL_BAD_REWRITE);
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), extract: extractResult(EXTRACT_PAYLOAD) },
    respondSequence: { draft: [draftResult(FAIL_TEXT), badRewrite, badRewrite] },
  });
  const { env, bookId } = await seedBatchBook(llm, 1);
  // 默认协作预设：闸门不自动放行，单章 generate 挂起待人（收件箱语义）
  const gen = await generateAndWait(env, bookId, 1);
  expect(gen.status).toBe(200);
  expect(gen.body.run).toMatchObject({ status: 'suspended', stage: 'fix' });
  expect(gen.body.chapter).toBeNull();
  const pending = env.db
    .prepare("SELECT COUNT(*) AS count FROM pipeline_suspensions WHERE status = 'pending'")
    .get() as { count: number };
  expect(pending.count).toBeGreaterThan(0);
});

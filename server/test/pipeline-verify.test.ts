import { expect, it } from 'vitest';
import { FakeLLM } from '../src/llm/fake';
import {
  BAD_SENTENCE,
  draftResult,
  FAIL_TEXT,
  FIXED_TEXT,
  GOOD_SENTENCE,
  PASS_TEXT,
  SEM_QUOTE_NEW,
  SEM_QUOTE_OLD,
  semanticResult,
  STILL_BAD_REWRITE,
} from './text-fixtures';
import {
  configureRoute,
  createTestApp,
  generateAndWait,
  seedBook,
  seedCharacterState,
  seedChapterOutline,
  seedRelation,
  seedTimelineEvent,
  seedVolume,
} from './helpers';
import { buildSemanticMessages, textFingerprint } from '../src/pipeline/verify';

async function setConfig(request: ReturnType<typeof createTestApp>['request'], patch: { mode?: string; autoRunLimit?: number }) {
  return request.put('/api/settings/pipeline', patch);
}

interface SeedOptions {
  draftSequence?: { content: string; model: string }[];
  configureVerify?: boolean;
}

/** 预置书 + 卷 + 两条已批准章纲 + draft/verify 路由 + 事实库种子，返回书 id */
async function seedPipelineBook(llm: FakeLLM, options: SeedOptions = {}) {
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);
  const volume = await seedVolume(request, book.id);
  for (const title of ['第1章 夜战', '第2章 捷报']) {
    const outline = await seedChapterOutline(request, book.id, volume.id, { title });
    const res = await request.post(`/api/books/${book.id}/outlines/chapters/${outline.id}/status`, {
      status: 'approved',
    });
    if (res.status !== 200) throw new Error(`批准章纲失败：${res.status}`);
  }
  await configureRoute(request, 'draft');
  if (options.configureVerify !== false) await configureRoute(request, 'verify');
  // 事实库种子：供语义核查 prompt 断言
  await seedRelation(request, book.id, { fromName: '陆沉舟', toName: '玄阳真人', relation: '师徒' });
  await seedCharacterState(request, book.id, { name: '陆沉舟', chapter: 1, category: 'possession', content: '持有半块染血令牌。' });
  return { env, bookId: book.id };
}

async function generate(env: ReturnType<typeof createTestApp>, bookId: number, idx = 1) {
  return generateAndWait(env, bookId, idx);
}

async function pendingSuspensions(env: ReturnType<typeof createTestApp>, bookId: number) {
  const res = await env.request.get(`/api/books/${bookId}/suspensions?status=pending`);
  if (res.status !== 200) throw new Error(`获取挂起队列失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body.items as Record<string, unknown>[];
}

// ---------- verify：双报告 + 指标入库 ----------

it('commit 前自动出双报告，指标按章入库', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run.status).toBe('done');
  expect(res.body.chapter.content).toBe(PASS_TEXT);

  // 双报告落在 run 上
  const detection = res.body.run.detectionReport;
  expect(detection.metrics).toHaveLength(8);
  expect(detection.wordCount).toBeGreaterThan(0);
  expect(typeof detection.adjustedScore).toBe('number');
  expect(res.body.run.semanticReport).toEqual({ conflicts: [] });

  // 语义核查走 verify 任务路由，prompt 对照正文与事实库
  const verifyCalls = llm.calls.filter((call) => call.task === 'verify');
  expect(verifyCalls).toHaveLength(1);
  const userMessage = verifyCalls[0]!.req.messages[1]!.content;
  expect(userMessage).toContain('金銮殿');
  expect(userMessage).toContain('染血令牌'); // 第1章状态进入核查上下文
  expect(userMessage).not.toContain('师徒'); // 章号上界：第3章的关系不进第1章核查（#162）

  // 指标入库：趋势接口可读
  const metrics = await env.request.get(`/api/books/${bookId}/metrics`);
  expect(metrics.status).toBe(200);
  expect(metrics.body.items).toHaveLength(1);
  expect(metrics.body.items[0]).toMatchObject({
    idx: 1,
    aiScore: detection.aiScore,
    confidence: detection.confidence,
    adjustedScore: detection.adjustedScore,
    wordCount: detection.wordCount,
  });
  expect(metrics.body.items[0].metrics).toHaveLength(8);
});

it('不达标触发定向重写：只动问题段落，其余句原样保留', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: { draft: [draftResult(FAIL_TEXT), draftResult(GOOD_SENTENCE)] },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done', stage: 'done', fixRounds: 1 });
  // 终稿 = 坏句段被重写句替换，其余句子逐字保留
  expect(res.body.chapter.content).toBe(FIXED_TEXT);

  // draft 被调用两次：初稿 + 一轮定向重写；verify 重跑两次（修复后复检）
  const draftCalls = llm.calls.filter((call) => call.task === 'draft');
  expect(draftCalls).toHaveLength(2);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(2);

  // 重写 prompt 只带问题段落与上下文，不带全文
  const fixPrompt = draftCalls[1]!.req.messages[1]!.content;
  expect(fixPrompt).toContain(BAD_SENTENCE);
  expect(fixPrompt).toContain('复读'); // 问题维度说明
  expect(fixPrompt).toContain('夜风掠过城头'); // 上下文前文（文风保留）
  expect(fixPrompt).not.toContain('金銮殿'); // 远处无关内容不进重写 prompt
});

it('2 轮修复仍不达标：自动挂起并列出队列项', async () => {
  const badRewrite = draftResult(STILL_BAD_REWRITE);
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: { draft: [draftResult(FAIL_TEXT), badRewrite, badRewrite] },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'suspended', stage: 'fix', fixRounds: 2 });
  expect(res.body.chapter).toBeNull(); // 未过闸门不 commit
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(3);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(3);

  // 队列项：3-gram 维带句级证据
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ source: 'detection', status: 'pending', round: 2, resolution: null });
  expect(items[0].title).toContain('3-gram');
  expect(items[0].detail).toMatchObject({ metricKey: 'trigramRepetition' });
  expect((items[0].detail as { hits: number[] }).hits).toHaveLength(2);

  // 指标在挂起时也已入库（最后一份 verify 报告）
  const metrics = await env.request.get(`/api/books/${bookId}/metrics`);
  expect(metrics.body.items[0].adjustedScore).toBeGreaterThan(0);
});

it('挂起项一键忽略：人工裁决放行，自动 commit', async () => {
  const badRewrite = draftResult(STILL_BAD_REWRITE);
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: { draft: [draftResult(FAIL_TEXT), badRewrite, badRewrite] },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);

  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'ignore',
  });
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done', stage: 'done' });
  expect(res.body.chapter.content).toBe(FAIL_TEXT); // 以最后一次复检的草稿提交
  expect((await pendingSuspensions(env, bookId))).toHaveLength(0);

  const all = await env.request.get(`/api/books/${bookId}/suspensions`);
  expect(all.body.items[0]).toMatchObject({ status: 'resolved', resolution: 'ignore' });
});

it('挂起项一键重写：修复达标后自动 commit', async () => {
  const badRewrite = draftResult(STILL_BAD_REWRITE);
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: {
      draft: [draftResult(FAIL_TEXT), badRewrite, badRewrite, draftResult(GOOD_SENTENCE)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [rewriteItem] = await pendingSuspensions(env, bookId);

  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${rewriteItem.id}/rewrite`, {});
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done', stage: 'done', fixRounds: 3 });
  expect(res.body.chapter.content).toBe(FIXED_TEXT);
  expect((await pendingSuspensions(env, bookId))).toHaveLength(0);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(4); // 复检一次
});

// ---------- 语义冲突：对照事实库的核查闸门 ----------

it('语义冲突挂起管线，修事实裁决后自动提交', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '皇帝被软禁' }]),
    },
    respondSequence: {
      // 第 1 次=初始正文；第 2 次=#165 自动修复轮的重写产物：段级原样返回（模拟修不掉）→ 复检仍冲突 → 挂起
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  // 检测达标但存在语义冲突 → 挂起等待人工裁决
  expect(res.body.run).toMatchObject({ status: 'suspended', stage: 'fix', fixRounds: 0 });
  const [item] = await pendingSuspensions(env, bookId);
  expect(item).toMatchObject({ source: 'semantic', status: 'pending' });
  expect(item.detail).toMatchObject({ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍' });

  const resolve = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'fact',
  });
  expect(resolve.status).toBe(200);
  expect(resolve.body.run).toMatchObject({ status: 'done' });
  expect(resolve.body.chapter.content).toBe(PASS_TEXT);
});

it('语义冲突一键重写：改写冲突句后复检通过并自动提交', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '与事实库矛盾', factHint: '' }]),
    },
    respondSequence: {
      // 第 1 次=初始正文；第 2 次=#165 自动修复轮：段级原样返回（修不掉）→ 挂起后走人工重写
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  expect((await pendingSuspensions(env, bookId))).toHaveLength(1);

  // 重写冲突句
  const [item] = await pendingSuspensions(env, bookId);
  llm.script.respondSequence = { draft: [draftResult(SEM_QUOTE_NEW)] };
  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/rewrite`, {});
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done' });
  expect(res.body.chapter.content).toBe(PASS_TEXT.replace(SEM_QUOTE_OLD, SEM_QUOTE_NEW));
  // verify 3 次：首轮 + 自动修复轮复检 + 人工重写后复检（#165）
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(3);
});

it('quote 失效：正文挂起后被修改，rewrite 返回 409 可读提示而非 500（issue #62）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '与事实库矛盾', factHint: '' }]),
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);

  // 模拟正文在挂起后被修改：直接改断点里的 draft_content（quote 句被移除）。
  // （编辑正文 API 要求 run 未 done 且章节已落稿——挂起态两者都不满足，故走 DB。）
  env.db
    .prepare('UPDATE pipeline_runs SET draft_content = ? WHERE book_id = ? AND idx = 1')
    .run(PASS_TEXT.replace(SEM_QUOTE_OLD, '完全不同的一段新内容。'), bookId);

  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/rewrite`, {});
  expect(res.status).toBe(409); // QuoteStaleError 映射：不再是 500
  expect(JSON.stringify(res.body)).toContain('引文已不在当前正文中');
  expect(JSON.stringify(res.body)).toContain('忽略'); // 文案指引改走 ignore
});


// ---------- 断点续跑与失败处理 ----------

it('verify 双报告落盘后中断：重启直接进闸门，verify 不重跑', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const { env, bookId } = await seedPipelineBook(llm);
  const first = await generate(env, bookId);
  expect(first.status).toBe(200);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(1);

  // 模拟「双报告已落盘、commit 未执行」时进程被杀
  env.db
    .prepare("UPDATE pipeline_runs SET stage = 'fix', status = 'running' WHERE book_id = ? AND idx = ?")
    .run(bookId, 1);
  env.db.prepare('DELETE FROM chapters').run();

  const second = await generate(env, bookId);
  expect(second.status).toBe(200);
  expect(second.body.run.status).toBe('done');
  expect(second.body.chapter.content).toBe(PASS_TEXT);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(1); // verify 不重跑
});

it('verify 路由未配置：409 且落盘 failed，配置后续跑不重复 draft', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const { env, bookId } = await seedPipelineBook(llm, { configureVerify: false });

  const first = await generate(env, bookId);
  expect(first.status).toBe(409);
  expect(first.body.error).toContain('路由');
  const runRow = env.db
    .prepare('SELECT stage, status, draft_content FROM pipeline_runs WHERE book_id = ? AND idx = ?')
    .get(bookId, 1) as { stage: string; status: string; draft_content: string | null };
  expect(runRow).toMatchObject({ stage: 'verify', status: 'failed' });
  expect(runRow.draft_content).toBe(PASS_TEXT); // draft 产物已落盘

  await configureRoute(env.request, 'verify');
  const second = await generate(env, bookId);
  expect(second.status).toBe(200);
  expect(second.body.run.status).toBe('done');
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(1); // draft 不重调
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(1);
});

it('语义核查响应不合法：502 且落盘 failed', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: { content: '我觉得没问题', model: 'fake-verify' } },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(502);
  expect(res.body.error).toContain('核查');
  const runRow = env.db
    .prepare('SELECT stage, status FROM pipeline_runs WHERE book_id = ? AND idx = ?')
    .get(bookId, 1) as { stage: string; status: string };
  expect(runRow).toMatchObject({ stage: 'verify', status: 'failed' });
});

// ---------- 指标趋势与编辑重算 ----------

it('跨章趋势：两章指标按章号升序返回', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: {
      draft: [draftResult(PASS_TEXT), draftResult(PASS_TEXT.replace('夜风掠过城头', '朔风撕过城头'))],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId, 1);
  await generate(env, bookId, 2);

  const metrics = await env.request.get(`/api/books/${bookId}/metrics`);
  expect(metrics.status).toBe(200);
  expect(metrics.body.items.map((item: { idx: number }) => item.idx)).toEqual([1, 2]);
  expect(metrics.body.items[0].adjustedScore).toBe(0);
});

it('人工编辑正文后指标重算（纯检测，不调 LLM）', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const before = llm.calls.length;

  const edited = await env.request.patch(`/api/books/${bookId}/chapters/1`, { content: FAIL_TEXT });
  expect(edited.status).toBe(200);

  const metrics = await env.request.get(`/api/books/${bookId}/metrics`);
  expect(metrics.body.items[0].wordCount).toBe(158); // FAIL_TEXT 的词元数
  expect(llm.calls.length).toBe(before); // 编辑重算不走 LLM
});

it('low confidence 语义冲突不建挂起：降噪直接放行（#162）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '疑似矛盾但拿不准', factHint: '', confidence: 'low' }]),
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  // 拿不准的冲突不打扰作者：章节直接 commit，不进挂起队列
  expect(res.body.run).toMatchObject({ status: 'done' });
  expect(await pendingSuspensions(env, bookId)).toHaveLength(0);
});

it('已挂起的 pending 项遇冲突降级为 low：对账自动消除（#162 降噪一致性）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      // 首轮：high 冲突挂起
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '明确矛盾', factHint: '', confidence: 'high' }]),
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  expect((await pendingSuspensions(env, bookId))).toHaveLength(1);

  // 一键重写（复检，fixRounds+1）→ 复检轮核查器把同一 quote 降级为 low：pending 被对账消除
  llm.script.respondSequence = { verify: [semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '降级拿不准', factHint: '', confidence: 'low' }])] };
  const [item] = await pendingSuspensions(env, bookId);
  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/rewrite`, {});
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done' }); // 消除后无 pending → commit
  expect(await pendingSuspensions(env, bookId)).toHaveLength(0);
});

it('medium/high confidence 语义冲突照常挂起，detail 带置信度（#162）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([
        { quote: SEM_QUOTE_OLD, explanation: '明确矛盾', factHint: '', confidence: 'high' },
        { quote: '他转身离去，消失在夜色里。', explanation: '高度疑似与时间轴冲突', factHint: '', confidence: 'medium' },
      ]),
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.body.run).toMatchObject({ status: 'suspended' });
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(2);
  expect(items.map((item) => (item.detail as { confidence?: string }).confidence).sort()).toEqual(['high', 'medium']);
});

it('语义核查上下文与 draft 同源快照：章号 + 截至本章说明 + 判定规则（#162）', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const { env, bookId } = await seedPipelineBook(llm);

  const messages = buildSemanticMessages(env.db, bookId, 2, PASS_TEXT);
  const system = messages[0]!.content;
  // 判定规则降噪三件套
  expect(system).toContain('只报确定性矛盾');
  expect(system).toContain('拿不准');
  expect(system).toContain('正常演进');
  expect(system).toContain('confidence');
  const user = messages[1]!.content;
  // 本章章号 + 快照时点说明（时序演进规则的前提）
  expect(user).toContain('本章是第 2 章');
  expect(user).toContain('本章落稿后才自动回灌');
  expect(user).toContain('【正文（第 2 章）】');
  // 与 draft 注入同源：seedPipelineBook 预置的关系行逐字出现（facts/snapshot.ts 渲染器）
  expect(user).toContain('陆沉舟·持有物（第1章）：持有半块染血令牌。');
  // 章号上界：seedPipelineBook 的关系在第 3 章，第 2 章核查不可见
  expect(user).not.toContain('师徒');
});

it('auto 消除的矛盾回升置信度后重建挂起：auto 不是裁决（#163 review P1-2）', async () => {
  // 与 QUOTE_A 互不重叠的独立句子（嵌套引文会让 quote 定位互相吞并，属夹具缺陷而非产品语义）
  const QUOTE_B = '他压下这股寒意，声音依旧平稳，逐条吩咐完防务，才允许自己喘一口气。';
  const CONFLICTS = [
    { quote: SEM_QUOTE_OLD, explanation: '矛盾 A', factHint: '', confidence: 'high' },
    { quote: QUOTE_B, explanation: '矛盾 B', factHint: '', confidence: 'high' },
  ];
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT), // 兜底：字数轮的整章压缩产物（落带内）
      verify: semanticResult(CONFLICTS),
    },
    respondSequence: {
      // 全部段级响应：初始正文 + 语义自动轮对 A/B 的重写 + 人工重写 A 的产物
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD), draftResult('「末将愿往。」'), draftResult(SEM_QUOTE_NEW)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  // 首轮：语义自动轮修不掉 → 两条 high 冲突挂起（#165）
  await generate(env, bookId);
  expect((await pendingSuspensions(env, bookId))).toHaveLength(2);

  // 定向重写矛盾 A → 复检冲突集清空：A 以 rewrite 收尾（人工），B 被对账 auto 消除，章节 commit
  llm.script.respondSequence = { verify: [semanticResult([])] };
  llm.script.respond.verify = semanticResult([]); // 复检兜底干净（含字数轮复检）
  const items = await pendingSuspensions(env, bookId);
  const itemA = items.find((candidate) => (candidate.detail as { quote?: string }).quote === SEM_QUOTE_OLD)!;
  const rewrite = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${itemA.id}/rewrite`, {});
  expect(rewrite.status).toBe(200);
  expect(rewrite.body.run).toMatchObject({ status: 'done' });

  // 重新生成同章（draft 确定性复现两条原文）：A 被 rewrite 结论抑制不重建；B 曾被 auto 消除，
  // 不是裁决——以 high 回升必须重建挂起给作者再次裁决的机会
  llm.script.respond.verify = semanticResult(CONFLICTS);
  const res = await generate(env, bookId);
  expect(res.body.run).toMatchObject({ status: 'suspended' });
  const pending = await pendingSuspensions(env, bookId);
  expect(pending).toHaveLength(1);
  expect((pending[0].detail as { quote?: string }).quote).toBe(QUOTE_B);
});

it('语义冲突先自动修一轮：修好直接提交，不进挂起队列（#165）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '皇帝被软禁' }]),
    },
    respondSequence: {
      // 第 1 次 draft=初始正文；第 2 次=自动修复轮的重写产物（段级替换句）；verify 第 1 轮冲突、复检干净
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_NEW)],
      verify: [semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '' }]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done', semanticFixRounds: 1 });
  expect(res.body.chapter.content).toBe(PASS_TEXT.replace(SEM_QUOTE_OLD, SEM_QUOTE_NEW));
  // 全程无挂起：队列里连 resolved 项都没有（首冲突不建项）
  const all = await env.request.get(`/api/books/${bookId}/suspensions`);
  expect(all.body.items).toHaveLength(0);
  // draft 调用 2 次（初始+自动重写）、verify 2 次（首轮+复检）
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(2);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(2);
  // 自动重写的问题描述带矛盾说明（模型知道向事实看齐）
  const rewriteCall = llm.calls.filter((call) => call.task === 'draft')[1]!;
  expect(rewriteCall.req.messages[1]!.content).toContain('皇帝已被软禁');
});

it('自动修一轮仍冲突：复检后照常挂起，语义轮只此一轮（#165）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '' }]),
    },
    respondSequence: {
      // 重写产物仍含同一引文（模拟修不掉）
      draft: [draftResult(PASS_TEXT), draftResult(PASS_TEXT)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'suspended', semanticFixRounds: 1, fixRounds: 0 });
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ source: 'semantic' });
  // draft 2 次（初始+自动重写）、verify 2 次（首轮+复检）；检测轮计数未被挤占（fixRounds=0）
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(2);
  expect(llm.calls.filter((call) => call.task === 'verify')).toHaveLength(2);
});

it('修事实闭环 API：预览出提案→确认落库→复检提交，事实行真实更新（#165）', async () => {
  const CONFLICT = { quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '', confidence: 'high' };
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([CONFLICT]),
      // 修正提案：正文为准，修正时间轴行
      extract: {
        content: JSON.stringify({
          rationale: '正文为准：皇帝并未被软禁，当场赐袍成立',
          updates: [{ table: 'timeline', id: 1, content: '皇帝御驾亲征得胜，金銮殿当场赐袍。', evidence: '金銮殿上抚掌大笑' }],
        }),
        model: 'fake-extract',
      },
    },
    respondSequence: {
      // 自动修复轮段级原样返回（修不掉）→ 挂起；verify 序列：首轮冲突、复检冲突、修事实后复检干净
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD)],
      verify: [semanticResult([CONFLICT]), semanticResult([CONFLICT]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await configureRoute(env.request, 'extract'); // 修正提案走 extract 路由
  const event = await seedTimelineEvent(env.request, bookId, { chapter: 1, title: '赐袍事件', content: '皇帝被软禁于深宫。' });

  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);
  expect(item).toMatchObject({ source: 'semantic' });

  // 预览：提案带原值→新值，指向真实存在的时间轴行
  const previewRes = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve-fact-preview`, {});
  expect(previewRes.status).toBe(200);
  expect(previewRes.body.preview.rationale).toContain('正文为准');
  expect(previewRes.body.preview.entries).toHaveLength(1);
  expect(previewRes.body.preview.entries[0]).toMatchObject({
    table: 'timeline',
    id: event.id,
    before: '皇帝被软禁于深宫。',
    after: '皇帝御驾亲征得胜，金銮殿当场赐袍。',
  });

  // 确认：提案随 resolve 落库 → 事实行真实更新 → 复检干净提交
  const resolveRes = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'fact',
    factUpdates: [{ table: 'timeline', id: event.id, content: '皇帝御驾亲征得胜，金銮殿当场赐袍。', evidence: '金銮殿上抚掌大笑' }],
  });
  expect(resolveRes.status).toBe(200);
  expect(resolveRes.body.run).toMatchObject({ status: 'done' });
  expect(env.db.prepare('SELECT content FROM timeline_events WHERE id = ?').get(event.id)).toMatchObject({
    content: '皇帝御驾亲征得胜，金銮殿当场赐袍。',
  });
});

it('修事实预览仅适用于 semantic 项：detection 项 409（#165）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(FAIL_TEXT), verify: semanticResult([]) },
    // 检测 fix 两轮的重写产物都用坏句段（保持不达标），轮次用尽 → collaborative 下挂起
    respondSequence: { draft: [draftResult(FAIL_TEXT), draftResult(STILL_BAD_REWRITE), draftResult(STILL_BAD_REWRITE)] },
  });
  const { env, bookId } = await seedPipelineBook(llm, { configureVerify: true });
  // 默认预设即 collaborative：detection 挂起不经 auto-ignore，可直接验证 409 分支
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);
  expect(item.source).toBe('detection');
  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve-fact-preview`, {});
  expect(res.status).toBe(409);
});

it('作者裁决后续跑不触发自动修复轮：已存在语义项即跳过（#165 review P1-1）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '皇帝已被软禁，不可能当场赐袍', factHint: '' }]),
    },
    respondSequence: {
      // 初始正文 + 自动修复轮段级原样返回（修不掉）→ 挂起
      draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD)],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  expect((await pendingSuspensions(env, bookId))).toHaveLength(1);
  const draftCallsBefore = llm.calls.filter((call) => call.task === 'draft').length;

  // 作者「忽略放行」= 接受正文现状：续跑闸门直接对账 commit，不得补做自动重写改写正文
  const [item] = await pendingSuspensions(env, bookId);
  const resolve = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'ignore',
  });
  expect(resolve.status).toBe(200);
  expect(resolve.body.run).toMatchObject({ status: 'done' });
  expect(resolve.body.chapter.content).toBe(PASS_TEXT); // 正文未被自动轮改写
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(draftCallsBefore); // 零新增 draft 调用
});

it('quote 定位失败的冲突跳过自动重写，直接进挂起队列（#165 review 边界）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: '这句引文根本不在正文里', explanation: '定位不到的矛盾', factHint: '' }]),
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  // 定位失败 → 自动轮跳过重写（轮次被消耗）→ 冲突照常建项挂起等人工
  expect(res.body.run).toMatchObject({ status: 'suspended', semanticFixRounds: 1 });
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(1); // 无重写调用
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
});

it('修事实预览：extract 路由未配置返回 409 且无副作用（#165 review 边界）', async () => {
  const llm = new FakeLLM({
    respond: {
      draft: draftResult(PASS_TEXT),
      verify: semanticResult([{ quote: SEM_QUOTE_OLD, explanation: '矛盾', factHint: '', confidence: 'high' }]),
    },
    respondSequence: { draft: [draftResult(PASS_TEXT), draftResult(SEM_QUOTE_OLD)] },
    // 不配置 extract 路由
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);

  const res = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve-fact-preview`, {});
  expect(res.status).toBe(409);
  // 事实库未被写入任何提案行（预览只读）
  const states = env.db.prepare('SELECT COUNT(*) AS count FROM character_states').get();
  expect(states.count).toBe(1); // 仅 seedPipelineBook 的种子行
});

// ---------- 字数轮（#169） ----------

/** 超长正文（547 字 > 目标 300 的 1.5 倍带）：PASS_TEXT + 长短悬殊、词汇多变的行军段落
 *  （须通过 8 维检测——句长波动/词汇多样性/复读率等，字数轮才能轮到它） */
const OVERLONG_TEXT =
  PASS_TEXT +
  [
    '「斥候来报，西坡发现三点火光，疑似伏兵。」',
    '他按住剑柄，指节因用力而微微发白。',
    '走。',
    '「传令，后军改走浅滩，辎重一律弃半，天亮前必须过河。」',
    '一名老卒蹲在车轮旁默默磨着箭簇，谁也不看。',
    '远处传来一声凄厉的鹰唳，久久不散。',
    '「将军，末将愿领死士夜袭敌营，踏平黑风寨！」',
    '营地的篝火被压得很低。',
    '地图上那道红色的墨迹仍未干透，像一道未愈的伤口横在北境。',
    '「即日起全军减炊两成，违者军法处置，绝不姑息。」',
    '他望着天上残月，忽然想起很多年前的那场雪，以及父亲临终前攥着他手说的那句话：北境的雪落到第七场时，就会有故人的消息从关外传来。',
    '马蹄声碎，斥候分队依次没入夜色。',
    '「把伤员挪到辎重车上去，轻装行军。」',
    '火折子明灭之间，沙盘上的旗标换了两处。',
    '副将欲言又止，终究只应了一声诺。',
  ].join('');

it('篇幅超限先自动压缩一轮：修掉直接提交，零挂起（#169）', async () => {
  const llm = new FakeLLM({
    respond: {
      verify: semanticResult([]),
    },
    respondSequence: {
      // 第 1 次 draft=超长正文；第 2 次=压缩轮产物（回到目标带内）；verify 两轮均干净
      draft: [draftResult(OVERLONG_TEXT), draftResult(PASS_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'done', lengthFixRounds: 1 });
  expect(res.body.chapter.content).toBe(PASS_TEXT);
  // 全程无挂起项
  const all = await env.request.get(`/api/books/${bookId}/suspensions`);
  expect(all.body.items).toHaveLength(0);
  // 压缩 prompt 携带章纲、目标字数与正文
  const compressCall = llm.calls.filter((call) => call.task === 'draft')[1]!;
  const compressUser = compressCall.req.messages[1]!.content;
  expect(compressCall.req.messages[0]!.content).toContain('压缩');
  expect(compressUser).toContain('【本章大纲】');
  expect(compressUser).toContain('【目标字数】约 300 字');
  expect(compressUser).toContain('【事实快照');
  expect(compressUser).toContain(OVERLONG_TEXT);
});

it('压缩一轮仍超限：建篇幅挂起（#169）', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: {
      // 压缩产物仍超长（模拟修不掉）
      draft: [draftResult(OVERLONG_TEXT), draftResult(OVERLONG_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);

  const res = await generate(env, bookId);
  expect(res.status).toBe(200);
  expect(res.body.run).toMatchObject({ status: 'suspended', lengthFixRounds: 1 });
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ source: 'detection', title: '篇幅超出目标区间' });
  expect(items[0].detail).toMatchObject({ lengthCheck: true, fullText: true });
  expect(items[0].reason).toContain('目标约 300 字');
});

it('auto 预设下篇幅挂起仍停人：不进检测自动放行名单（#169 grill 裁决）', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: {
      draft: [draftResult(OVERLONG_TEXT), draftResult(OVERLONG_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await setConfig(env.request, { mode: 'auto', autoRunLimit: 5 });

  const res = await generate(env, bookId);
  expect(res.body.run).toMatchObject({ status: 'suspended' });
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  expect(items[0].detail).toMatchObject({ lengthCheck: true }); // 未被 auto-ignore
});

it('篇幅挂起 ignore 放行：作者接受当前篇幅 → run commit 不死锁（#169 review P0-1）', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]) },
    respondSequence: {
      draft: [draftResult(OVERLONG_TEXT), draftResult(OVERLONG_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);
  expect(item.detail).toMatchObject({ lengthCheck: true });

  // 作者「忽略放行」= 接受当前篇幅：run 必须 commit（pending=0 时不得再挂起）
  const resolve = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'ignore',
  });
  expect(resolve.status).toBe(200);
  expect(resolve.body.run).toMatchObject({ status: 'done' });
  expect(resolve.body.chapter.content).toBe(OVERLONG_TEXT); // 正文原样提交
  expect(await pendingSuspensions(env, bookId)).toHaveLength(0);
});

it('篇幅项一键重写后仍超带：重建挂起而非死锁（#169 review P1-2）', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), draft: draftResult(OVERLONG_TEXT) },
    respondSequence: {
      draft: [draftResult(OVERLONG_TEXT), draftResult(OVERLONG_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);

  // 一键重写（产物仍超带）：rewrite 不抑制重建——新篇幅挂起必须出现，run 不得挂死
  const rewrite = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/rewrite`, {});
  expect(rewrite.status).toBe(200);
  expect(rewrite.body.run).toMatchObject({ status: 'suspended', lengthFixRounds: 2 }); // 自动压缩 1 + 人工重写 1
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  expect(items[0].detail).toMatchObject({ lengthCheck: true, current: OVERLONG_TEXT.length });
});

it('重新生成重置 lengthFixRounds：每次生成都保有压缩轮机会（#169 review P1-3）', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), draft: draftResult(PASS_TEXT) },
    respondSequence: {
      // 第一次生成：压缩轮产物落带；重新生成：超长草稿再次触发压缩轮
      draft: [draftResult(OVERLONG_TEXT), draftResult(PASS_TEXT), draftResult(OVERLONG_TEXT), draftResult(PASS_TEXT)],
      verify: [semanticResult([]), semanticResult([]), semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  const first = await generate(env, bookId);
  expect(first.body.run).toMatchObject({ status: 'done', lengthFixRounds: 1 });

  const second = await generate(env, bookId); // done 章 重新生成 = 全新 run
  expect(second.body.run).toMatchObject({ status: 'done', lengthFixRounds: 1 }); // 轮次已归零并再次用满
  expect(second.body.chapter.content).toBe(PASS_TEXT);
});

it('ignore 接受按文本作用域：换稿重写后超带重建而非静默放行（#169 review P0-1 作用域）', async () => {
  const SHORTER_OVERLONG = OVERLONG_TEXT + '他还记得那年北境的第一场雪来得格外早，军中的粮道因此改了三次。'; // 不同长度的新超长文
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), draft: draftResult(OVERLONG_TEXT) },
    respondSequence: {
      draft: [draftResult(OVERLONG_TEXT), draftResult(OVERLONG_TEXT)],
      verify: [semanticResult([]), semanticResult([])],
    },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  await generate(env, bookId);
  const [item] = await pendingSuspensions(env, bookId);

  // ignore 接受当前文本 → commit
  const resolve = await env.request.post(`/api/books/${bookId}/chapters/1/suspensions/${item.id}/resolve`, {
    resolution: 'ignore',
  });
  expect(resolve.body.run).toMatchObject({ status: 'done' });

  // 重新生成且正文不同（换章纲重写的场景）：旧 ignore 只作用于被接受的旧文本——
  // 新文本（不同指纹）超带时篇幅项必须重建，而非静默放行
  const OVERLONG_V2 = OVERLONG_TEXT + ' supplementary tail。'; // 不同指纹、仍超带
  llm.script.respondSequence = { draft: [draftResult(SHORTER_OVERLONG), draftResult(OVERLONG_V2)] };
  llm.script.respond.verify = semanticResult([]);
  const res = await generate(env, bookId);
  if (res.body.run.status !== 'suspended') {
    const all = (await env.request.get(`/api/books/${bookId}/suspensions`)).body.items;
    expect.unreachable('DEBUG2::' + JSON.stringify({ run: res.body.run.status, lfr: res.body.run.lengthFixRounds, len: (res.body.chapter?.content ?? '').length, all: all.map((i: { title: string; status: string; resolution: string; detail: { current?: number } }) => [i.title, i.status, i.resolution, i.detail.current]) }));
  }
  expect(res.body.run).toMatchObject({ status: 'suspended' });
  const items = await pendingSuspensions(env, bookId);
  expect(items).toHaveLength(1);
  // 重建项携带当前文本（压缩产物 OVERLONG_V2）的长度与指纹；被 ignore 的旧文本指纹不作用
  expect(items[0].detail).toMatchObject({ lengthCheck: true, current: OVERLONG_V2.length });
  expect(items[0].detail.fingerprint).not.toBe(textFingerprint(OVERLONG_TEXT));
});

it('过短章节不走压缩轮（方向相反无意义）：直接建项交人工（#169 review P2-3）', async () => {
  const llm = new FakeLLM({
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) },
  });
  const { env, bookId } = await seedPipelineBook(llm);
  // 目标章长调大到 400 → 容忍带 240~600：标准夹具 PASS_TEXT（225 字）落入「过短」侧
  //（8 维全过，只有字数不达标）
  const patch = await env.request.patch(`/api/books/${bookId}`, { targetChapterLength: 400 });
  expect(patch.status).toBe(200);

  const res = await generate(env, bookId);
  expect(res.body.run).toMatchObject({ status: 'suspended', lengthFixRounds: 0 }); // 零压缩尝试
  expect(llm.calls.filter((call) => call.task === 'draft')).toHaveLength(1); // 仅初始 draft
  const items = await pendingSuspensions(env, bookId);
  if (items.length !== 1) {
    const all = (await env.request.get(`/api/books/${bookId}/suspensions`)).body.items;
    expect.unreachable('DEBUG3::' + JSON.stringify(all.map((i: { title: string; reason: string; status: string; round: number }) => [i.title, i.status, i.round, i.reason])));
  }
  expect(items).toHaveLength(1);
  expect(items[0].reason).toContain('低于');
});

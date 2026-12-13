import { expect, it } from 'vitest';
import { FakeLLM } from '../src/llm/fake';
import { STILL_BAD_REWRITE, FAIL_TEXT, PASS_TEXT, semanticResult, draftResult } from './text-fixtures';
import { batchAndWait, configureRoute, createTestApp, generateAndWait, seedBook, seedChapterOutline, seedRelation, seedVolume } from './helpers';

/**
 * 批量裁决端点（D4 #70）：收件箱勾选一次处理，决议逐条落库、按章续跑一次。
 * 挂起夹具走真实管线（协作预设 + 检测 2 轮不达标 → 挂起），不手插 DB。
 */

/** 挂起一章（检测 2 轮不达标）并返回 pending 项 */
async function seedSuspendedChapter(llm: FakeLLM, bookTitle: string) {
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);
  const volume = await seedVolume(request, book.id);
  const outline = await seedChapterOutline(request, book.id, volume.id, { title: `第一章 测试` });
  await request.post(`/api/books/${book.id}/outlines/chapters/${outline.id}/status`, { status: 'approved' });
  for (const task of ['draft', 'verify', 'extract'] as const) await configureRoute(request, task);
  await seedRelation(request, book.id);

  const gen = await generateAndWait(env, book.id, 1);
  expect(gen.status).toBe(200);
  expect(gen.body.run).toMatchObject({ status: 'suspended' });
  return { env, bookId: book.id };
}

it('批量裁决：同章全部 pending 一次放行，单次续跑直接 commit', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), extract: { content: '{"characterStates":[],"relations":[],"timeline":[],"foreshadows":[]}', model: 'fake-extract' } },
    respondSequence: { draft: [draftResult(FAIL_TEXT), draftResult(STILL_BAD_REWRITE), draftResult(STILL_BAD_REWRITE)] },
  });
  const { env, bookId } = await seedSuspendedChapter(llm, '批量放行书');

  const items = (await env.request.get(`/api/books/${bookId}/suspensions?status=pending`)).body.items as Array<{ id: number; idx: number }>;
  expect(items.length).toBeGreaterThan(0);

  const res = await env.request.post(`/api/books/${bookId}/suspensions/resolve-batch`, {
    items: items.map((item) => ({ idx: item.idx, sid: item.id })),
    resolution: 'ignore',
  });
  expect(res.status).toBe(200);
  expect(res.body.resolved).toBe(items.length);
  expect(res.body.errors).toEqual([]);
  expect(res.body.chapters[0]).toMatchObject({ idx: 1, pending: 0 });
  expect(res.body.chapters[0].run).toMatchObject({ status: 'done' }); // 单次续跑即 commit

  const chapter = env.db.prepare('SELECT COUNT(*) AS count FROM chapters WHERE idx = 1').get() as { count: number };
  expect(chapter.count).toBe(1);
});

it('批量裁决：部分失败单列（已处理项 409 不阻塞其余），resolution=fact 可用', async () => {
  const llm = new FakeLLM({
    respond: { verify: semanticResult([]), extract: { content: '{"characterStates":[],"relations":[],"timeline":[],"foreshadows":[]}', model: 'fake-extract' } },
    respondSequence: { draft: [draftResult(FAIL_TEXT), draftResult(STILL_BAD_REWRITE), draftResult(STILL_BAD_REWRITE)] },
  });
  const { env, bookId } = await seedSuspendedChapter(llm, '批量部分失败书');

  // 追加一条 pending（真实管线对该夹具只产 1 条检测项；部分失败场景需要 2 条）
  env.db
    .prepare(
      "INSERT INTO pipeline_suspensions (book_id, idx, source, title, reason, detail, round, status) VALUES (?, 1, 'detection', '额外维度', '虚构维度未达标（夹具）', '{}', 2, 'pending')"
    )
    .run(bookId);

  const items = (await env.request.get(`/api/books/${bookId}/suspensions?status=pending`)).body.items as Array<{ id: number; idx: number }>;
  expect(items.length).toBe(2);

  // 先手动处理第一条 → 同章仍有 1 条 pending，不触发续跑
  const first = items[0]!;
  await env.request.post(`/api/books/${bookId}/chapters/${first.idx}/suspensions/${first.id}/resolve`, { resolution: 'ignore' });
  expect(env.db.prepare('SELECT COUNT(*) AS count FROM chapters').get()).toMatchObject({ count: 0 });

  const res = await env.request.post(`/api/books/${bookId}/suspensions/resolve-batch`, {
    items: items.map((item) => ({ idx: item.idx, sid: item.id })),
    resolution: 'fact',
  });
  expect(res.status).toBe(200);
  expect(res.body.errors).toHaveLength(1);
  expect(res.body.errors[0]).toMatchObject({ idx: first.idx, sid: first.id });
  expect(res.body.resolved).toBe(items.length - 1);
  // 剩余项已全部落 fact 决议 → 续跑 commit
  expect(res.body.chapters[0]).toMatchObject({ idx: 1, pending: 0 });
  expect(res.body.chapters[0].run).toMatchObject({ status: 'done' });
});

it('批量裁决入参校验：空列表 400、rewrite 不在批量范围', async () => {
  const llm = new FakeLLM({ respond: { draft: draftResult(PASS_TEXT), verify: semanticResult([]) } });
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);

  const empty = await request.post(`/api/books/${book.id}/suspensions/resolve-batch`, { items: [], resolution: 'ignore' });
  expect(empty.status).toBe(400);

  const rewrite = await request.post(`/api/books/${book.id}/suspensions/resolve-batch`, {
    items: [{ idx: 1, sid: 1 }],
    resolution: 'rewrite',
  });
  expect(rewrite.status).toBe(400);
});

it('连跑挂起后批量裁决 → 手动继续连跑恢复（#70 /batch 继续连跑语义）', async () => {
  const conflicts = [{ quote: '皇帝在金銮殿上抚掌大笑，当场赐下蟒袍玉带。', explanation: '皇帝已被软禁', factHint: '' }];
  const llm = new FakeLLM({
    // respond.verify：#165 自动修复轮的复检回落——仍报同一矛盾 → 语义轮用尽 → 挂起
    respond: { draft: draftResult(PASS_TEXT), verify: semanticResult(conflicts), extract: { content: '{"characterStates":[],"relations":[],"timeline":[],"foreshadows":[]}', model: 'fake-extract' } },
    respondSequence: { verify: [semanticResult([]), semanticResult(conflicts)] },
  });
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);
  const volume = await seedVolume(request, book.id);
  for (let i = 1; i <= 3; i++) {
    const outline = await seedChapterOutline(request, book.id, volume.id, { title: `第${i}章 夜战${i}` });
    await request.post(`/api/books/${book.id}/outlines/chapters/${outline.id}/status`, { status: 'approved' });
  }
  for (const task of ['draft', 'verify', 'extract'] as const) await configureRoute(request, task);
  await request.put('/api/settings/pipeline', { mode: 'auto', autoRunLimit: 5 });

  const stopped = await batchAndWait(env, book.id);
  expect(stopped.body.stopped).toMatchObject({ reason: 'suspended', idx: 2 }); // semantic 停人（auto 模式不自动放行）

  const items = (await request.get(`/api/books/${book.id}/suspensions?status=pending`)).body.items as Array<{ id: number; idx: number }>;
  const resolve = await request.post(`/api/books/${book.id}/suspensions/resolve-batch`, {
    items: items.map((item) => ({ idx: item.idx, sid: item.id })),
    resolution: 'ignore',
  });
  expect(resolve.body.chapters[0].run).toMatchObject({ status: 'done' }); // 第 2 章提交

  llm.script.respond = {
    draft: draftResult(PASS_TEXT),
    verify: semanticResult([]),
    extract: { content: '{"characterStates":[],"relations":[],"timeline":[],"foreshadows":[]}', model: 'fake-extract' },
  };
  const resumed = await batchAndWait(env, book.id);
  expect(resumed.body.completedIdx).toEqual([3]); // 继续连跑从第 3 章
});

it('auto 预设：检测自动放行后语义挂起仍停人，批量裁决后续跑放行（防死锁路径）', async () => {
  const conflicts = [{ quote: '皇帝在金銮殿上抚掌大笑，当场赐下蟒袍玉带。', explanation: '皇帝已被软禁', factHint: '' }];
  const extractPayload = { content: '{"characterStates":[],"relations":[],"timeline":[],"foreshadows":[]}', model: 'fake-extract' };
  const llm = new FakeLLM({
    // respond.verify/draft：#165 自动修复轮的复检/重写回落——仍报同一矛盾 → 语义轮用尽 → 挂起
    respond: { draft: draftResult(STILL_BAD_REWRITE), verify: semanticResult(conflicts), extract: extractPayload },
    respondSequence: {
      draft: [draftResult(FAIL_TEXT), draftResult(STILL_BAD_REWRITE), draftResult(STILL_BAD_REWRITE)],
      verify: [semanticResult([]), semanticResult([]), semanticResult(conflicts)],
    },
  });
  const env = createTestApp(llm);
  const { request } = env;
  const book = await seedBook(request);
  const volume = await seedVolume(request, book.id);
  const outline = await seedChapterOutline(request, book.id, volume.id, { title: '第一章 测试' });
  await request.post(`/api/books/${book.id}/outlines/chapters/${outline.id}/status`, { status: 'approved' });
  for (const task of ['draft', 'verify', 'extract'] as const) await configureRoute(request, task);
  await request.put('/api/settings/pipeline', { mode: 'auto', autoRunLimit: 5 });

  const stopped = await batchAndWait(env, book.id);
  // 检测类被闸门自动放行（不计入 stopped），semantic 冲突挂起停人
  expect(stopped.body.stopped).toMatchObject({ reason: 'suspended', idx: 1 });
  const pending = (await request.get(`/api/books/${book.id}/suspensions?status=pending`)).body.items as Array<{ id: number; idx: number; source: string }>;
  expect(pending).toHaveLength(1);
  expect(pending[0]!.source).toBe('semantic');

  // 批量放行 semantic → 续跑：检测闸门走「当前轮已全部裁决」放行路径，语义矛盾已消除 → commit
  const resolve = await request.post(`/api/books/${book.id}/suspensions/resolve-batch`, {
    items: pending.map((item) => ({ idx: item.idx, sid: item.id })),
    resolution: 'ignore',
  });
  expect(resolve.body.chapters[0].run).toMatchObject({ status: 'done' });
  const chapters = env.db.prepare('SELECT COUNT(*) AS count FROM chapters').get() as { count: number };
  expect(chapters.count).toBe(1);
});

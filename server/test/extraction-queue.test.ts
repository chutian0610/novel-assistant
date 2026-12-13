import { expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResult, TaskType } from '../src/llm/types';
import { LLMError } from '../src/llm/types';
import { FakeLLM } from '../src/llm/fake';
import { settleAllOrphans } from '../src/references/extract-runner';
import { configureRoute, createTestApp, extractResult, extractQueue, runExtractTask, seedMaterial, seedReference, waitExtractRunSettled, type TestExtractionItem } from './helpers';

const CHAPTER_1_ITEMS = [
  { type: 'setting', title: '玄天宗', content: '北境头号宗门，掌门陆沉舟。', payload: { category: '势力' } },
  { type: 'trope', title: '灭门开局', content: '主角开场被卷入灭门之祸。', payload: { structure: '危机前置' } },
  { type: 'style', title: '雪夜行军', content: '风雪掠过旷野，他勒住缰绳。', payload: { rhythm: '短句为主' } },
];

it('未配置 extract 路由：发起 202，任务 failed 收尾且不残留「抽取中」（#124）', async () => {
  const env = createTestApp();
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  const res = await env.request.post(`/api/references/${reference.id}/extract`, {});
  expect(res.status).toBe(202);
  expect(res.body.runId).toBeGreaterThan(0);
  const run = await runExtractTask(env.request, reference.id);
  expect(run.status).toBe('done');
  expect(run.summary?.stoppedReason).toBe('failed');
  expect(run.summary?.errorMessage).toContain('extract');
  // 失败收尾后页面不残留「抽取中」
  const detail = await env.request.get(`/api/references/${reference.id}`);
  expect(detail.body.extracting).toBe(false);
});

// ---------- 拆书任务生命周期（#124 后台化，runs 表权威状态） ----------

/** 挂起型 FakeLLM：首次 complete 阻塞到 open()，制造「任务 running」的可观测窗口 */
class GatedLLM extends FakeLLM {
  private release: (() => void) | undefined;
  readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  open(): void {
    this.release?.();
  }

  override async complete(task: TaskType, req: ChatRequest): Promise<ChatResult> {
    await this.gate;
    return super.complete(task, req);
  }
}

it('任务 running 时 extracting=true 可见，收尾后归 false（#124/#120）', async () => {
  const llm = new GatedLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };

  // 发起（202 立即返回，worker 挂在首次 LLM 调用上 = 任务 running）
  const launch = await env.request.post(`/api/references/${reference.id}/extract`, {});
  expect(launch.status).toBe(202);
  await vi.waitFor(async () => {
    const probe = await env.request.get(`/api/references/${reference.id}`);
    expect(probe.body.extracting).toBe(true);
  });

  const detail = await env.request.get(`/api/references/${reference.id}`);
  expect(detail.body.extracting).toBe(true);
  const list = await env.request.get('/api/references');
  expect(list.body.items[0]!.extracting).toBe(true);

  // 轮询端点：running + 无汇总
  const running = await env.request.get(`/api/references/${reference.id}/extract-run`);
  expect(running.body.run).toMatchObject({ status: 'running', summary: null });

  llm.open();
  const settled = await waitExtractRunSettled(env.request, reference.id);
  expect(settled.status).toBe('done');
  expect(settled.summary?.stoppedReason).toBe('completed');
  expect(settled.summary?.processedChapters).toBe(1);
  const after = await env.request.get(`/api/references/${reference.id}`);
  expect(after.body.extracting).toBe(false);
  expect((await env.request.get('/api/references')).body.items[0]!.extracting).toBe(false);
});

it('同书任务 running 时再发起 409，不同书互不影响（#124/#120）', async () => {
  const llm = new GatedLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const busy = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }], '守卫·在抽书');
  const other = await seedReference(env.request, [{ title: '第一章 乙', content: '乙章正文。' }], '守卫·另一本');
  env.llm.script.respondSequence = {
    extract: [
      extractResult(CHAPTER_1_ITEMS),
      extractResult([{ type: 'setting', title: '乙设定', content: '乙内容', payload: {} }]),
      extractResult([{ type: 'setting', title: '甲章补', content: '甲章补内容。', payload: {} }]),
    ],
  };

  // 发起 busy 任务并挂起在首次 LLM 调用（保持 running）
  await env.request.post(`/api/references/${busy.id}/extract`, {});
  await vi.waitFor(async () => {
    const probe = await env.request.get(`/api/references/${busy.id}`);
    expect(probe.body.extracting).toBe(true);
  });

  // 同书重复发起 → 409（活跃任务预检；并发窗口由部分唯一索引兜底）
  const duplicate = await env.request.post(`/api/references/${busy.id}/extract`, {});
  expect(duplicate.status).toBe(409);
  expect(duplicate.body.error).toContain('正在抽取中');
  // 守卫路径不影响运行中任务：页面继续显示抽取中
  expect((await env.request.get(`/api/references/${busy.id}`)).body.extracting).toBe(true);

  // 不同书照常发起（其 worker 挂在同一 gate 上,不阻塞 202 返回）
  const otherLaunch = await env.request.post(`/api/references/${other.id}/extract`, {});
  expect(otherLaunch.status).toBe(202);

  // 放行挂起，两个任务各自收尾
  llm.open();
  const otherRun = await waitExtractRunSettled(env.request, other.id);
  expect(otherRun.status).toBe('done');
  expect(otherRun.summary?.stoppedReason).toBe('completed');
  const busyRun = await waitExtractRunSettled(env.request, busy.id);
  expect(busyRun.status).toBe('done');
  expect(busyRun.summary?.stoppedReason).toBe('completed');
});

it('停止接口：running → stopping → worker 批界收尾（#124）', async () => {
  const llm = new GatedLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  // 7 章 > 单批 5:第一批完成后批界检查 stopping 才可见(全批抽完的书以 completed 收尾,语义正确)
  const reference = await seedReference(
    env.request,
    Array.from({ length: 7 }, (_, i) => ({ title: `第${['一', '二', '三', '四', '五', '六', '七'][i]}章`, content: `${i + 1}章正文。` }))
  );
  env.llm.script.respondSequence = {
    extract: Array.from({ length: 5 }, () => extractResult([{ type: 'setting', title: '条目', content: '内容。', payload: {} }])),
  };

  const launch = await env.request.post(`/api/references/${reference.id}/extract`, {});
  expect(launch.status).toBe(202);
  await vi.waitFor(async () => {
    const probe = await env.request.get(`/api/references/${reference.id}`);
    expect(probe.body.extracting).toBe(true);
  });

  const stop = await env.request.post(`/api/references/${reference.id}/extract/stop`, {});
  expect(stop.status).toBe(200);
  expect(stop.body.status).toBe('stopping');

  llm.open();
  const run = await waitExtractRunSettled(env.request, reference.id);
  expect(run.status).toBe('done');
  expect(run.summary?.stoppedReason).toBe('stopped');
  expect(run.summary?.processedChapters).toBe(5); // 第一批完成,第二批未发起
  expect((await env.request.get(`/api/references/${reference.id}`)).body.extracting).toBe(false);
});

it('进程重启清理：遗留 running 标 interrupted，重新发起即续跑（#124）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };
  // 直库模拟上一进程遗留的 running 行（进程内注册表随重启清空 → orphan）
  env.db.prepare("INSERT INTO reference_extract_runs (reference_id, status) VALUES (?, 'running')").run(reference.id);
  settleAllOrphans(env.db);

  // extracting 投影归 false;轮询端点报 interrupted（orphan 惰性收口同路径）
  expect((await env.request.get(`/api/references/${reference.id}`)).body.extracting).toBe(false);
  const orphan = await env.request.get(`/api/references/${reference.id}/extract-run`);
  expect(orphan.body.run).toMatchObject({ status: 'interrupted' });
  expect(orphan.body.run.stopMessage).toContain('重启');

  // 重新发起即续跑（断点在章节 extract_status）
  const rerun = await runExtractTask(env.request, reference.id);
  expect(rerun.summary?.stoppedReason).toBe('completed');
  expect((await extractQueue(env.request, reference.id, 'pending')).total).toBeGreaterThan(0);
});

it('并发双发起恰一个成功：预检同步原子,后到者 409（#124）', async () => {
  const llm = new GatedLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };
  // GatedLLM 保持首个任务 running(无 LLM 的任务收尾过快,窗口不存在);预检+INSERT 同步原子,
  // 后到请求的预检必然看到活跃任务 → 恰一个 202 一个 409
  const [a, b] = await Promise.all([
    env.request.post(`/api/references/${reference.id}/extract`, {}),
    env.request.post(`/api/references/${reference.id}/extract`, {}),
  ]);
  expect([a.status, b.status].sort()).toEqual([202, 409]);
  llm.open();
  await waitExtractRunSettled(env.request, reference.id);
});

it('无进行中任务时停止返回 409（#124）', async () => {
  const env = createTestApp();
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  const stop = await env.request.post(`/api/references/${reference.id}/extract/stop`, {});
  expect(stop.status).toBe(409);
  expect(stop.body.error).toContain('没有进行中');
});

it('FakeLLM 脚本化响应抽取：条目入队、章节标记完成、溯源上下文进入 prompt', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 北境', content: '北境的雪原上，少年第一次握剑。' }]);
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };

  const run = await runExtractTask(env.request, reference.id);
  expect(run.summary).toMatchObject({ stoppedReason: 'completed', processedChapters: 1 });

  // LLM 接缝：任务为 extract，prompt 携带章节标题与正文
  expect(env.llm.calls).toHaveLength(1);
  expect(env.llm.calls[0]!.task).toBe('extract');
  expect(env.llm.calls[0]!.req.messages.some((m) => m.content.includes('第一章 北境'))).toBe(true);
  expect(env.llm.calls[0]!.req.messages.some((m) => m.content.includes('北境的雪原'))).toBe(true);

  // 章节状态与队列
  const detail = (await env.request.get(`/api/references/${reference.id}`)).body;
  expect(detail.chapters[0]!.extractStatus).toBe('done');
  expect(detail.extractedCount).toBe(1);

  const queue = await extractQueue(env.request, reference.id, 'pending');
  expect(queue.total).toBe(3);
  expect(queue.items.map((i: TestExtractionItem) => [i.type, i.title])).toEqual([
    ['setting', '玄天宗'],
    ['trope', '灭门开局'],
    ['style', '雪夜行军'],
  ]);
  expect(queue.items.every((i: TestExtractionItem) => i.chapterTitle === '第一章 北境')).toBe(true);
  expect(queue.items.every((i: TestExtractionItem) => i.conflict === null && i.status === 'pending')).toBe(true);
});

it('大文件分章后抽取可断点续跑：limit 控制批量，失败章节保持 pending 可重试', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [
    { title: '第一章 甲', content: '甲。' },
    { title: '第二章 乙', content: '乙。' },
    { title: '第三章 丙', content: '丙。' },
  ]);
  env.llm.script.respondSequence = {
    extract: [extractResult(CHAPTER_1_ITEMS), extractResult([]), new LLMError('模拟供应商超时')],
  };

  const first = await runExtractTask(env.request, reference.id);
  expect(first.summary?.stoppedReason).toBe('failed');
  expect(first.summary?.failedChapters).toHaveLength(1);
  expect(first.summary?.failedChapters[0]).toMatchObject({ chapterTitle: '第三章 丙', error: expect.stringContaining('超时') });

  // 断点续跑：只有失败章仍 pending，重发新任务单独补抽成功（已抽章不重抽）
  env.llm.script.respondSequence = { extract: [extractResult([{ type: 'setting', title: '丙章设定', content: '丙章内容。' }])] };
  const retry = await runExtractTask(env.request, reference.id);
  expect(retry.summary?.stoppedReason).toBe('completed');
  expect(retry.summary?.processedChapters).toBe(1);

  const detail = (await env.request.get(`/api/references/${reference.id}`)).body;
  expect(detail.chapters.every((c: { extractStatus: string }) => c.extractStatus === 'done')).toBe(true);
  expect(((await env.request.get('/api/references')).body as { items: { extractedCount: number }[] }).items[0]!.extractedCount).toBe(3);
});

it('LLM 返回非法 JSON 时该章失败且保持 pending', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = { extract: [{ content: '这不是 JSON', model: 'fake' }] };

  const run = await runExtractTask(env.request, reference.id);
  expect(run.summary?.failedChapters[0]!.error).toContain('JSON');
  expect(((await env.request.get(`/api/references/${reference.id}`)).body as { chapters: { extractStatus: string }[] }).chapters[0]!.extractStatus).toBe('pending');
});

it('LLM 条目混入非法项时仅丢弃非法项', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = {
    extract: [
      extractResult([
        ...CHAPTER_1_ITEMS.slice(0, 1),
        { type: 'plot', title: '未知类型', content: 'x' }, // 未知类型 → 丢弃
        { type: 'setting', title: '   ', content: '空标题' }, // 空标题 → 丢弃
        { type: 'setting', title: 'payload 非法', content: 'x', payload: { unknownKey: 'v', category: '人物' } }, // 未知 payload 键被剥除
        '不是对象', // 非对象 → 丢弃
      ]),
    ],
  };

  await runExtractTask(env.request, reference.id);
  const queue = await extractQueue(env.request, reference.id, 'pending');
  expect(queue.total).toBe(2); // 合法 setting + 剥除未知 payload 键的 setting;非法项丢弃
  const cleaned = queue.items[1] as TestExtractionItem;
  expect(cleaned.title).toBe('payload 非法');
  expect(cleaned.payload).toEqual({ category: '人物' });
});

it('确认入库自动带出处溯源，确认后条目归档', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 北境', content: '北境的雪。' }], '《参考书甲》');
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };
  await runExtractTask(env.request, reference.id);

  const queue = await extractQueue(env.request, reference.id, 'pending');
  const item = queue.items[0] as TestExtractionItem;

  const accepted = await env.request.post(`/api/extractions/${item.id}/accept`, {});
  expect(accepted.status).toBe(200);
  expect(accepted.body).toMatchObject({ status: 'accepted', resolution: 'new', materialId: accepted.body.materialId });
  expect(accepted.body.materialId).toBeGreaterThan(0);

  const material = await env.request.get(`/api/materials/${accepted.body.materialId}`);
  expect(material.status).toBe(200);
  expect(material.body).toMatchObject({
    type: 'setting',
    title: '玄天宗',
    payload: { category: '势力' },
    source: { kind: 'reference', book: '《参考书甲》', chapter: '第一章 北境' },
  });

  const afterQueue = await extractQueue(env.request, reference.id, 'pending');
  expect(afterQueue.total).toBe(2);
  expect((await extractQueue(env.request, reference.id, 'accepted')).total).toBe(1);
});

it('确认前可修改条目字段（按类型校验）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = { extract: [extractResult([{ type: 'setting', title: '原题', content: '原文。', payload: { category: '势力' } }])] };
  await runExtractTask(env.request, reference.id);
  const item = (await extractQueue(env.request, reference.id, 'pending')).items[0] as TestExtractionItem;

  expect((await env.request.patch(`/api/extractions/${item.id}`, { payload: { unknownKey: 'x' } })).status).toBe(400);

  const patched = await env.request.patch(`/api/extractions/${item.id}`, {
    title: '玄天宗（修订）',
    content: '修订后的介绍。',
    payload: { category: '人物' },
  });
  expect(patched.status).toBe(200);
  expect(patched.body).toMatchObject({ title: '玄天宗（修订）', payload: { category: '人物' } });
});

it('确认前修改 payload 按键合并：skeleton 只改一键不丢其余键', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = {
    extract: [
      extractResult([
        {
          type: 'skeleton',
          title: '废柴流骨骼',
          content: '黄金三章开局。',
          payload: { pacingCurve: '缓起陡升', volumeStructure: '四卷结构', archetypes: '隐忍主角' },
        },
      ]),
    ],
  };
  await runExtractTask(env.request, reference.id);
  const item = (await extractQueue(env.request, reference.id, 'pending')).items[0] as TestExtractionItem;

  const patched = await env.request.patch(`/api/extractions/${item.id}`, { payload: { pacingCurve: '压缩开局' } });
  expect(patched.status).toBe(200);
  expect(patched.body.payload).toEqual({
    pacingCurve: '压缩开局',
    volumeStructure: '四卷结构',
    archetypes: '隐忍主角',
  });
});

it('重名素材触发去重：未选择处理方式 409，三种处理方式均生效', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const existing = await seedMaterial(env.request, { type: 'setting', title: '玄天宗', payload: { category: '势力' } });
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = {
    extract: [extractResult([{ type: 'setting', title: '玄天宗', content: '拆书新发现：宗门密道。', payload: {} }])],
  };
  await runExtractTask(env.request, reference.id);
  const item = (await extractQueue(env.request, reference.id, 'pending')).items[0] as TestExtractionItem;

  // 队列里给出碰撞提示
  expect(item.conflict).toMatchObject({ materialId: existing.id, title: '玄天宗' });

  // 未选择处理方式 → 409
  const noResolution = await env.request.post(`/api/extractions/${item.id}/accept`, {});
  expect(noResolution.status).toBe(409);
  expect(noResolution.body.error).toContain('重名');

  // skip：不入库
  const skipped = await env.request.post(`/api/extractions/${item.id}/accept`, { resolution: 'skip' });
  expect(skipped.status).toBe(200);
  expect(skipped.body).toMatchObject({ status: 'accepted', resolution: 'skip', materialId: null });
  expect(((await env.request.get('/api/materials?type=setting')).body as { total: number }).total).toBe(1);
});

it('resolution=new 允许同名新建第二条素材', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  await seedMaterial(env.request, { type: 'setting', title: '玄天宗' });
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = {
    extract: [extractResult([{ type: 'setting', title: '玄天宗', content: '另一个平行世界的玄天宗。' }])],
  };
  await runExtractTask(env.request, reference.id);
  const item = (await extractQueue(env.request, reference.id, 'pending')).items[0] as TestExtractionItem;

  const accepted = await env.request.post(`/api/extractions/${item.id}/accept`, { resolution: 'new' });
  expect(accepted.status).toBe(200);
  expect(accepted.body.materialId).not.toBe(null);
  expect(((await env.request.get('/api/materials?type=setting')).body as { total: number }).total).toBe(2);
});

it('resolution=merge 追加内容、补齐 payload 缺键并把人工溯源升级为参考书溯源', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const existing = await seedMaterial(env.request, {
    type: 'setting',
    title: '玄天宗',
    content: '北境头号宗门。',
    payload: { category: '势力' },
    source: { kind: 'manual' },
    tags: ['宗门'],
  });
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = {
    extract: [extractResult([{ type: 'setting', title: '玄天宗', content: '拆书补充：宗门另有密道直通后山。', payload: {} }])],
  };
  await runExtractTask(env.request, reference.id);
  const item = (await extractQueue(env.request, reference.id, 'pending')).items[0] as TestExtractionItem;

  const accepted = await env.request.post(`/api/extractions/${item.id}/accept`, { resolution: 'merge' });
  expect(accepted.status).toBe(200);
  expect(accepted.body.materialId).toBe(existing.id);

  const merged = await env.request.get(`/api/materials/${existing.id}`);
  expect(merged.status).toBe(200);
  expect(merged.body.content).toContain('北境头号宗门。');
  expect(merged.body.content).toContain('宗门另有密道');
  expect(merged.body.content).toContain('（拆书出处：参考书·拆书测试 第一章 甲）'); // 合并路径的行内溯源标注
  expect(merged.body.payload).toEqual({ category: '势力' });
  expect(merged.body.source).toEqual({ kind: 'reference', book: '参考书·拆书测试', chapter: '第一章 甲' });
  expect(merged.body.tags).toEqual(['宗门']);
  expect(((await env.request.get('/api/materials?type=setting')).body as { total: number }).total).toBe(1);
});

it('拒绝条目后不再出现在待确认队列；重复处理已归档条目报错', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };
  await runExtractTask(env.request, reference.id);
  const queue = await extractQueue(env.request, reference.id, 'pending');
  const item = queue.items[0] as TestExtractionItem;

  expect((await env.request.post(`/api/extractions/${item.id}/reject`, {})).status).toBe(200);
  expect((await extractQueue(env.request, reference.id, 'pending')).total).toBe(2);
  expect((await extractQueue(env.request, reference.id, 'rejected')).total).toBe(1);

  expect((await env.request.post(`/api/extractions/${item.id}/accept`, { resolution: 'skip' })).status).toBe(409);
  expect((await env.request.patch(`/api/extractions/${item.id}`, { title: 'x' })).status).toBe(409);
  expect((await env.request.post(`/api/extractions/999/accept`, { resolution: 'skip' })).status).toBe(404);
});

it('批量通过：无冲突条目全部入库带溯源，重名条目跳过保持 pending（#128）', async () => {
  const env = createTestApp();
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 北境', content: '北境的雪。' }], '《参考书乙》');
  env.llm.script.respondSequence = { extract: [extractResult(CHAPTER_1_ITEMS)] };
  await runExtractTask(env.request, reference.id);

  // 预置与「玄天宗」同类型同名的全局素材 → 批量时该条目应被跳过
  await seedMaterial(env.request, { type: 'setting', title: '玄天宗' });

  const bulk = await env.request.post(`/api/references/${reference.id}/extractions/accept-all`, {});
  expect(bulk.status).toBe(200);
  expect(bulk.body.accepted).toBe(2);
  expect(bulk.body.conflicts).toEqual([{ id: expect.any(Number), title: '玄天宗' }]);
  // 测试环境未配置 embed 路由：两条入库素材同步均失败但只计数，不阻塞
  expect(bulk.body.embedFailed).toBe(2);

  // 入库素材溯源与单条 accept 同口径
  const materials = await env.request.get('/api/materials?type=trope');
  expect(materials.body.total).toBe(1);
  expect(materials.body.items[0]).toMatchObject({
    title: '灭门开局',
    source: { kind: 'reference', book: '《参考书乙》', chapter: '第一章 北境' },
  });

  // 冲突条目保持 pending，队列剩 1 条；再次批量通过 accepted=0
  const pending = await extractQueue(env.request, reference.id, 'pending');
  expect(pending.total).toBe(1);
  expect(pending.items[0]).toMatchObject({ title: '玄天宗', status: 'pending' });
  const second = await env.request.post(`/api/references/${reference.id}/extractions/accept-all`, {});
  expect(second.body.accepted).toBe(0);
  expect(second.body.conflicts).toHaveLength(1);
});

it('批量通过边界：未知参考书 404；空队列 accepted=0', async () => {
  const env = createTestApp();
  expect((await env.request.post('/api/references/999/extractions/accept-all', {})).status).toBe(404);

  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲。' }]);
  const empty = await env.request.post(`/api/references/${reference.id}/extractions/accept-all`, {});
  expect(empty.status).toBe(200);
  expect(empty.body).toMatchObject({ accepted: 0, conflicts: [], embedFailed: 0 });
});

// ---------- 解析失败重试（#130：M3.1 偶发截断 JSON，重试消化偶发故障） ----------

/** 悬挂键截断：parse.ts 括号补全救不回的形态（值缺失），稳定产出 ExtractionParseError */
const TRUNCATED_JSON = '{"materials":[{"type":"setting","title":"某设定","content":';

it('解析失败重试：首轮截断 JSON、次轮好响应 → 章成功落盘（#130）', async () => {
  process.env.EXTRACT_RETRY_DELAY_MS = '0';
  const llm = new FakeLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  llm.script.respondSequence = { extract: [{ content: TRUNCATED_JSON, model: 'fake' }, extractResult(CHAPTER_1_ITEMS)] };

  const settled = await runExtractTask(env.request, reference.id);
  expect(settled.status).toBe('done');
  expect(settled.summary?.stoppedReason).toBe('completed');
  expect(settled.summary?.processedChapters).toBe(1);
  // 首次解析失败 + 重试成功 = 2 次调用
  expect(llm.calls.filter((call) => call.task === 'extract')).toHaveLength(2);
  const detail = await env.request.get(`/api/references/${reference.id}`);
  expect(detail.body.extractedCount).toBe(1);
  delete process.env.EXTRACT_RETRY_DELAY_MS;
});

it('解析失败重试：连续坏响应耗尽尝试 → failed 收尾，错误保留（#130）', async () => {
  process.env.EXTRACT_RETRY_DELAY_MS = '0';
  const llm = new FakeLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  llm.script.respondSequence = {
    extract: [{ content: TRUNCATED_JSON, model: 'fake' }, { content: '这不是JSON', model: 'fake' }, { content: TRUNCATED_JSON, model: 'fake' }],
  };

  const settled = await runExtractTask(env.request, reference.id);
  expect(settled.summary?.stoppedReason).toBe('failed');
  expect(settled.summary?.failedChapters).toHaveLength(1);
  expect(settled.summary?.failedChapters[0]!.error).toContain('不是合法的抽取 JSON');
  // 3 次尝试全部打满
  expect(llm.calls.filter((call) => call.task === 'extract')).toHaveLength(3);
  // 失败章保持 pending 可续跑
  const detail = await env.request.get(`/api/references/${reference.id}`);
  expect(detail.body.extractedCount).toBe(0);
  delete process.env.EXTRACT_RETRY_DELAY_MS;
});

it('非解析错误不重试：LLMError 一次即 failed（#130）', async () => {
  process.env.EXTRACT_RETRY_DELAY_MS = '0';
  const llm = new FakeLLM();
  const env = createTestApp(llm);
  await configureRoute(env.request, 'extract');
  const reference = await seedReference(env.request, [{ title: '第一章 甲', content: '甲章正文。' }]);
  llm.script.respondSequence = { extract: [new LLMError('网关超时'), extractResult(CHAPTER_1_ITEMS)] };

  const settled = await runExtractTask(env.request, reference.id);
  expect(settled.summary?.stoppedReason).toBe('failed');
  expect(settled.summary?.failedChapters[0]!.error).toContain('网关超时');
  // 仅 1 次调用：非解析错误不进重试循环
  expect(llm.calls.filter((call) => call.task === 'extract')).toHaveLength(1);
  delete process.env.EXTRACT_RETRY_DELAY_MS;
});

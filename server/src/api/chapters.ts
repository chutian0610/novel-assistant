import { Hono } from 'hono';
import { z } from 'zod';
import { requireBook } from './books';
import { getDetectorConfig } from '../detectors/config';
import { analyzeText } from '../detectors/metrics';
import type { DB } from '../db/open';
import { deleteAutoFacts } from '../facts/store';
import { syncChapterBlockEmbeddings } from '../embeddings/store';
import { extractFacts } from '../facts/extract-facts';
import type { LLMProvider } from '../llm/types';
import { getPipelineConfig } from '../pipeline/config';
import { getPipelineQueue } from '../pipeline/batch';
import {
  getActiveTask,
  getLatestTask,
  requestStop,
  settleIfOrphan,
  startBatchTask,
  startSingleTask,
  type BatchRunRow,
  type BatchTaskScope,
} from '../pipeline/batch-runner';
import { deriveSummary } from '../pipeline/run';
import { settleFactSync } from '../pipeline/verify';
import {
  advanceRun,
  getChapter,
  getChapterId,
  getRun,
  getSnapshot,
  insertSnapshot,
  listChapters,
  listSnapshots,
  PIPELINE_STAGE_LABELS,
  PIPELINE_STATUS_LABELS,
  updateChapterContent,
  upsertChapterMetrics,
  toCompactRun,
  type CompactRun,
} from '../pipeline/store';
import { HttpError } from './errors';
import { parseBody, parseId, readJson } from './validate';

/** 章节编辑：正文非空（派生摘要与快照都以此为准） */
const chapterPatchSchema = z
  .object({ content: z.string().trim().min(1, '正文不能为空').max(500_000, '正文过长') })
  .strict();

const revertSchema = z.object({ snapshotId: z.number().int().positive() }).strict();

/** 章节列表项：章节 + 运行状态摘要（CompactRun 统一投影，不带注入视图等重负载） */
export interface ChapterListItem {
  idx: number;
  title: string;
  outlineId: number | null;
  summary: string;
  charCount: number;
  createdAt: string;
  updatedAt: string;
  run: CompactRun | null;
}

/**
 * 章节管线与写作台路由（T10 骨架 + T11 闭环）。
 * POST /books/:id/chapters/:idx/generate 启动/续跑 prepare→draft→verify→fix→commit
 * （闸门未过时挂起，经挂起队列裁决后由 rewrite/resolve 续跑）；
 * GET 列表与详情、PATCH 编辑正文（指标派生物同步重算）、POST revert 回退快照。
 */
export function chaptersRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  /** 活跃任务互斥（#67）：同书同时只允许一个生成任务（连跑或单章） */
  function requireNoActiveTask(bookId: number): void {
    const active = getActiveTask(db, bookId);
    if (active) {
      throw new HttpError(
        409,
        `已有生成任务进行中（任务 #${active.id}，${active.scope === 'batch' ? '连跑' : '单章'}）：等它收尾或先停止连跑，再发起新任务`
      );
    }
  }

  /** batch-run 行 → 轮询投影：summary 解 JSON，current 带当前章的管线阶段供进度显示 */
  function toBatchRunStatus(bookId: number, row: BatchRunRow) {
    const status = settleIfOrphan(db, row);
    const run = row.current_idx !== null ? getRun(db, bookId, row.current_idx) : null;
    return {
      id: row.id,
      scope: row.scope satisfies BatchTaskScope,
      status,
      targetIdx: row.target_idx,
      currentIdx: row.current_idx,
      stopMessage: row.stop_message,
      startedAt: row.created_at,
      finishedAt: row.finished_at,
      summary: row.summary ? (JSON.parse(row.summary) as Record<string, unknown>) : null,
      current: run ? { idx: row.current_idx, stage: run.stage, status: run.status } : null,
    };
  }

  app.get('/books/:id/chapters', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const items: ChapterListItem[] = listChapters(db, bookId).map((chapter) => {
      const run = getRun(db, bookId, chapter.idx);
      return {
        idx: chapter.idx,
        title: chapter.title,
        outlineId: chapter.outlineId,
        summary: chapter.summary,
        charCount: chapter.charCount,
        createdAt: chapter.createdAt,
        updatedAt: chapter.updatedAt,
        run: run ? toCompactRun(run) : null,
      };
    });
    return c.json({ items, total: items.length });
  });

  // 单章生成（#67 异步化）：202 返回任务 id，管线在进程内后台执行；
  // 前置缺失/阶段失败/闸门挂起都落 batch_runs.summary，前端经轮询端点呈现
  app.post('/books/:id/chapters/:idx/generate', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    requireNoActiveTask(bookId);
    return c.json({ runId: startSingleTask(db, llm, bookId, idx) }, 202);
  });

  app.get('/books/:id/chapters/:idx', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const chapterId = getChapterId(db, bookId, idx);
    const chapter = getChapter(db, bookId, idx);
    if (chapterId === null || !chapter) throw new HttpError(404, `书 ${bookId} 还没有第 ${idx} 章`);
    return c.json({ chapter, run: getRun(db, bookId, idx), snapshots: listSnapshots(db, chapterId) });
  });

  app.patch('/books/:id/chapters/:idx', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const { content } = parseBody(chapterPatchSchema, await readJson(c));
    const chapterId = getChapterId(db, bookId, idx);
    if (chapterId === null) throw new HttpError(404, `书 ${bookId} 还没有第 ${idx} 章`);
    assertRunSettled(db, bookId, idx);

    const summary = deriveSummary(content);
    db.transaction(() => {
      updateChapterContent(db, bookId, idx, content, summary);
      insertSnapshot(db, chapterId, content, summary, 'edit');
      // 旧稿的回灌事实随正文失效而清除（溯源不断裂），经「重新回灌」以新稿重建
      deleteAutoFacts(db, bookId, idx);
    })();
    // 指标派生物同步重算（纯检测，不走 LLM；语义报告随下次 verify 刷新）
    const detection = analyzeText(content, getDetectorConfig(db));
    upsertChapterMetrics(db, bookId, idx, {
      aiScore: detection.aiScore,
      confidence: detection.confidence,
      adjustedScore: detection.adjustedScore,
      wordCount: detection.wordCount,
      metrics: detection.metrics,
    });
    // 正文块向量随新稿重灌（失败静默：块缺失只影响呼应检索与查重）
    await syncChapterBlockEmbeddings(db, llm, bookId, idx);
    return c.json(getChapter(db, bookId, idx));
  });

  // ---------- 全自动连跑与批量队列视图（T13，ADR-0001 全自动预设） ----------

  // 连跑（#67 异步化：202 返回任务 id，循环脱离 HTTP 请求后台执行，页面离开不中断）。
  // 校验顺序：挂起阻塞（等作者裁决）→ 协作预设拒绝 → 活跃任务互斥（#67）→
  // #63 陈旧 running 启发式兜底（防并发连跑交叉写入，V4 实验实录：
  // 断点续跑误判旧批已结束，双 batch 并发踩踏）。
  app.post('/books/:id/chapters/batch-generate', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    // 互斥判定：suspended 一律阻塞（等作者裁决）；running 仅当 updated_at 距今 <10 分钟视为
    // 「另一个 batch 正在写」——超过 10 分钟的 running 是进程中断留下的陈旧断点，放行续跑
    // （issue #63 的锁不能误伤断点续跑：V4 实验实录，会话中断后 draft/running 断点被锁挡死）。
    // 比较必须走 julianday：库内时间戳是 ISO 格式（字面 'T' 分隔），与 datetime('now') 的空格
    // 格式做文本比较时 'T'>' ' 恒判新鲜，陈旧断点当天永远无法续跑（#157）
    const activeSuspended = db
      .prepare("SELECT idx, stage FROM pipeline_runs WHERE book_id = ? AND status = 'suspended' ORDER BY idx LIMIT 1")
      .get(bookId) as { idx: number; stage: string } | undefined;
    if (activeSuspended) {
      throw new HttpError(
        409,
        `第 ${activeSuspended.idx} 章挂起待裁决（${activeSuspended.stage}）：请先处理挂起队列，再发起连跑`
      );
    }
    const config = getPipelineConfig(db);
    if (config.mode !== 'auto') {
      throw new HttpError(
        409,
        '当前为协作预设（逐章审阅）：生成一章审一章，连跑仅在全自动预设下开放；可在设置中切换预设'
      );
    }
    requireNoActiveTask(bookId);
    // 「活跃 running」= 10 分钟内有写入（命中即拒绝）；未命中即陈旧断点，放行续跑
    const activeRunning = db
      .prepare(
        `SELECT idx, stage FROM pipeline_runs
         WHERE book_id = ? AND status = 'running'
           AND julianday(updated_at) >= julianday('now', '-10 minutes') ORDER BY idx LIMIT 1`
      )
      .get(bookId) as { idx: number; stage: string } | undefined;
    if (activeRunning) {
      throw new HttpError(
        409,
        `第 ${activeRunning.idx} 章正在生成中（${activeRunning.stage}，10 分钟内有活动）：并发连跑已拒绝；若确认无 batch 在跑，请等几分钟让活跃判定过期后重试`
      );
    }
    return c.json({ runId: startBatchTask(db, llm, bookId) }, 202);
  });

  // 任务轮询端点（#67）：活跃任务优先，否则最近一次（done/interrupted 的汇总卡数据源）
  app.get('/books/:id/batch-run', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const row = getActiveTask(db, bookId) ?? getLatestTask(db, bookId);
    return c.json({ run: row ? toBatchRunStatus(bookId, row) : null });
  });

  // 优雅停（#67）：写 stopping，当前章 commit 完整落盘后停（单章任务无章界，不可停）
  app.post('/books/:id/batch-run/stop', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const active = getActiveTask(db, bookId);
    if (active && active.scope !== 'batch') {
      throw new HttpError(409, '当前是单章生成任务，不可中断；等它收尾即可');
    }
    const row = requestStop(db, bookId);
    if (!row) throw new HttpError(404, '没有进行中的连跑任务');
    return c.json({ id: row.id, status: row.status });
  });

  // 批量队列视图：大纲树全位置 ⋈ 运行状态（含挂起/失败等未落稿断点），实时可见
  app.get('/books/:id/pipeline-queue', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    return c.json({ items: getPipelineQueue(db, bookId) });
  });

  // 手动事实回灌（T12）：回灌失败后的重试入口；仅对已落稿章节开放。
  // 回灌是 commit 旁路：此处 catch-all 落 extractError 返回 200 而非走 500 范式，
  // 与 commitWithFactSync 的「失败不阻塞、可重试」语义保持一致（编程错误同样可经重试暴露）
  app.post('/books/:id/chapters/:idx/extract', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const run = getRun(db, bookId, idx);
    if (!run || run.status !== 'done' || !getChapter(db, bookId, idx)) {
      throw new HttpError(404, `书 ${bookId} 还没有已落稿的第 ${idx} 章`);
    }
    let message: string | null = null;
    let facts: unknown = null;
    try {
      facts = await extractFacts(db, llm, bookId, idx);
    } catch (cause) {
      message = `事实回灌失败：${cause instanceof Error ? cause.message : String(cause)}`;
    }
    return c.json({ run: settleFactSync(db, bookId, idx, run.attempts, message, run.radarError), facts });
  });

  app.post('/books/:id/chapters/:idx/revert', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const { snapshotId } = parseBody(revertSchema, await readJson(c));
    const chapterId = getChapterId(db, bookId, idx);
    if (chapterId === null) throw new HttpError(404, `书 ${bookId} 还没有第 ${idx} 章`);
    assertRunSettled(db, bookId, idx);
    const snapshot = getSnapshot(db, chapterId, snapshotId);
    if (!snapshot) throw new HttpError(404, `第 ${idx} 章不存在快照 ${snapshotId}`);

    db.transaction(() => {
      updateChapterContent(db, bookId, idx, snapshot.content, snapshot.summary);
      insertSnapshot(db, chapterId, snapshot.content, snapshot.summary, 'revert');
      // 同编辑：回退后旧稿回灌事实清除，可经「重新回灌」重建
      deleteAutoFacts(db, bookId, idx);
    })();
    // 指标派生物跟随正文重算（与编辑同规则：纯检测，不走 LLM）
    const detection = analyzeText(snapshot.content, getDetectorConfig(db));
    upsertChapterMetrics(db, bookId, idx, {
      aiScore: detection.aiScore,
      confidence: detection.confidence,
      adjustedScore: detection.adjustedScore,
      wordCount: detection.wordCount,
      metrics: detection.metrics,
    });
    // 正文块向量随回退稿重灌（同编辑规则：失败静默）
    await syncChapterBlockEmbeddings(db, llm, bookId, idx);
    return c.json(getChapter(db, bookId, idx));
  });

  return app;
}

// ---------- 内部 ----------

/** 正文写入守卫：管线未完成（running/failed/suspended）时拒绝编辑与回退，避免续跑覆盖人工修改 */
function assertRunSettled(db: DB, bookId: number, idx: number): void {
  const run = getRun(db, bookId, idx);
  if (run && run.status !== 'done') {
    throw new HttpError(
      409,
      `第 ${idx} 章的生成管线未完成（阶段：${PIPELINE_STAGE_LABELS[run.stage]}，状态：${PIPELINE_STATUS_LABELS[run.status]}），` +
        '请先完成或重新生成，再编辑正文'
    );
  }
}

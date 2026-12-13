import type { DB } from '../db/open';
import { RouteNotConfiguredError } from '../llm/routed';
import type { LLMProvider } from '../llm/types';
import { PackingRangeError } from '../packing/pack';
import { runBatch, type BatchControl, type BatchResult, type BatchStopReason } from './batch';
import { getPipelineConfig } from './config';
import { PipelinePreconditionError, runChapterPipeline } from './run';
import { toCompactRun } from './store';

/**
 * 异步任务层（#67 D1）：连跑/单章生成脱离 HTTP 请求进程内后台执行。
 * POST 改 202 立即返回任务 id；前端轮询 GET batch-run；POST stop 写 stopping，
 * 由循环在章界优雅停（当前章 commit 完整落盘后停，无半成品章）。
 *
 * 生命周期落 batch_runs 表（summary JSON 落汇总）；进程内 active 注册表持有
 * 在跑任务的 Promise（重启即失——重启后 running/stopping 行惰性标 interrupted，
 * 章节断点在 pipeline_runs，重新连跑幂等续跑）。
 */

export type BatchTaskScope = 'batch' | 'single';
export type BatchTaskStatus = 'running' | 'stopping' | 'done' | 'interrupted';

/** 任务汇总（batch_runs.summary JSON）：汇总卡（章数/字数/挂起数/耗时）与结束原因。
 *  镜像副本：web/src/types.ts BatchRunSummary，增删字段须两处同步。 */
export interface BatchTaskSummary {
  completedIdx: number[];
  stopped: {
    reason: BatchStopReason;
    idx: number | null;
    message: string;
    /** error 细分：route = 路由未配置（旧契约 409；测试 shim 与前端提示用） */
    errorKind?: 'route';
  };
  nextIdx: number | null;
  /** 完成章的字数合计 */
  charCount: number;
  /** 结束时本书待裁决挂起数（汇总卡直达挂起页用） */
  suspensions: number;
  /** 任务窗口内自动放行的检测类挂起数（auto 预设闸门消化，汇总卡可见性用） */
  autoResolved: number;
  elapsedMs: number;
}

export interface BatchRunRow {
  id: number;
  book_id: number;
  scope: BatchTaskScope;
  status: BatchTaskStatus;
  target_idx: number | null;
  current_idx: number | null;
  stop_message: string | null;
  summary: string | null;
  created_at: string;
  finished_at: string | null;
}

/** 进程内活跃任务注册表：runId → 在跑 Promise。本质是进程级状态（Promise 无法落库），
 *  重启即空——GET 侧 settleIfOrphan 据此把上一进程遗留的 running 行标 interrupted。
 *  多实例共库不在支持范围（与 #63 锁同口径），注册表不做跨进程同步。 */
const active = new Map<number, Promise<void>>();

export function isTaskAlive(runId: number): boolean {
  return active.has(runId);
}

export function createTask(db: DB, bookId: number, scope: BatchTaskScope, targetIdx: number | null): number {
  const info = db
    .prepare('INSERT INTO batch_runs (book_id, scope, target_idx) VALUES (?, ?, ?)')
    .run(bookId, scope, targetIdx);
  return Number(info.lastInsertRowid);
}

function setCurrentIdx(db: DB, runId: number, idx: number): void {
  db.prepare('UPDATE batch_runs SET current_idx = ? WHERE id = ?').run(idx, runId);
}

function finishTask(db: DB, runId: number, summary: BatchTaskSummary): void {
  db.prepare("UPDATE batch_runs SET status = 'done', summary = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(
    JSON.stringify(summary),
    runId
  );
  active.delete(runId);
}

/** 优雅停：running → stopping；循环在章界看到后跑完当前章即收（单章任务不可停——无章界） */
export function requestStop(db: DB, bookId: number): BatchRunRow | null {
  const row = getActiveTask(db, bookId);
  if (!row || row.scope !== 'batch') return null;
  db.prepare("UPDATE batch_runs SET status = 'stopping' WHERE id = ?").run(row.id);
  return { ...row, status: 'stopping' };
}

/** 启动清理（#159）：进程启动时 active 恒为空，上一进程遗留的 running/stopping 行全部
 *  标 interrupted（与惰性收口同款文案语义）——否则纯 API 调用（不经 GET batch-run 的
 *  惰性收口）发起连跑会先撞 requireNoActiveTask 409。必须在任何任务启动前调用。 */
export function settleAllOrphanBatchRuns(db: DB): number {
  const info = db
    .prepare(
      `UPDATE batch_runs
       SET status = 'interrupted',
           stop_message = CASE WHEN current_idx IS NOT NULL THEN '进程重启中断（中断于第 ' || current_idx || ' 章）' ELSE '进程重启中断' END,
           finished_at = ?
       WHERE status IN ('running', 'stopping')`
    )
    .run(new Date().toISOString());
  return info.changes;
}

/** 惰性兜底：行仍 running/stopping 但进程内无活跃 Promise（重启漏网）→ 标 interrupted。
 *  就地改写传入行（status/stop_message/finished_at），调用方的投影与库一致。 */
export function settleIfOrphan(db: DB, row: BatchRunRow): BatchTaskStatus {
  if ((row.status === 'running' || row.status === 'stopping') && !active.has(row.id)) {
    row.status = 'interrupted';
    row.stop_message = `进程重启中断${row.current_idx !== null ? `（中断于第 ${row.current_idx} 章）` : ''}`;
    row.finished_at = new Date().toISOString();
    db.prepare(
      "UPDATE batch_runs SET status = 'interrupted', stop_message = ?, finished_at = ? WHERE id = ?"
    ).run(row.stop_message, row.finished_at, row.id);
    return 'interrupted';
  }
  return row.status;
}

export function getActiveTask(db: DB, bookId: number): BatchRunRow | null {
  return (
    (db
      .prepare("SELECT * FROM batch_runs WHERE book_id = ? AND status IN ('running', 'stopping') ORDER BY id DESC LIMIT 1")
      .get(bookId) as BatchRunRow | undefined) ?? null
  );
}

/** 最新任务（活跃优先，供 GET batch-run；无任务返回 null） */
export function getLatestTask(db: DB, bookId: number): BatchRunRow | null {
  return (
    (db.prepare('SELECT * FROM batch_runs WHERE book_id = ? ORDER BY id DESC LIMIT 1').get(bookId) as BatchRunRow | undefined) ??
    null
  );
}

/** 错误停止的汇总（batch 兜底与单章 catch 共用形状） */
function errorStopSummary(
  db: DB,
  bookId: number,
  startedAt: number,
  message: string,
  idx: number | null,
  errorKind?: 'route'
): BatchTaskSummary {
  return {
    completedIdx: [],
    stopped: { reason: 'error', idx, message, errorKind },
    nextIdx: idx,
    charCount: 0,
    suspensions: pendingSuspensions(db, bookId),
    autoResolved: 0,
    elapsedMs: Date.now() - startedAt,
  };
}

function pendingSuspensions(db: DB, bookId: number): number {
  return (
    db.prepare("SELECT COUNT(*) AS count FROM pipeline_suspensions WHERE book_id = ? AND status = 'pending'").get(bookId) as {
      count: number;
    }
  ).count;
}

/** 任务窗口内被闸门自动放行的检测类挂起数（忽略裁决 = auto 模式闸门消费的特征） */
function autoResolvedCount(db: DB, bookId: number, sinceIso: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM pipeline_suspensions
         WHERE book_id = ? AND source = 'detection' AND status = 'resolved' AND resolution = 'ignore' AND updated_at >= ?`
      )
      .get(bookId, sinceIso) as { count: number }
  ).count;
}

function toSummary(
  db: DB,
  bookId: number,
  startedAt: number,
  result: Pick<BatchResult, 'completed' | 'stopped' | 'nextIdx'>
): BatchTaskSummary {
  return {
    completedIdx: result.completed.map((item) => item.idx),
    stopped: result.stopped,
    nextIdx: result.nextIdx,
    charCount: result.completed.reduce((sum, item) => sum + item.chapter.content.length, 0),
    suspensions: pendingSuspensions(db, bookId),
    autoResolved: autoResolvedCount(db, bookId, new Date(startedAt).toISOString()),
    elapsedMs: Date.now() - startedAt,
  };
}

/** 发起连跑任务：前置校验已在 API 层完成；返回任务 id，循环后台执行 */
export function startBatchTask(db: DB, llm: LLMProvider, bookId: number): number {
  const runId = createTask(db, bookId, 'batch', null);
  const startedAt = Date.now();
  const config = getPipelineConfig(db);
  const control: BatchControl = {
    shouldStop: () => {
      const row = db.prepare('SELECT status FROM batch_runs WHERE id = ?').get(runId) as { status: string } | undefined;
      return row?.status === 'stopping';
    },
    onChapterStart: (idx) => setCurrentIdx(db, runId, idx),
    onChapterDone: () => {},
  };
  const promise = runBatch(db, llm, bookId, config, control)
    .then((result) => finishTask(db, runId, toSummary(db, bookId, startedAt, result)))
    .catch((cause) => {
      // runBatch 内部已兜底阶段错误；此处只剩编程错误——落盘成 error 停止，不让任务悬挂
      const message = cause instanceof Error ? cause.message : String(cause);
      finishTask(db, runId, errorStopSummary(db, bookId, startedAt, `连跑任务异常终止：${message}`, null));
    });
  active.set(runId, promise);
  return runId;
}

/** 发起单章任务（范围 1 章的同一套任务模型）：完成/挂起/失败都落 summary */
export function startSingleTask(db: DB, llm: LLMProvider, bookId: number, idx: number): number {
  const runId = createTask(db, bookId, 'single', idx);
  const startedAt = Date.now();
  setCurrentIdx(db, runId, idx);
  const promise = runChapterPipeline(db, llm, bookId, idx)
    .then((result) => {
      if (result.chapter === null) {
        return {
          completed: [],
          stopped: {
            reason: 'suspended' as BatchStopReason,
            idx,
            message: `第 ${idx} 章闸门未过已挂起（fix 重写轮次用尽或语义核查发现事实矛盾）；到挂起队列处理后可自动提交`,
          },
          nextIdx: idx,
        };
      }
      return {
        completed: [{ idx, chapter: result.chapter, run: toCompactRun(result.run) }],
        stopped: { reason: 'none' as BatchStopReason, idx: null, message: `第 ${idx} 章已落稿提交` },
        nextIdx: null,
      };
    })
    .catch((cause) => {
      if (cause instanceof PipelinePreconditionError || cause instanceof PackingRangeError) {
        return {
          completed: [],
          stopped: { reason: 'precondition' as BatchStopReason, idx, message: `第 ${idx} 章无法启动：${cause instanceof Error ? cause.message : String(cause)}` },
          nextIdx: idx,
        };
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      return {
        completed: [],
        stopped: {
          reason: 'error' as BatchStopReason,
          idx,
          message: `第 ${idx} 章生成失败：${message}`,
          errorKind: cause instanceof RouteNotConfiguredError ? ('route' as const) : undefined,
        },
        nextIdx: idx,
      };
    })
    .then((result) => finishTask(db, runId, toSummary(db, bookId, startedAt, result)));
  active.set(runId, promise);
  return runId;
}

/** 等待任务收尾（测试夹具：FakeLLM 即时返回，轮询兜底真实异步边界） */
export async function waitTaskSettled(db: DB, bookId: number, timeoutMs = 5000): Promise<BatchRunRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = getLatestTask(db, bookId);
    if (row && row.status !== 'running' && row.status !== 'stopping') return row;
    if (Date.now() > deadline) throw new Error(`任务未在 ${timeoutMs}ms 内收尾：${row ? row.status : '无任务'}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

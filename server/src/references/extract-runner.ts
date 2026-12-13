import type { DB } from '../db/open';
import type { LLMProvider } from '../llm/types';
import { runExtraction } from './extract';

/**
 * 拆书任务层（#124）：抽取循环脱离 HTTP 请求，照抄 #67 正文跑批模式（pipeline/batch-runner.ts）。
 * POST 发起改 202 立即返回任务 id；worker 进程内循环复用 runExtraction 单批逻辑（limit 5），
 * 批间检查 stopping 优雅停；失败章即收尾（语义同旧前端循环），重发新任务续跑。
 *
 * 生命周期落 reference_extract_runs 表（summary JSON 落汇总）；进程内 active 注册表持有
 * 在跑任务的 Promise（重启即失——启动清理把 running/stopping 行标 interrupted，
 * 章节断点在 reference_chapters.extract_status，重新发起幂等续跑）。
 */

export type ExtractTaskStatus = 'running' | 'stopping' | 'done' | 'interrupted';

/** 任务汇总（reference_extract_runs.summary JSON）。镜像副本：web/src/types.ts ExtractTaskSummary，增删字段须两处同步 */
export interface ExtractTaskSummary {
  /** 本次任务新抽取的章数 */
  processedChapters: number;
  /** 失败章（failed 收尾时非空——等待重发续跑，已抽章不重抽） */
  failedChapters: { chapterId: number; chapterTitle: string; error: string }[];
  /** 收尾原因：completed=全部抽完 / failed=失败章暂停 / stopped=用户停止 */
  stoppedReason: 'completed' | 'failed' | 'stopped';
  /** 任务级异常信息（如路由未配置——worker 内抛出而非 HTTP 响应） */
  errorMessage: string | null;
  elapsedMs: number;
}

export interface ExtractRunRow {
  id: number;
  reference_id: number;
  status: ExtractTaskStatus;
  stop_message: string | null;
  summary: string | null;
  created_at: string;
  finished_at: string | null;
}

/** 进程内活跃任务注册表：runId → 在跑 Promise。重启即空——GET 侧 settleIfOrphan 与启动清理
 *  据此把上一进程遗留的 running/stopping 行标 interrupted。多实例共库不在支持范围。 */
const active = new Map<number, Promise<void>>();

export function isTaskAlive(runId: number): boolean {
  return active.has(runId);
}

/** 创建任务行；同书已有 running/stopping 时违反部分唯一索引抛错（API 层映射 409） */
function createTask(db: DB, referenceId: number): number {
  const info = db.prepare('INSERT INTO reference_extract_runs (reference_id) VALUES (?)').run(referenceId);
  return Number(info.lastInsertRowid);
}

function finishTask(db: DB, runId: number, summary: ExtractTaskSummary): void {
  db
    .prepare(
      "UPDATE reference_extract_runs SET status = 'done', summary = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
    )
    .run(JSON.stringify(summary), runId);
  active.delete(runId);
}

/** 优雅停：running → stopping；worker 在批界看到后收尾（无半成品批） */
export function requestStop(db: DB, referenceId: number): ExtractRunRow | null {
  const row = getActiveTask(db, referenceId);
  if (!row) return null;
  db.prepare("UPDATE reference_extract_runs SET status = 'stopping' WHERE id = ?").run(row.id);
  return { ...row, status: 'stopping' };
}

/** 惰性兜底：行仍 running/stopping 但进程内无活跃 Promise（重启漏网）→ 标 interrupted。
 *  就地改写传入行（status/stop_message/finished_at），调用方的投影与库一致。 */
export function settleIfOrphan(db: DB, row: ExtractRunRow): ExtractTaskStatus {
  if ((row.status === 'running' || row.status === 'stopping') && !active.has(row.id)) {
    row.status = 'interrupted';
    row.stop_message = '进程重启中断（已抽章节已落盘，重新发起即续跑）';
    row.finished_at = new Date().toISOString();
    db.prepare(
      "UPDATE reference_extract_runs SET status = 'interrupted', stop_message = ?, finished_at = ? WHERE id = ?"
    ).run(row.stop_message, row.finished_at, row.id);
    return 'interrupted';
  }
  return row.status;
}

export function getActiveTask(db: DB, referenceId: number): ExtractRunRow | null {
  return (
    (db
      .prepare(
        "SELECT * FROM reference_extract_runs WHERE reference_id = ? AND status IN ('running', 'stopping') ORDER BY id DESC LIMIT 1"
      )
      .get(referenceId) as ExtractRunRow | undefined) ?? null
  );
}

/** 最新任务（活跃优先，供 GET extract-run；无任务返回 null） */
export function getLatestTask(db: DB, referenceId: number): ExtractRunRow | null {
  return (
    (db
      .prepare('SELECT * FROM reference_extract_runs WHERE reference_id = ? ORDER BY id DESC LIMIT 1')
      .get(referenceId) as ExtractRunRow | undefined) ?? null
  );
}

/** 启动清理：上一进程遗留的 running/stopping 全部标 interrupted（单实例部署下启动即权威清理） */
export function settleAllOrphans(db: DB): void {
  db.prepare(
    "UPDATE reference_extract_runs SET status = 'interrupted', stop_message = '进程重启中断（已抽章节已落盘，重新发起即续跑）', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status IN ('running', 'stopping')"
  ).run();
}

const EXTRACT_BATCH_LIMIT = 5;

/** 发起拆书任务：返回任务 id，循环后台执行。同书活跃任务由唯一索引兜底（调用方先查 409） */
export function startExtractTask(db: DB, llm: LLMProvider, referenceId: number): number {
  const runId = createTask(db, referenceId);
  const startedAt = Date.now();
  const promise = (async () => {
    let processedChapters = 0;
    let failedChapters: ExtractTaskSummary['failedChapters'] = [];
    let stoppedReason: ExtractTaskSummary['stoppedReason'] = 'completed';
    try {
      for (;;) {
        // 批界检查优雅停：stopping 即收尾，当前批不发起
        const row = db.prepare('SELECT status FROM reference_extract_runs WHERE id = ?').get(runId) as
          | { status: string }
          | undefined;
        if (row?.status === 'stopping') {
          stoppedReason = 'stopped';
          break;
        }
        const run = await runExtraction(db, llm, referenceId, { limit: EXTRACT_BATCH_LIMIT });
        processedChapters += run.processed.length;
        if (run.failed.length > 0) {
          failedChapters = run.failed;
          stoppedReason = 'failed';
          break;
        }
        if (run.remaining === 0) break;
      }
    } catch (cause) {
      // runExtraction 抛出（路由未配置/编程错误）：落盘成 failed 收尾，不让任务悬挂
      stoppedReason = 'failed';
      return finishTask(db, runId, {
        processedChapters,
        failedChapters,
        stoppedReason,
        errorMessage: cause instanceof Error ? cause.message : String(cause),
        elapsedMs: Date.now() - startedAt,
      });
    }
    finishTask(db, runId, {
      processedChapters,
      failedChapters,
      stoppedReason,
      errorMessage: null,
      elapsedMs: Date.now() - startedAt,
    });
  })();
  active.set(runId, promise);
  return runId;
}

/** 等待任务收尾（测试夹具：FakeLLM 即时返回，轮询兜底真实异步边界） */
export async function waitTaskSettled(db: DB, referenceId: number, timeoutMs = 5000): Promise<ExtractRunRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = getLatestTask(db, referenceId);
    if (row && row.status !== 'running' && row.status !== 'stopping') return row;
    if (Date.now() > deadline) throw new Error(`任务未在 ${timeoutMs}ms 内收尾：${row ? row.status : '无任务'}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

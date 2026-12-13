import { Hono } from 'hono';
import { z } from 'zod';
import { requireBook } from './books';
import type { DB } from '../db/open';
import { RouteNotConfiguredError } from '../llm/routed';
import type { LLMProvider } from '../llm/types';
import {
  getChapter,
  getChapterId,
  getRun,
  getSuspension,
  listSuspensions,
  PIPELINE_STATUS_LABELS,
  type SuspensionRecord,
} from '../pipeline/store';
import { resolveFromSuspension, rewriteFromSuspension, continueFromSuspensions, PipelineStageError, QuoteStaleError } from '../pipeline/verify';
import { countPendingSuspensions, resolveSuspension } from '../pipeline/store';
import { applyFactResolution, proposeFactResolution, FactResolutionParseError } from '../facts/fact-resolution';
import { HttpError } from './errors';
import { parseBody, parseId, readJson } from './validate';

const factUpdateSchema = z
  .object({
    table: z.enum(['state', 'relation', 'timeline', 'foreshadow']),
    id: z.number().int().positive(),
    content: z.string().min(1),
    evidence: z.string(),
  })
  .strict();

const resolveSchema = z
  .object({
    resolution: z.enum(['ignore', 'fact']),
    /** 修事实闭环（#165）：确认后的修正提案（预览端点产出），先落库再裁决续跑 */
    factUpdates: z.array(factUpdateSchema).max(20).optional(),
  })
  .strict();

/** 批量裁决（D4 #70）：收件箱勾选项一次处理；rewrite 不入批量（定向重写本身是长任务） */
const batchResolveSchema = z
  .object({
    items: z
      .array(z.object({ idx: z.number().int().positive(), sid: z.number().int().positive() }).strict())
      .min(1, '至少勾选一条挂起项')
      .max(100, '单批最多 100 条'),
    resolution: z.enum(['ignore', 'fact']),
  })
  .strict();

/** 挂起队列动作错误 → HTTP 的统一映射：路由未配置 409，阶段失败 502，未知错误交全局中间件 */
function mapSuspensionError(cause: unknown): unknown {
  if (cause instanceof RouteNotConfiguredError) return new HttpError(409, cause.message);
  if (cause instanceof QuoteStaleError) {
    return new HttpError(409, `${cause.message}（挂起的引文已随正文修改失效，重新评估会产生新的挂起项）`);
  }
  if (cause instanceof PipelineStageError) return new HttpError(502, cause.message);
  if (cause instanceof FactResolutionParseError) return new HttpError(502, `修正提案生成失败：${cause.message}`);
  return cause;
}

/** 挂起队列动作的统一响应：运行状态 + 可能已 commit 的章节 + 剩余 pending 项 */
interface SuspensionActionResult {
  run: ReturnType<typeof getRun>;
  chapter: ReturnType<typeof getChapter>;
  suspensions: SuspensionRecord[];
}

/** 挂起队列路由（T11）——列出挂起项，一键重写（定向重写一轮后复检）与一键裁决（忽略/修事实）。 */
export function suspensionsRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  app.get('/books/:id/suspensions', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const pendingOnly = c.req.query('status') === 'pending';
    const idxRaw = c.req.query('idx');
    const idx = idxRaw === undefined || idxRaw === '' ? undefined : parseId(idxRaw);
    const items = listSuspensions(db, bookId, { pendingOnly, idx });
    return c.json({ items, total: items.length });
  });

  app.post('/books/:id/chapters/:idx/suspensions/:sid/rewrite', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const sid = parseId(c.req.param('sid'));
    const item = requirePendingItem(db, bookId, idx, sid);
    try {
      await rewriteFromSuspension(db, llm, bookId, idx, item);
      return c.json(toActionResult(db, bookId, idx));
    } catch (cause) {
      throw mapSuspensionError(cause);
    }
  });

  // 修事实预览（#165）：LLM 依据矛盾+正文+事实库现况提出事实行修正提案，作者预览确认后
  // 经 resolve 端点携带 factUpdates 落库。只读不落库，失败不产生任何副作用。
  app.post('/books/:id/chapters/:idx/suspensions/:sid/resolve-fact-preview', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const sid = parseId(c.req.param('sid'));
    const item = requirePendingItem(db, bookId, idx, sid);
    if (item.source !== 'semantic') throw new HttpError(409, '修事实预览仅适用于事实矛盾（semantic）挂起项');
    const draft = getRun(db, bookId, idx)?.draftContent ?? null;
    if (draft === null) throw new HttpError(409, '正文草稿缺失（断点状态不一致），无法生成修正提案');
    try {
      const preview = await proposeFactResolution(db, llm, bookId, idx, {
        quote: item.detail.quote ?? '',
        explanation: item.reason,
        factHint: item.detail.factHint ?? '',
        draft,
      });
      return c.json({ preview });
    } catch (cause) {
      throw mapSuspensionError(cause);
    }
  });

  app.post('/books/:id/chapters/:idx/suspensions/:sid/resolve', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const idx = parseId(c.req.param('idx'));
    const sid = parseId(c.req.param('sid'));
    const item = requirePendingItem(db, bookId, idx, sid);
    const { resolution, factUpdates } = parseBody(resolveSchema, await readJson(c));
    try {
      // 修事实闭环（#165）：确认后的提案先落库（行不存在则跳过，apply 内逐条校验），
      // 再走裁决续跑——复检看到的就是修正后的事实库。提案落库仅对语义项开放（与预览同口径）。
      if (resolution === 'fact' && factUpdates && factUpdates.length > 0) {
        if (item.source !== 'semantic') throw new HttpError(409, '事实行修正仅适用于事实矛盾（semantic）挂起项');
        applyFactResolution(db, bookId, factUpdates, idx);
      }
      await resolveFromSuspension(db, llm, bookId, idx, item, resolution);
      return c.json(toActionResult(db, bookId, idx));
    } catch (cause) {
      throw mapSuspensionError(cause);
    }
  });

  // 批量裁决（D4 #70）：决议逐条落库（部分失败单列不阻塞），按章续跑一次——
  // 先全部 resolve 再 continueFromSuspensions，避免首条裁决触发续跑导致同章后续条目 409
  app.post('/books/:id/suspensions/resolve-batch', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const { items, resolution } = parseBody(batchResolveSchema, await readJson(c));

    const errors: Array<{ idx: number; sid: number; error: string }> = [];
    const byChapter = new Map<number, SuspensionRecord[]>();
    const seen = new Set<string>();
    for (const { idx, sid } of items) {
      const key = `${idx}@${sid}`;
      if (seen.has(key)) continue; // 重复勾选去重，避免 resolved 双计
      seen.add(key);
      try {
        const item = requirePendingItem(db, bookId, idx, sid);
        const list = byChapter.get(idx) ?? [];
        list.push(item);
        byChapter.set(idx, list);
      } catch (cause) {
        errors.push({ idx, sid, error: cause instanceof HttpError ? cause.message : String(cause) });
      }
    }

    for (const [idx, list] of byChapter) {
      for (const item of list) resolveSuspension(db, bookId, idx, item.id, resolution);
    }
    const chapters: Array<{ idx: number; run: ReturnType<typeof getRun>; pending: number; error?: string }> = [];
    for (const idx of byChapter.keys()) {
      let error: string | undefined;
      try {
        await continueFromSuspensions(db, llm, bookId, idx);
      } catch (cause) {
        error = cause instanceof PipelineStageError ? cause.message : cause instanceof Error ? cause.message : String(cause);
      }
      chapters.push({ idx, run: getRun(db, bookId, idx), pending: countPendingSuspensions(db, bookId, idx), error });
    }
    return c.json({ resolved: items.length - errors.length, errors, chapters });
  });

  return app;
}

// ---------- 内部 ----------

function requirePendingItem(db: DB, bookId: number, idx: number, sid: number): SuspensionRecord {
  if (getRun(db, bookId, idx) === null) throw new HttpError(404, `书 ${bookId} 还没有第 ${idx} 章的生成记录`);
  const item = getSuspension(db, bookId, idx, sid);
  if (!item) throw new HttpError(404, `第 ${idx} 章不存在挂起项 ${sid}`);
  if (item.status !== 'pending') throw new HttpError(409, `挂起项 ${sid} 已处理（${item.resolution}）`);
  const run = getRun(db, bookId, idx)!;
  if (run.status !== 'suspended') {
    throw new HttpError(409, `第 ${idx} 章的管线不在挂起状态（当前：${PIPELINE_STATUS_LABELS[run.status]}）`);
  }
  return item;
}

function toActionResult(db: DB, bookId: number, idx: number): SuspensionActionResult {
  const run = getRun(db, bookId, idx);
  const chapterId = getChapterId(db, bookId, idx);
  const chapter = chapterId === null ? null : getChapter(db, bookId, idx);
  return {
    run,
    chapter,
    suspensions: listSuspensions(db, bookId, { idx, pendingOnly: true }),
  };
}

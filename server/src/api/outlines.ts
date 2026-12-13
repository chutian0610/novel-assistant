import { Hono } from 'hono';
import { z } from 'zod';
import { getLatestSkeletonReference } from '../books/store';
import { FORESHADOW_STATUS_LABELS, listForeshadows } from '../facts/store';
import { requireBook } from './books';
import type { DB } from '../db/open';
import { resolveRoute } from '../llm/resolver';
import { RouteNotConfiguredError } from '../llm/routed';
import type { LLMProvider } from '../llm/types';
import { expandChapterOutline, OutlineParseError, proposeChapterOutlines, proposeVolumes } from '../outlines/expand';
import {
  createChapterOutline,
  createVolume,
  deleteChapterOutline,
  deleteVolume,
  getChapterOutline,
  getOutlineTree,
  OUTLINE_STATUSES,
  OutlineLockedError,
  OutlineTransitionError,
  transitionChapterOutlineStatus,
  updateChapterOutline,
  updateVolume,
  type OutlineWriteInput,
} from '../outlines/store';
import { HttpError } from './errors';
import { parseBody, parseId, readJson } from './validate';

const textRules = {
  title: z.string().trim().min(1, '标题不能为空').max(200, '标题过长'),
  summary: z.string().trim().max(20_000, '概述过长'),
};

// 卷纲与章纲的写入形状相同（标题 + 概述），共用一套校验
const outlineCreateSchema = z.object({ title: textRules.title, summary: textRules.summary.default('') }).strict();
const outlinePatchSchema = z
  .object({ title: textRules.title.optional(), summary: textRules.summary.optional() })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, '至少提供一个要更新的字段');

const statusSchema = z.object({ status: z.enum(OUTLINE_STATUSES) }).strict();

const expandSchema = z.object({ hint: z.string().trim().max(2000, '作者要求过长').optional() }).strict();

/** 大纲服务错误 → HTTP 的统一映射：锁定/非法迁移/路由未配置 → 409，LLM 产出不合法 → 502 */
function mapOutlineError(cause: unknown): unknown {
  if (cause instanceof OutlineLockedError) return new HttpError(409, cause.message);
  if (cause instanceof OutlineTransitionError) return new HttpError(409, cause.message);
  if (cause instanceof RouteNotConfiguredError) return new HttpError(409, cause.message);
  if (cause instanceof OutlineParseError) return new HttpError(502, cause.message);
  return cause;
}

/** 卷方案参照骨骼的文本截断上限（骨骼为紧凑结构文本，远小于该预算） */
const SKELETON_REF_MAX_CHARS = 4_000;
/** 伏笔账本单条内容截断（账本行只需让模型知道伏笔是什么，细节在正文） */
const FORESHADOW_SNIPPET_CHARS = 60;

/** 未回收伏笔账本行（planted/progressing）：无未回收返回 undefined（#151） */
function foreshadowLedgerLine(db: DB, bookId: number): string | undefined {
  const unresolved = listForeshadows(db, bookId).filter((f) => f.status === 'planted' || f.status === 'progressing');
  if (unresolved.length === 0) return undefined;
  const items = unresolved
    .map(
      (f) =>
        `- ${f.title}（${FORESHADOW_STATUS_LABELS[f.status]}，埋设第${f.plantedChapter}章，目标第${f.targetChapter}章）：${f.content.slice(0, FORESHADOW_SNIPPET_CHARS)}`
    )
    .join('\n');
  return `【伏笔账本】\n${items}`;
}

/** 参照骨骼文本：本书引用的最新 skeleton 生效视图（含覆写）正文 + payload 结构字段；开关关/无引用返回 undefined */
function skeletonRefText(db: DB, bookId: number, useRefSkeleton: boolean): string | undefined {
  if (!useRefSkeleton) return undefined;
  const reference = getLatestSkeletonReference(db, bookId);
  if (!reference) return undefined;
  const payloadText = Object.entries(reference.effective.payload)
    .filter(([, value]) => value.trim() !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('；');
  return [reference.effective.content, payloadText].filter((part) => part !== '').join('\n').slice(0, SKELETON_REF_MAX_CHARS);
}

/** 第五组路由：两级大纲（卷纲/章纲 CRUD + 状态机 + 章纲 AI 多方案展开 + 卷纲 AI 生成），LLM 走 outline 任务路由 */
export function outlinesRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  // ---------- 大纲树 ----------

  app.get('/books/:id/outlines', (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    return c.json(getOutlineTree(db, bookId));
  });

  // ---------- 卷纲 ----------

  // 卷纲 AI 生成（issue #139）：3 方案对比挑选，采纳走下方建卷接口；
  // 参照骨骼 = 本书引用的最新 skeleton 素材（无则不注入），借鉴节奏方法论但不复用专有名词
  app.post('/books/:id/outlines/volume-proposals', async (c) => {
    try {
      const bookId = parseId(c.req.param('id'));
      const book = requireBook(db, bookId, c.req.param('id'));
      const { useRefSkeleton, isFinal, hint } = parseBody(
        z
          .object({
            useRefSkeleton: z.boolean(),
            isFinal: z.boolean().optional(),
            hint: z.string().trim().max(500, '作者要求过长').optional(),
          })
          .strict(),
        await readJson(c)
      );
      if (!resolveRoute(db, 'outline')) throw new RouteNotConfiguredError('outline');

      const tree = getOutlineTree(db, bookId);
      const existingVolumes = tree.volumes.map((volume) => ({
        title: volume.title,
        summary: volume.summary,
        chapterCount: volume.chapters.length,
      }));
      return c.json(
        await proposeVolumes(llm, {
          book,
          existingVolumes,
          isFinal,
          foreshadowLedger: foreshadowLedgerLine(db, bookId),
          skeletonText: skeletonRefText(db, bookId, useRefSkeleton),
          hint,
        })
      );
    } catch (cause) {
      throw mapOutlineError(cause);
    }
  });

  // 整卷铺排（issue #141，Q8=A）：仅空卷；生成+批量落 draft 单事务，页面批量把关
  app.post('/books/:id/outlines/volumes/:volumeId/chapter-proposals', async (c) => {
    try {
      const bookId = parseId(c.req.param('id'));
      const volumeId = parseId(c.req.param('volumeId'));
      const book = requireBook(db, bookId, c.req.param('id'));
      const { useRefSkeleton, isFinal } = parseBody(
        z.object({ useRefSkeleton: z.boolean(), isFinal: z.boolean().optional() }).strict(),
        await readJson(c)
      );

      const tree = getOutlineTree(db, bookId);
      const volumeIndex = tree.volumes.findIndex((volume) => volume.id === volumeId);
      if (volumeIndex === -1) throw new HttpError(404, `卷纲 ${volumeId} 不存在`);
      if (!resolveRoute(db, 'outline')) throw new RouteNotConfiguredError('outline');
      const volume = tree.volumes[volumeIndex]!;
      if (volume.chapters.length > 0) {
        throw new HttpError(409, `本卷已有 ${volume.chapters.length} 条章纲，铺排仅适用于空卷`);
      }

      const priorVolumes = tree.volumes.slice(0, volumeIndex).map((prior) => ({
        title: prior.title,
        summary: prior.summary,
        chapterCount: prior.chapters.length,
      }));
      const result = await proposeChapterOutlines(llm, {
        book,
        volume: { title: volume.title, summary: volume.summary },
        priorVolumes,
        isFinal,
        skeletonText: skeletonRefText(db, bookId, useRefSkeleton),
      });

      // 单事务批量落 draft（部分失败整体回滚，不留半卷）；事务内复核空卷（外层检查与落库之间的并发铺排 TOCTOU）
      const created = db.transaction(() => {
        const existing = db.prepare('SELECT COUNT(*) AS n FROM chapter_outlines WHERE volume_id = ?').get(volumeId) as { n: number };
        if (existing.n > 0) throw new HttpError(409, '本卷已有章纲（并发铺排），请刷新后查看');
        return result.chapters.map((chapter) => createChapterOutline(db, bookId, volumeId, chapter));
      })();
      return c.json({ created, count: created.length, model: result.model }, 201);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
  });

  app.post('/books/:id/outlines/volumes', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const input: OutlineWriteInput = parseBody(outlineCreateSchema, await readJson(c));
    const volume = createVolume(db, bookId, input);
    if (!volume) throw new HttpError(404, `书 ${bookId} 不存在`);
    return c.json(volume, 201);
  });

  app.patch('/books/:id/outlines/volumes/:volumeId', async (c) => {
    const bookId = parseId(c.req.param('id'));
    const volumeId = parseId(c.req.param('volumeId'));
    const input = parseBody(outlinePatchSchema, await readJson(c));
    const volume = updateVolume(db, bookId, volumeId, input);
    if (!volume) throw new HttpError(404, `卷纲 ${volumeId} 不存在`);
    return c.json(volume);
  });

  app.delete('/books/:id/outlines/volumes/:volumeId', (c) => {
    const bookId = parseId(c.req.param('id'));
    const volumeId = parseId(c.req.param('volumeId'));
    try {
      if (!deleteVolume(db, bookId, volumeId)) throw new HttpError(404, `卷纲 ${volumeId} 不存在`);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
    return c.body(null, 204);
  });

  // ---------- 章纲 ----------

  app.post('/books/:id/outlines/volumes/:volumeId/chapters', async (c) => {
    const bookId = parseId(c.req.param('id'));
    const volumeId = parseId(c.req.param('volumeId'));
    const input: OutlineWriteInput = parseBody(outlineCreateSchema, await readJson(c));
    const chapter = createChapterOutline(db, bookId, volumeId, input);
    if (!chapter) throw new HttpError(404, `卷纲 ${volumeId} 不存在`);
    return c.json(chapter, 201);
  });

  app.patch('/books/:id/outlines/chapters/:chapterId', async (c) => {
    const bookId = parseId(c.req.param('id'));
    const chapterId = parseId(c.req.param('chapterId'));
    const input = parseBody(outlinePatchSchema, await readJson(c));
    try {
      const chapter = updateChapterOutline(db, bookId, chapterId, input);
      if (!chapter) throw new HttpError(404, `章纲 ${chapterId} 不存在`);
      return c.json(chapter);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
  });

  app.delete('/books/:id/outlines/chapters/:chapterId', (c) => {
    const bookId = parseId(c.req.param('id'));
    const chapterId = parseId(c.req.param('chapterId'));
    try {
      if (!deleteChapterOutline(db, bookId, chapterId)) throw new HttpError(404, `章纲 ${chapterId} 不存在`);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
    return c.body(null, 204);
  });

  app.post('/books/:id/outlines/chapters/:chapterId/status', async (c) => {
    const bookId = parseId(c.req.param('id'));
    const chapterId = parseId(c.req.param('chapterId'));
    const { status } = parseBody(statusSchema, await readJson(c));
    try {
      const chapter = transitionChapterOutlineStatus(db, bookId, chapterId, status);
      if (!chapter) throw new HttpError(404, `章纲 ${chapterId} 不存在`);
      return c.json(chapter);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
  });

  // ---------- 章纲 AI 多方案展开 ----------

  app.post('/books/:id/outlines/chapters/:chapterId/expansions', async (c) => {
    try {
      const bookId = parseId(c.req.param('id'));
      const chapterId = parseId(c.req.param('chapterId'));
      const { hint } = parseBody(expandSchema, await readJson(c));
      const book = requireBook(db, bookId, c.req.param('id'));
      const chapter = getChapterOutline(db, bookId, chapterId);
      if (!chapter) throw new HttpError(404, `章纲 ${chapterId} 不存在`);

      // 前导校验路由（与拆书提取一致），再定位章所在卷与叙事序号
      if (!resolveRoute(db, 'outline')) throw new RouteNotConfiguredError('outline');
      const tree = getOutlineTree(db, bookId);
      const volumeIndex = tree.volumes.findIndex((volume) => volume.id === chapter.volumeId);
      if (volumeIndex === -1) throw new HttpError(404, `章纲 ${chapterId} 所属卷不存在`);
      const volumeWithChapters = tree.volumes[volumeIndex]!;
      const chapterIndex = volumeWithChapters.chapters.findIndex((item) => item.id === chapter.id);
      const priorChapters = tree.volumes.slice(0, volumeIndex).reduce((sum, volume) => sum + volume.chapters.length, 0);

      const result = await expandChapterOutline(llm, {
        book,
        volume: volumeWithChapters,
        chapter,
        volumeOrdinal: volumeIndex + 1,
        chapterOrdinal: priorChapters + chapterIndex + 1,
        hint,
      });
      return c.json(result);
    } catch (cause) {
      throw mapOutlineError(cause);
    }
  });

  return app;
}

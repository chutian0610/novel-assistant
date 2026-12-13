import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { adaptBookSkeleton, extractBookSkeleton, ExtractionParseError, type BookSkeletonDraft } from '../references/extract';
import {
  compileTitlePattern,
  decodeReferenceText,
  matchTitleLines,
  parseEpub,
  SplitTimeoutError,
  splitTxtChapters,
  splitTxtChaptersFromMatched,
  type SplitResult,
  type ParsedChapter,
} from '../references/split';
import {
  archiveExtractionItem,
  acceptItemAsNew,
  bulkAcceptExtractionItems,
  deleteReference,
  findConflictMaterial,
  getExtractionItem,
  getReference,
  getReferenceTitle,
  hasPendingBookSkeleton,
  insertExtractionItems,
  listChapterEntries,
  listExtractionItems,
  listReferences,
  updateExtractionItem,
  createReference,
  type ExtractionStatus,
} from '../references/store';
import {
  getActiveTask as getActiveExtractTask,
  getLatestTask as getLatestExtractTask,
  requestStop as requestStopExtract,
  settleIfOrphan as settleIfExtractOrphan,
  startExtractTask,
  type ExtractTaskSummary,
} from '../references/extract-runner';
import { syncMaterialEmbedding } from '../embeddings/store';
import { getMaterial, updateMaterial, type MaterialSource } from '../materials/store';
import { resolveRoute } from '../llm/resolver';
import { RouteNotConfiguredError } from '../llm/routed';
import type { DB } from '../db/open';
import type { LLMProvider } from '../llm/types';
import { HttpError } from './errors';
import { parseMaterialFieldPatch } from './material-patch';
import { parseBody, parseId, readJson } from './validate';

// 20MB（issue #50）：真实网文单卷普遍 5–15MB（342 万字 ≈ 10.5MB），5MB 上限让拆书主流程第一步就卡住
const UPLOAD_LIMITS = { txt: 20 * 1024 * 1024, epub: 50 * 1024 * 1024 } as const;
/** 上限的 MB 文案：从 bytes 单源推导，413 与前端提示同口径，不会改一处忘另一处 */
const uploadMb = (maxBytes: number) => `${maxBytes / (1024 * 1024)}MB`;
/** 自定义分章正则长度上限与预览返回的章节数/片段截断（issue #116） */
const MAX_PATTERN_CHARS = 500;
const PREVIEW_CHAPTER_LIMIT = 500;
const PREVIEW_SNIPPET_CHARS = 80;
const EXTRACTION_STATUSES = ['pending', 'accepted', 'rejected'] as const;

/** 批量确认入库响应（#128）——与 web/src/types.ts BulkAcceptResponse 为镜像副本，增删字段须两处同步 */
interface BulkAcceptResponse {
  accepted: number;
  /** 重名冲突被跳过的条目（保持 pending 待人工处理；title 与已有素材同名） */
  conflicts: { id: number; title: string }[];
  /** embed 同步失败条数（入库本身不受影响，T16） */
  embedFailed: number;
}

/** 抽取/仿写服务错误 → HTTP 的统一映射：路由未配置 → 409，LLM 产出解析失败 → 502 */
function mapExtractionError(cause: unknown): unknown {
  if (cause instanceof RouteNotConfiguredError) return new HttpError(409, cause.message);
  if (cause instanceof ExtractionParseError) return new HttpError(502, cause.message);
  return cause;
}

/** 上传与预览共用的字节读取：空内容与大小上限校验 */
async function readUploadBytes(c: Context, maxBytes: number): Promise<Buffer> {
  const bytes = Buffer.from(await c.req.arrayBuffer());
  if (bytes.length === 0) throw new HttpError(400, '上传内容为空');
  if (bytes.length > maxBytes) throw new HttpError(413, `文件超过大小上限（${uploadMb(maxBytes)}）`);
  return bytes;
}

/** txt 上传解析：解码（UTF-8/GB18030 回退）+ 非空校验 */
async function parseTxtReference(c: Context): Promise<{ text: string }> {
  const text = decodeReferenceText(await readUploadBytes(c, UPLOAD_LIMITS.txt));
  if (text.trim() === '') throw new HttpError(400, '上传内容为空');
  return { text };
}

/** epub 上传解析：spine 每文档一章（#126），附元数据书名 */
async function parseEpubReference(c: Context): Promise<{ title?: string; chapters: ParsedChapter[] }> {
  const bytes = await readUploadBytes(c, UPLOAD_LIMITS.epub);
  try {
    const parsed = parseEpub(bytes);
    return { title: parsed.title, chapters: parsed.chapters };
  } catch (cause) {
    throw new HttpError(400, cause instanceof Error ? cause.message : '无法解析 epub 文件');
  }
}

/** 请求里的自定义分章正则（缺省空串 = 内置默认规则） */
function titlePatternOf(c: Context): string {
  return (c.req.query('titlePattern') ?? '').trim();
}

/** 空章过滤 + 兜底 400：上传与预览共用的「分不出章节」口径 */
function nonEmptyChapters(chapters: ParsedChapter[]): ParsedChapter[] {
  const kept = chapters.filter((chapter) => chapter.content.length > 0);
  if (kept.length === 0) throw new HttpError(400, '未能从文件中识别出任何章节');
  return kept;
}

/** 分章（issue #116）：空串走内置默认规则；自定义正则编译校验 + worker 执行，非法正则/执行超时均映射 400 */
async function resolveChapters(text: string, pattern: string): Promise<SplitResult> {
  if (pattern === '') return splitTxtChapters(text);
  if (pattern.length > MAX_PATTERN_CHARS) {
    throw new HttpError(400, `参数 titlePattern：正则过长（上限 ${MAX_PATTERN_CHARS} 字符）`);
  }
  try {
    compileTitlePattern(pattern);
  } catch (cause) {
    throw new HttpError(400, cause instanceof Error ? cause.message : '无效的分章正则');
  }
  try {
    return splitTxtChaptersFromMatched(text, await matchTitleLines(text, pattern));
  } catch (cause) {
    if (cause instanceof SplitTimeoutError) throw new HttpError(400, cause.message);
    throw cause;
  }
}

/** 第四组路由：拆书提取（上传/分章 → 逐章抽取 → 确认队列 → 入库），LLM 走 extract 任务路由 */
export function referencesRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  // ---------- 参考书 ----------

  app.post('/references', async (c) => {
    const format = c.req.query('format');
    if (format !== 'txt' && format !== 'epub') throw new HttpError(400, '参数 format：应为 txt 或 epub');
    let title = (c.req.query('title') ?? '').trim();
    if (format === 'txt') {
      if (title === '') throw new HttpError(400, '参数 title：txt 上传必须提供书名');
      if (title.length > 200) throw new HttpError(400, '参数 title：书名过长');
    }

    if (format === 'epub') {
      // epub 按 spine 每文档一章（#126），标题正则无参与口径——显式拒绝而非静默忽略
      if (titlePatternOf(c) !== '') throw new HttpError(400, '参数 titlePattern：epub 按 spine 结构分章，不支持自定义正则');
      const parsed = await parseEpubReference(c);
      if (title === '') title = parsed.title ?? '未命名参考书';
      return c.json(createReference(db, title, format, nonEmptyChapters(parsed.chapters)), 201);
    }

    const parsed = await parseTxtReference(c);
    const result = await resolveChapters(parsed.text, titlePatternOf(c));
    return c.json(createReference(db, title, format, nonEmptyChapters(result.chapters)), 201);
  });

  // 分章预览（issue #116）：dry-run 不落库，供前端确认上传前核对拆分效果与自定义正则；epub 按 spine 分章无需预览（#126）
  app.post('/references/preview', async (c) => {
    const format = c.req.query('format');
    if (format !== 'txt') throw new HttpError(400, '参数 format：预览仅支持 txt（epub 按 spine 结构分章，直接上传即可）');
    const parsed = await parseTxtReference(c);
    const result = await resolveChapters(parsed.text, titlePatternOf(c));
    const chapters = nonEmptyChapters(result.chapters);
    // wholeBook 由 split 层结构化标记（无任何标题命中的「全文」兜底），向前端明示以便改用自定义规则
    const mode = result.wholeBook ? 'whole' : 'pattern';
    return c.json({
      mode,
      chapterCount: chapters.length,
      totalChars: chapters.reduce((sum, chapter) => sum + chapter.content.length, 0),
      truncated: chapters.length > PREVIEW_CHAPTER_LIMIT,
      chapters: chapters.slice(0, PREVIEW_CHAPTER_LIMIT).map((chapter) => ({
        title: chapter.title,
        chars: chapter.content.length,
        preview: chapter.content.slice(0, PREVIEW_SNIPPET_CHARS),
      })),
    });
  });

  app.get('/references', (c) => c.json(listReferences(db)));

  app.get('/references/:id', (c) => {
    const reference = getReference(db, parseId(c.req.param('id')));
    if (!reference) throw new HttpError(404, `参考书 ${c.req.param('id')} 不存在`);
    return c.json(reference);
  });

  app.delete('/references/:id', (c) => {
    const id = parseId(c.req.param('id'));
    if (!deleteReference(db, id)) throw new HttpError(404, `参考书 ${id} 不存在`);
    return c.body(null, 204);
  });

  // ---------- 逐章抽取（断点续跑） ----------

  // 发起拆书任务（#124 后台化）：202 立即返回任务 id，worker 进程内循环抽取（页面离开不中断）。
  app.post('/references/:id/extract', async (c) => {
    const referenceId = parseId(c.req.param('id'));
    if (!getReference(db, referenceId)) throw new HttpError(404, `参考书 ${c.req.param('id')} 不存在`);
    // 同书并发守卫：预检给友好 409。预检与 INSERT 之间必须无 await（TOCTOU）——部分唯一索引
    // 作库级硬保证,并发窗口漏网的约束违反由下方 catch 映射 409
    if (getActiveExtractTask(db, referenceId)) throw new HttpError(409, '该参考书正在抽取中，请勿重复发起');
    let runId: number;
    try {
      runId = startExtractTask(db, llm, referenceId);
    } catch {
      throw new HttpError(409, '该参考书正在抽取中，请勿重复发起');
    }
    return c.json({ runId }, 202);
  });

  // 停止拆书任务（#124）：running → stopping，worker 在批界优雅停（当前批不发起，无半成品）
  app.post('/references/:id/extract/stop', (c) => {
    const referenceId = parseId(c.req.param('id'));
    const row = requestStopExtract(db, referenceId);
    if (!row) throw new HttpError(409, '该参考书没有进行中的抽取任务');
    return c.json({ runId: row.id, status: row.status });
  });

  // 任务轮询端点（#124）：活跃任务优先，否则最近一次（终态汇总卡数据源）；orphan 惰性收口
  app.get('/references/:id/extract-run', (c) => {
    const referenceId = parseId(c.req.param('id'));
    const row = getLatestExtractTask(db, referenceId);
    if (!row) return c.json({ run: null });
    const status = settleIfExtractOrphan(db, row);
    return c.json({
      run: {
        id: row.id,
        status,
        stopMessage: row.stop_message,
        summary: row.summary ? (JSON.parse(row.summary) as ExtractTaskSummary) : null,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
      },
    });
  });

  // ---------- 全书骨骼提取与一键仿写（T5） ----------

  /** 全书骨骼提取：全书章节标题 + 开头片段 → 结构完整的 skeleton 条目进确认队列（不挂具体章） */
  app.post('/references/:id/extract-skeleton', async (c) => {
    const referenceId = parseId(c.req.param('id'));
    const reference = getReference(db, referenceId);
    if (!reference) throw new HttpError(404, `参考书 ${c.req.param('id')} 不存在`);
    try {
      if (!resolveRoute(db, 'extract')) throw new RouteNotConfiguredError('extract');
      if (hasPendingBookSkeleton(db, referenceId)) {
        throw new HttpError(409, '已有待确认的全书骨骼条目，请先处理后再重新提取');
      }
      const skeleton = await extractBookSkeleton(llm, reference.chapters, listChapterEntries(db, referenceId));
      const ids = insertExtractionItems(db, referenceId, [{ ...skeleton, type: 'skeleton' as const, chapterId: null, sourceSkeletonId: null }]);
      return c.json(getExtractionItem(db, ids[0]!), 201);
    } catch (cause) {
      throw mapExtractionError(cause);
    }
  });

  /** 一键仿写：对已入库的书骨骼生成全新原创设定/角色卡，产出条目带源骨骼溯源进确认队列 */
  app.post('/references/:id/adapt-skeleton', async (c) => {
    const referenceId = parseId(c.req.param('id'));
    if (!getReference(db, referenceId)) throw new HttpError(404, `参考书 ${c.req.param('id')} 不存在`);
    try {
      const { materialId } = parseBody(
        z.object({ materialId: z.number().int().positive() }).strict(),
        await readJson(c)
      );
      const skeleton = getMaterial(db, materialId);
      if (!skeleton) throw new HttpError(404, `素材 ${materialId} 不存在`);
      if (skeleton.type !== 'skeleton') throw new HttpError(400, `素材 ${materialId} 不是书骨骼，无法仿写`);
      if (!resolveRoute(db, 'outline')) throw new RouteNotConfiguredError('outline');

      const draft: BookSkeletonDraft = {
        type: 'skeleton',
        title: skeleton.title,
        content: skeleton.content,
        payload: skeleton.payload,
      };
      const items = await adaptBookSkeleton(llm, draft);
      insertExtractionItems(
        db,
        referenceId,
        items.map((item) => ({ ...item, chapterId: null, sourceSkeletonId: skeleton.id }))
      );
      return c.json({ created: items.length }, 201);
    } catch (cause) {
      throw mapExtractionError(cause);
    }
  });

  // ---------- 确认队列 ----------

  app.get('/references/:id/extractions', (c) => {
    const referenceId = parseId(c.req.param('id'));
    if (!getReference(db, referenceId)) throw new HttpError(404, `参考书 ${c.req.param('id')} 不存在`);
    const raw = c.req.query('status');
    if (raw !== undefined && raw !== '' && !(EXTRACTION_STATUSES as readonly string[]).includes(raw)) {
      throw new HttpError(400, `参数 status：应为 ${EXTRACTION_STATUSES.join('/')}`);
    }
    const status = raw === undefined || raw === '' ? undefined : (raw as ExtractionStatus);
    return c.json(listExtractionItems(db, referenceId, status));
  });

  function requirePendingItem(id: number) {
    const item = getExtractionItem(db, id);
    if (!item) throw new HttpError(404, `抽取条目 ${id} 不存在`);
    if (item.status !== 'pending') throw new HttpError(409, `抽取条目 ${id} 已处理，不可修改`);
    return item;
  }

  app.get('/extractions/:id', (c) => {
    const item = getExtractionItem(db, parseId(c.req.param('id')));
    if (!item) throw new HttpError(404, `抽取条目 ${c.req.param('id')} 不存在`);
    return c.json(item);
  });

  app.patch('/extractions/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    const item = requirePendingItem(id);
    const patch = parseMaterialFieldPatch(item.type, await readJson(c));
    const updated = updateExtractionItem(db, id, patch);
    if (!updated) throw new HttpError(409, `抽取条目 ${id} 已处理，不可修改`);
    return c.json(updated);
  });

  /**
   * 确认入库：默认新建素材并自动带参考书溯源；与全局库同类型同名时必须给出处理方式——
   * new（同名新建）/ merge（追加进已有素材，人工溯源升级为参考书溯源）/ skip（不入库）。
   */
  app.post('/extractions/:id/accept', async (c) => {
    const id = parseId(c.req.param('id'));
    const item = requirePendingItem(id);
    const { resolution, patch } = parseBody(
      z
        .object({
          resolution: z.enum(['new', 'merge', 'skip']).optional(),
          patch: z.unknown().optional(),
        })
        .strict(),
      await readJson(c)
    );

    const fieldPatch = patch === undefined ? {} : parseMaterialFieldPatch(item.type, patch);
    const title = fieldPatch.title ?? item.title;

    const conflict = findConflictMaterial(db, item.type, title);
    if (conflict && resolution === undefined) {
      throw new HttpError(409, `存在重名素材「${conflict.title}」，请选择处理方式（new/merge/skip）`);
    }

    let materialId: number | null = null;
    if (resolution !== 'skip') {
      if (resolution === 'merge') {
        if (!conflict) throw new HttpError(400, '没有可合并的重名素材');
        const existing = getMaterial(db, conflict.materialId)!;
        // 溯源章名：仿写条目指向源书骨骼；普通条目指向所属章（全书级条目为「全书」）
        const chapterLabel = item.sourceSkeleton ? `仿写自《${item.sourceSkeleton.title}》` : item.chapterTitle;
        const source: MaterialSource = { kind: 'reference', book: getReferenceTitle(db, item.referenceId) ?? '', chapter: chapterLabel };
        // 合并语义：正文追加（素材 source 为单值，本条出处随正文行内标注）、payload 只补缺键（既有素材优先）；
        // 人工溯源升级为参考书溯源
        const content = fieldPatch.content ?? item.content;
        const payload = { ...item.payload, ...fieldPatch.payload };
        const provenanceNote = `（拆书出处：${source.book} ${source.chapter}）`;
        updateMaterial(db, existing.id, {
          content: `${existing.content}\n\n${content}${provenanceNote}`,
          payload: { ...payload, ...existing.payload },
          ...(existing.source.kind === 'manual' ? { source } : {}),
        });
        materialId = existing.id;
      } else {
        materialId = acceptItemAsNew(db, item, fieldPatch);
      }
      // 入库/合并后同步向量索引（embed 路由未配置或失败不阻塞确认流程，T16）
      const material = materialId === null ? null : getMaterial(db, materialId);
      if (material) await syncMaterialEmbedding(db, llm, material);
    }

    archiveExtractionItem(db, id, 'accepted', resolution ?? 'new', materialId);
    return c.json(getExtractionItem(db, id));
  });

  app.post('/extractions/:id/reject', (c) => {
    const id = parseId(c.req.param('id'));
    requirePendingItem(id);
    archiveExtractionItem(db, id, 'rejected');
    return c.json(getExtractionItem(db, id));
  });

  /** 批量确认入库（issue #128）：单事务清空该参考书 pending 队列，重名冲突条目跳过待人工；
   * 向量索引在事务提交后逐条 best-effort 同步（embed 未配置/失败不阻塞，T16），仅回报计数 */
  app.post('/references/:id/extractions/accept-all', async (c) => {
    const referenceId = parseId(c.req.param('id'));
    if (!getReference(db, referenceId)) throw new HttpError(404, `参考书 ${referenceId} 不存在`);
    const outcome = bulkAcceptExtractionItems(db, referenceId);
    let embedFailed = 0;
    for (const materialId of outcome.materialIds) {
      const material = getMaterial(db, materialId);
      if (!material) continue;
      const result = await syncMaterialEmbedding(db, llm, material);
      if (!result.ok) embedFailed += 1;
    }
    const body: BulkAcceptResponse = { accepted: outcome.accepted, conflicts: outcome.conflicts, embedFailed };
    return c.json(body);
  });

  return app;
}

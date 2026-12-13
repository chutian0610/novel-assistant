import { Hono } from 'hono';
import { z } from 'zod';
import {
  createBook,
  deleteBook,
  getBook,
  getBookMaterial,
  insertBookMaterial,
  listBookMaterials,
  listBooks,
  removeBookMaterial,
  updateBook,
  updateBookMaterial,
  type BookRecord,
  type BookWriteInput,
  type MaterialOverrides,
  TARGET_CHAPTER_LENGTH_MIN,
  TARGET_CHAPTER_LENGTH_MAX,
} from '../books/store';
import type { DB } from '../db/open';
import { deleteChapterBlockEmbeddingsByBook } from '../embeddings/store';
import { getMaterial } from '../materials/store';
import { resolveRoute } from '../llm/resolver';
import { RouteNotConfiguredError } from '../llm/routed';
import type { LLMProvider } from '../llm/types';
import { ContractDraftError, draftBookContract } from '../books/contract-draft';
import { recommendMaterials } from '../books/material-recommend';
import { HttpError } from './errors';
import { parseMaterialFieldPatch } from './material-patch';
import { parseBody, parseId, parseQueryInt, readJson } from './validate';

/** 书契约元数据的基础规则；创建时包 default('')，PATCH 时包 optional（不带默认值防泄漏） */
const contractRules = {
  title: z.string().trim().min(1, '书名不能为空').max(200, '书名过长'),
  genre: z.string().trim().max(100, '题材过长'),
  tone: z.string().trim().max(100, '基调过长'),
  promise: z.string().trim().max(2000, '承诺过长'),
};

const bookCreateSchema = z
  .object({
    title: contractRules.title,
    genre: contractRules.genre.default(''),
    tone: contractRules.tone.default(''),
    promise: contractRules.promise.default(''),
    plannedVolumes: z.number().int().min(1, '规划卷数至少为 1').max(200, '规划卷数过多').nullable().optional(),
    arcPlan: z.string().trim().max(2000, '主线弧过长').default(''),
    targetChapterLength: z
      .number()
      .int()
      .min(TARGET_CHAPTER_LENGTH_MIN, `目标章长至少为 ${TARGET_CHAPTER_LENGTH_MIN} 字`)
      .max(TARGET_CHAPTER_LENGTH_MAX, `目标章长至多为 ${TARGET_CHAPTER_LENGTH_MAX} 字`)
      .nullable()
      .optional(),
  })
  .strict();

const bookPatchSchema = z
  .object({
    title: contractRules.title.optional(),
    genre: contractRules.genre.optional(),
    tone: contractRules.tone.optional(),
    promise: contractRules.promise.optional(),
    plannedVolumes: z.number().int().min(1, '规划卷数至少为 1').max(200, '规划卷数过多').nullable().optional(),
    arcPlan: z.string().trim().max(2000, '主线弧过长').optional(),
    targetChapterLength: z
      .number()
      .int()
      .min(TARGET_CHAPTER_LENGTH_MIN, `目标章长至少为 ${TARGET_CHAPTER_LENGTH_MIN} 字`)
      .max(TARGET_CHAPTER_LENGTH_MAX, `目标章长至多为 ${TARGET_CHAPTER_LENGTH_MAX} 字`)
      .nullable()
      .optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, '至少提供一个要更新的字段');

/** 路由通用的取书 + 404 前导（书详情类路由共享） */
export function requireBook(db: DB, id: number, rawId: string): BookRecord {
  const book = getBook(db, id);
  if (!book) throw new HttpError(404, `书 ${rawId} 不存在`);
  return book;
}

/** 契约起草请求：idea 必填（一句话核心想法），title/genre 为已有草稿参考 */
const contractDraftSchema = z
  .object({
    idea: z.string().trim().min(1, '核心想法不能为空').max(500, '核心想法过长（上限 500 字）'),
    title: z.string().trim().max(200, '书名过长').optional(),
    genre: z.string().trim().max(100, '题材过长').optional(),
  })
  .strict();

/** 契约起草错误 → HTTP 的映射（口径同 outlines/references 路由组）：路由未配置 → 409，LLM 产出不合法 → 502 */
function mapContractDraftError(cause: unknown): unknown {
  if (cause instanceof RouteNotConfiguredError) return new HttpError(409, cause.message);
  if (cause instanceof ContractDraftError) return new HttpError(502, cause.message);
  return cause;
}

/** 设置与素材之外的第三组路由：书架（书 CRUD）+ 书内素材引用（引用/覆写/移除）+ 契约 AI 起草（#135） */
export function booksRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  // 契约 AI 起草（issue #135）：无状态单草案，作者确认/修改后经 POST /books 落库；
  // 预检与 provider 内部都可能抛 RouteNotConfiguredError，统一走映射兜 409
  app.post('/books/contract-draft', async (c) => {
    try {
      const input = parseBody(contractDraftSchema, await readJson(c));
      if (!resolveRoute(db, 'outline')) throw new RouteNotConfiguredError('outline');
      return c.json(await draftBookContract(llm, input));
    } catch (cause) {
      throw mapContractDraftError(cause);
    }
  });

  app.get('/books', (c) => {
    return c.json(
      listBooks(db, {
        limit: parseQueryInt(c.req.query('limit'), 'limit', 1, 200, 50),
        offset: parseQueryInt(c.req.query('offset'), 'offset', 0, Number.MAX_SAFE_INTEGER, 0),
      })
    );
  });

  app.post('/books', async (c) => {
    const input: BookWriteInput = parseBody(bookCreateSchema, await readJson(c));
    return c.json(createBook(db, input), 201);
  });

  app.get('/books/:id', (c) => {
    return c.json(requireBook(db, parseId(c.req.param('id')), c.req.param('id')));
  });

  app.patch('/books/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    const book = updateBook(db, id, parseBody(bookPatchSchema, await readJson(c)));
    if (!book) throw new HttpError(404, `书 ${id} 不存在`);
    return c.json(book);
  });

  app.delete('/books/:id', (c) => {
    const id = parseId(c.req.param('id'));
    if (!deleteBook(db, id)) throw new HttpError(404, `书 ${id} 不存在`);
    // 正文块向量随书清理（应用层级联，v17 起无外键）
    deleteChapterBlockEmbeddingsByBook(db, id);
    return c.body(null, 204);
  });

  app.get('/books/:id/materials', (c) => {
    requireBook(db, parseId(c.req.param('id')), c.req.param('id'));
    return c.json(listBookMaterials(db, parseId(c.req.param('id'))));
  });

  // 书级素材引用 AI 推荐（issue #137）：纯检索（BM25+向量 RRF，embed 不可用降级纯 BM25），不烧 chat
  app.get('/books/:id/material-recommendations', async (c) => {
    const book = requireBook(db, parseId(c.req.param('id')), c.req.param('id'));
    const limit = parseQueryInt(c.req.query('limit'), 'limit', 1, 50, 24);
    return c.json(await recommendMaterials(db, llm, book, limit));
  });

  // 批量采纳推荐（issue #137）：逐条幂等——已引用跳过、素材缺失计数，不因单条失败整批报错
  app.post('/books/:id/materials/batch', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const { materialIds } = parseBody(
      z.object({ materialIds: z.array(z.number().int().positive()).min(1, '至少选择一个素材').max(50, '单批最多 50 条') }).strict(),
      await readJson(c)
    );
    const added: number[] = [];
    const skippedExisting: number[] = [];
    const missing: number[] = [];
    for (const materialId of [...new Set(materialIds)]) {
      if (!getMaterial(db, materialId)) {
        missing.push(materialId);
        continue;
      }
      if (insertBookMaterial(db, bookId, materialId)) added.push(materialId);
      else skippedExisting.push(materialId);
    }
    return c.json({ added, skippedExisting, missing });
  });

  app.post('/books/:id/materials', async (c) => {
    const bookId = parseId(c.req.param('id'));
    requireBook(db, bookId, c.req.param('id'));
    const { materialId } = parseBody(
      z.object({ materialId: z.number().int().positive() }).strict(),
      await readJson(c)
    );
    if (!getMaterial(db, materialId)) throw new HttpError(404, `素材 ${materialId} 不存在`);
    if (!insertBookMaterial(db, bookId, materialId)) {
      throw new HttpError(409, `素材 ${materialId} 已引用进本书`);
    }
    return c.json(getBookMaterial(db, bookId, materialId), 201);
  });

  app.patch('/books/:id/materials/:materialId', async (c) => {
    const bookId = parseId(c.req.param('id'));
    const materialId = parseId(c.req.param('materialId'));
    requireBook(db, bookId, c.req.param('id'));
    const material = getMaterial(db, materialId);
    if (!material || !getBookMaterial(db, bookId, materialId)) {
      throw new HttpError(404, `书内不存在素材 ${materialId} 的引用`);
    }
    const { overrides } = parseBody(
      z.object({ overrides: z.unknown() }).strict(),
      await readJson(c)
    );
    if (overrides === undefined) {
      throw new HttpError(400, '参数 overrides：缺失（空对象表示清除全部覆写）');
    }
    return c.json(updateBookMaterial(db, bookId, materialId, parseMaterialFieldPatch(material.type, overrides, 'overrides')));
  });

  app.delete('/books/:id/materials/:materialId', (c) => {
    const bookId = parseId(c.req.param('id'));
    const materialId = parseId(c.req.param('materialId'));
    if (!removeBookMaterial(db, bookId, materialId)) {
      throw new HttpError(404, `书内不存在素材 ${materialId} 的引用`);
    }
    return c.body(null, 204);
  });

  return app;
}

import { buildRecallQuery, fuseRanks, ranksFromRows, type RankMap } from '../materials/search';
import { embeddingSimilarity, embedRouteModel, getMaterialEmbedding } from '../embeddings/store';
import type { MaterialType } from '../materials/store';
import type { LLMProvider } from '../llm/types';
import type { DB } from '../db/open';
import type { BookRecord } from './store';

/** RRF 融合常数与 BM25 候选上限：与装填检索（packing/pack.ts relevanceLayer）同口径。
 * 向量路不设扫描上限——推荐是一次性用户触发而非逐章热路径，扫全库保证覆盖不因库大被任意截断。 */
const RRF_K = 60;
const BM25_CANDIDATE_LIMIT = 200;

/** 类型标签（服务端各模块私有，同 packing/pack.ts 惯例；展示词与 web/src/types.ts 一致） */
const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  setting: '设定卡',
  trope: '桥段',
  style: '文风样本',
  skeleton: '书骨骼',
};

export interface MaterialRecommendation {
  materialId: number;
  type: MaterialType;
  typeLabel: string;
  title: string;
  content: string;
  source: { book: string; chapter: string };
  rank: number;
}

export interface MaterialRecommendResult {
  recommendations: MaterialRecommendation[];
  /** 向量路是否已尝试参与（embed 路由已配置且查询非空）；false = 降级纯 BM25。即使素材缺向量不参与，路径本身已启用 */
  vectorPathUsed: boolean;
}

/**
 * 书级素材引用推荐（issue #137）：按书契约文本对**全局素材库**（排除本书已引用）做双路检索——
 * BM25 与向量余弦双路召回、RRF 融合名次，融合核与装填检索共享（materials/search.ts fuseRanks）。
 * 降级语义一致：embed 路由未配置 / 查询嵌入失败时向量路缺席，退化为纯 BM25，推荐永不因增强路失败而失败。
 * 纯检索实现，不烧 LLM chat 调用。
 */
export async function recommendMaterials(
  db: DB,
  llm: LLMProvider,
  book: BookRecord,
  limit: number
): Promise<MaterialRecommendResult> {
  // 查询串 = 书契约四字段；contract-draft 起草过的契约天然是最佳查询文本
  const queryText = [book.title, book.genre, book.tone, book.promise].filter((part) => part.trim() !== '').join(' ');
  const matchQuery = buildRecallQuery(queryText);

  // 路 1：FTS5(BM25)，全局库内召回；WHERE rank IS NOT NULL 过滤无匹配素材（否则 NULL 升序排最前挤掉真命中，
  // 与 pack.ts 同款过滤）
  const bm25Ranks: RankMap = new Map();
  if (matchQuery) {
    const rows = db
      .prepare(
        `SELECT material_id, rank FROM (
           SELECT materials.id AS material_id,
                  (SELECT rank FROM materials_fts WHERE materials_fts MATCH ? AND rowid = materials.id) AS rank
           FROM materials
           WHERE NOT EXISTS (SELECT 1 FROM book_materials bm WHERE bm.book_id = ? AND bm.material_id = materials.id)
         ) WHERE rank IS NOT NULL
         ORDER BY rank
         LIMIT ?`
      )
      .all(matchQuery, book.id, BM25_CANDIDATE_LIMIT) as { material_id: number; rank: number }[];
    for (const [id, rank] of ranksFromRows(rows)) bm25Ranks.set(id, rank);
  }

  // 路 2：向量余弦。embed 未配置/嵌入失败 → 整路缺席（与装填同款降级）
  const vectorRanks: RankMap = new Map();
  const embedModel = embedRouteModel(db);
  const vectorPathUsed = embedModel !== null && queryText.trim() !== '';
  if (vectorPathUsed) {
    try {
      const [queryVector] = (await llm.embed({ texts: [queryText] })).vectors;
      if (queryVector) {
        const candidates = db
          .prepare(
            `SELECT materials.id AS material_id FROM materials
             WHERE NOT EXISTS (SELECT 1 FROM book_materials bm WHERE bm.book_id = ? AND bm.material_id = materials.id)`
          )
          .all(book.id) as { material_id: number }[];
        const scored: { material_id: number; similarity: number }[] = [];
        for (const row of candidates) {
          const vector = getMaterialEmbedding(db, row.material_id, embedModel!);
          if (!vector) continue; // 缺当前模型向量的素材不参与向量路
          scored.push({ material_id: row.material_id, similarity: embeddingSimilarity(queryVector, vector) });
        }
        for (const [id, rank] of ranksFromRows(scored.sort((a, b) => b.similarity - a.similarity || a.material_id - b.material_id)))
          vectorRanks.set(id, rank);
      }
    } catch {
      // 查询嵌入失败 → 降级纯 BM25
    }
  }

  // RRF 融合核共享（materials/search.ts fuseRanks）；取 Top limit
  const fused = fuseRanks(bm25Ranks, vectorRanks, RRF_K).slice(0, limit);

  const lookup = db.prepare('SELECT id, type, title, content, source_book, source_chapter FROM materials WHERE id = ?');
  const recommendations = fused.map((entry, index) => {
    const material = lookup.get(entry.materialId) as {
      id: number;
      type: string;
      title: string;
      content: string;
      source_book: string;
      source_chapter: string;
    };
    return {
      materialId: material.id,
      type: material.type as MaterialType,
      typeLabel: MATERIAL_TYPE_LABELS[material.type as MaterialType],
      title: material.title,
      content: material.content,
      source: { book: material.source_book, chapter: material.source_chapter },
      rank: index + 1,
    };
  });
  return { recommendations, vectorPathUsed };
}

import { buildRecallQuery } from '../materials/search';
import { embeddingSimilarity, embedRouteModel, getMaterialEmbedding } from '../embeddings/store';
import type { MaterialType } from '../materials/store';
import type { LLMProvider } from '../llm/types';
import type { DB } from '../db/open';
import type { BookRecord } from './store';

/** 类型标签（服务端各模块私有，同 packing/pack.ts:109 惯例；与 web/src/types.ts 展示词一致） */
const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  setting: '设定',
  trope: '桥段',
  style: '文风',
  skeleton: '书骨骼',
};

/** RRF 融合常数与候选上限：与装填检索（packing/pack.ts relevanceLayer）同口径 */
const RRF_K = 60;
const BM25_CANDIDATE_LIMIT = 200;
const VECTOR_SCAN_LIMIT = 500;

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
  /** 向量路是否真实参与（embed 未配置/失败/查询空时降级纯 BM25） */
  vectorPathUsed: boolean;
}

type RankMap = Map<number, number>;

/** 未被本书引用的全局素材 id 集合的 SQL 片段（两路与融合共用的排除口径） */
const NOT_REFERENCED = `NOT EXISTS (SELECT 1 FROM book_materials bm WHERE bm.book_id = ? AND bm.material_id = materials.id)`;

/**
 * 书级素材引用推荐（issue #137）：按书契约文本对**全局素材库**（排除本书已引用）做双路检索——
 * BM25 与向量余弦双路召回、RRF 融合名次，与装填检索（packing/pack.ts relevanceLayer）同款口径。
 * 降级语义一致：embed 路由未配置 / 查询嵌入失败 / 素材缺当前模型向量时向量路缺席，退化为纯 BM25。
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

  // 路 1：FTS5(BM25)，全局库内召回（无可分词内容时 BM25 路缺席）
  const bm25Ranks: RankMap = new Map();
  if (matchQuery) {
    const rows = db
      .prepare(
        `SELECT materials.id AS material_id,
                (SELECT rank FROM materials_fts WHERE materials_fts MATCH ? AND rowid = materials.id) AS rank
         FROM materials
         WHERE ${NOT_REFERENCED}
         ORDER BY rank
         LIMIT ?`
      )
      .all(matchQuery, book.id, BM25_CANDIDATE_LIMIT) as { material_id: number; rank: number }[];
    rows.forEach((row, index) => bm25Ranks.set(row.material_id, index + 1));
  }

  // 路 2：向量余弦。embed 未配置/嵌入失败 → 整路缺席（与装填同款降级，推荐永不因增强路失败而失败）
  const vectorRanks: RankMap = new Map();
  const embedModel = embedRouteModel(db);
  if (embedModel !== null && queryText.trim() !== '') {
    try {
      const [queryVector] = (await llm.embed({ texts: [queryText] })).vectors;
      if (queryVector) {
        const candidates = db
          .prepare(`SELECT materials.id AS material_id FROM materials WHERE ${NOT_REFERENCED} LIMIT ?`)
          .all(book.id, VECTOR_SCAN_LIMIT) as { material_id: number }[];
        const scored: { materialId: number; similarity: number }[] = [];
        for (const row of candidates) {
          const vector = getMaterialEmbedding(db, row.material_id, embedModel);
          if (!vector) continue; // 缺当前模型向量的素材不参与向量路
          scored.push({ materialId: row.material_id, similarity: embeddingSimilarity(queryVector, vector) });
        }
        scored
          .sort((a, b) => b.similarity - a.similarity || a.materialId - b.materialId)
          .forEach((entry, index) => vectorRanks.set(entry.materialId, index + 1));
      }
    } catch {
      // 查询嵌入失败 → 降级纯 BM25
    }
  }
  const vectorPathUsed = vectorRanks.size > 0;

  // RRF 融合：score = Σ 1/(k+单路名次)；并列时 BM25 优先、再按 id 稳定排序（与装填同款）
  const candidateIds = new Set<number>([...bm25Ranks.keys(), ...vectorRanks.keys()]);
  const fused = [...candidateIds]
    .map((materialId) => {
      const bm25Rank = bm25Ranks.get(materialId);
      const vectorRank = vectorRanks.get(materialId);
      let score = 0;
      if (bm25Rank !== undefined) score += 1 / (RRF_K + bm25Rank);
      if (vectorRank !== undefined) score += 1 / (RRF_K + vectorRank);
      return { materialId, bm25Rank, score };
    })
    .sort((a, b) => b.score - a.score || (a.bm25Rank ?? Infinity) - (b.bm25Rank ?? Infinity) || a.materialId - b.materialId)
    .slice(0, limit);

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

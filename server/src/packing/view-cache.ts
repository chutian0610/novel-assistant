import type { DB } from '../db/open';
import type { InjectionView } from './pack';

/**
 * 注入视图预览缓存（issue #53）：预览的相关性选材要同步调 embedding 打分（本地 ollama 排队时
 * 可达分钟级），同一输入重复打开页面不应重复计算。
 *
 * 失效键 = 影响装填结果的全部输入的指纹：素材内容、书内引用与覆写、本章大纲、作者偏好档案、
 * 管线检索参数、任务路由、向量索引。任一变化即视为新键。内存 LRU（默认 32 条），不持久化。
 */

const MAX_ENTRIES = 32;
const cache = new Map<string, InjectionView>();

/** 影响装填结果的输入指纹：各关键表最新 updated_at + 作者偏好档案全文（该表无 updated_at） */
function fingerprint(db: DB, bookId: number, chapter: number, budget: number): string {
  const scalar = (sql: string, ...params: (number | string)[]): string => {
    const row = db.prepare(sql).get(...params) as { v: unknown } | undefined;
    return row === undefined ? '-' : String(row.v);
  };
  return JSON.stringify([
    chapter,
    budget,
    scalar('SELECT MAX(updated_at) AS v FROM materials'),
    scalar('SELECT MAX(updated_at) AS v FROM book_materials WHERE book_id = ?', bookId),
    scalar('SELECT MAX(updated_at) AS v FROM chapter_outlines WHERE volume_id IN (SELECT id FROM volumes WHERE book_id = ?)', bookId),
    scalar('SELECT MAX(updated_at) AS v FROM pipeline_configs'),
    scalar('SELECT MAX(updated_at) AS v FROM llm_task_routes'),
    scalar('SELECT MAX(updated_at) AS v FROM doc_embeddings'),
    scalar("SELECT COALESCE(theme_preference,'') || '|' || COALESCE(taboos,'') || '|' || COALESCE(style_sample_ids,'') FROM author_profile LIMIT 1"),
  ]);
}

export async function cachedInjectionView(
  db: DB,
  llm: Parameters<typeof import('./pack').buildInjectionView>[1],
  bookId: number,
  chapter: number,
  budget: number,
  build: (bookId: number, chapter: number, budget: number) => Promise<InjectionView>
): Promise<{ view: InjectionView; cached: boolean }> {
  const key = fingerprint(db, bookId, chapter, budget);
  const hit = cache.get(key);
  if (hit) {
    // LRU 触碰：删了重插，让最近使用的键保持在 Map 尾部
    cache.delete(key);
    cache.set(key, hit);
    return { view: hit, cached: true };
  }
  const view = await build(bookId, chapter, budget);
  cache.set(key, view);
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return { view, cached: false };
}

/** 测试与运维用：清空缓存 */
export function clearViewCache(): void {
  cache.clear();
}

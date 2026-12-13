import type { DB } from '../db/open';
import { createMaterial, type MaterialFieldPatch, type MaterialPayload, type MaterialSource, type MaterialType } from '../materials/store';

export type ReferenceFormat = 'txt' | 'epub';
export type ExtractionStatus = 'pending' | 'accepted' | 'rejected';
export type ExtractionResolution = 'new' | 'merge' | 'skip';

export interface ReferenceRecord {
  id: number;
  title: string;
  format: ReferenceFormat;
  chapterCount: number;
  /** 已完成 LLM 抽取的章节数（分章落盘后逐章抽取，可断点续跑） */
  extractedCount: number;
  pendingItemCount: number;
  /** 是否有该书的活跃拆书任务（running/stopping，runs 表权威状态，#124 后台化） */
  extracting: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterRecord {
  id: number;
  idx: number;
  title: string;
  content: string;
  charCount: number;
  extractStatus: 'pending' | 'done';
}

export interface ReferenceDetail extends ReferenceRecord {
  chapters: ChapterRecord[];
}

export interface ExtractionItemRecord {
  id: number;
  referenceId: number;
  /** 所属章节；null 表示全书级条目（全书骨骼提取 / 骨骼仿写产出），chapterTitle 显示为「全书」 */
  chapterId: number | null;
  chapterTitle: string;
  /** 仿写条目的源书骨骼素材（确认入库后溯源 chapter 指向它） */
  sourceSkeleton: { materialId: number; title: string } | null;
  type: MaterialType;
  title: string;
  content: string;
  payload: MaterialPayload;
  status: ExtractionStatus;
  resolution: ExtractionResolution | null;
  materialId: number | null;
  /** 重名碰撞提示：与全局库中同类型同名素材的指向（仅 pending 条目实时计算） */
  conflict: { materialId: number; title: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExtractedItemInput {
  /** null = 全书级条目（全书骨骼提取 / 骨骼仿写产出） */
  chapterId: number | null;
  type: MaterialType;
  title: string;
  content: string;
  payload: MaterialPayload;
  /** 仿写来源骨骼素材 id；非仿写条目为 null */
  sourceSkeletonId: number | null;
}

interface ReferenceRow {
  id: number;
  title: string;
  format: string;
  chapter_count: number;
  extracted_count: number;
  pending_item_count: number;
  extracting: number;
  created_at: string;
  updated_at: string;
}

interface ChapterRow {
  id: number;
  idx: number;
  title: string;
  content: string;
  extract_status: string;
}

interface ExtractionRow {
  id: number;
  reference_id: number;
  chapter_id: number | null;
  chapter_title: string | null;
  source_skeleton_id: number | null;
  source_skeleton_title: string | null;
  type: string;
  title: string;
  content: string;
  payload: string;
  status: string;
  resolution: string | null;
  material_id: number | null;
  created_at: string;
  updated_at: string;
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

// ---------- 参考书 ----------

const REFERENCE_SELECT = `
  SELECT b.*,
    (SELECT COUNT(*) FROM reference_chapters c WHERE c.reference_id = b.id) AS chapter_count,
    (SELECT COUNT(*) FROM reference_chapters c WHERE c.reference_id = b.id AND c.extract_status = 'done') AS extracted_count,
    (SELECT COUNT(*) FROM extraction_items e WHERE e.reference_id = b.id AND e.status = 'pending') AS pending_item_count,
    EXISTS (SELECT 1 FROM reference_extract_runs r WHERE r.reference_id = b.id AND r.status IN ('running', 'stopping')) AS extracting
  FROM reference_books b`;

// ---------- 拆书任务（#124 后台化）----------
// 任务生命周期在 extract-runner.ts（runs 表 + 进程内注册表）；此处仅通过 SQL 子查询投影
// extracting 字段——权威数据源是 runs 表，内存标志已退役。

function toReferenceRecord(row: ReferenceRow): ReferenceRecord {
  return {
    id: row.id,
    title: row.title,
    format: row.format as ReferenceFormat,
    chapterCount: row.chapter_count,
    extractedCount: row.extracted_count,
    pendingItemCount: row.pending_item_count,
    extracting: row.extracting === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createReference(db: DB, title: string, format: ReferenceFormat, chapters: { title: string; content: string }[]): ReferenceDetail {
  const run = db.transaction(() => {
    const info = db.prepare('INSERT INTO reference_books (title, format) VALUES (?, ?)').run(title, format);
    const referenceId = Number(info.lastInsertRowid);
    const insert = db.prepare(
      'INSERT INTO reference_chapters (reference_id, idx, title, content) VALUES (?, ?, ?, ?)'
    );
    chapters.forEach((chapter, index) => insert.run(referenceId, index + 1, chapter.title, chapter.content));
    return referenceId;
  });
  const id = run();
  return getReference(db, id)!;
}

export function listReferences(db: DB): { items: ReferenceRecord[]; total: number } {
  const rows = db.prepare(`${REFERENCE_SELECT} ORDER BY b.updated_at DESC, b.id DESC`).all() as ReferenceRow[];
  return { items: rows.map(toReferenceRecord), total: rows.length };
}

export function getReference(db: DB, id: number): ReferenceDetail | null {
  const row = db.prepare(`${REFERENCE_SELECT} WHERE b.id = ?`).get(id) as ReferenceRow | undefined;
  if (!row) return null;
  const chapters = db
    .prepare('SELECT id, idx, title, content, extract_status FROM reference_chapters WHERE reference_id = ? ORDER BY idx ASC')
    .all(id) as ChapterRow[];
  return {
    ...toReferenceRecord(row),
    chapters: chapters.map((chapter) => ({
      id: chapter.id,
      idx: chapter.idx,
      title: chapter.title,
      content: chapter.content,
      charCount: chapter.content.length,
      extractStatus: chapter.extract_status as ChapterRecord['extractStatus'],
    })),
  };
}

export function deleteReference(db: DB, id: number): boolean {
  return db.prepare('DELETE FROM reference_books WHERE id = ?').run(id).changes > 0;
}

/** 确认入库时的溯源书名（仅取 title，避免整本章节回读） */
export function getReferenceTitle(db: DB, id: number): string | null {
  const row = db.prepare('SELECT title FROM reference_books WHERE id = ?').get(id) as { title: string } | undefined;
  return row?.title ?? null;
}

// ---------- 章节（抽取状态） ----------

/** 待抽取章节：默认全部 pending 按 idx 顺序；指定 chapterIds 时只取其中仍 pending 的 */
export function pendingChapters(db: DB, referenceId: number, chapterIds?: number[]): ChapterRow[] {
  if (chapterIds && chapterIds.length > 0) {
    const placeholders = chapterIds.map(() => '?').join(',');
    return db
      .prepare(
        `SELECT id, idx, title, content, extract_status FROM reference_chapters
         WHERE reference_id = ? AND extract_status = 'pending' AND id IN (${placeholders})
         ORDER BY idx ASC`
      )
      .all(referenceId, ...chapterIds) as ChapterRow[];
  }
  return db
    .prepare(
      `SELECT id, idx, title, content, extract_status FROM reference_chapters
       WHERE reference_id = ? AND extract_status = 'pending' ORDER BY idx ASC`
    )
    .all(referenceId) as ChapterRow[];
}

export function remainingChapterCount(db: DB, referenceId: number): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM reference_chapters WHERE reference_id = ? AND extract_status = 'pending'")
      .get(referenceId) as { count: number }
  ).count;
}

export function markChapterDone(db: DB, chapterId: number): void {
  db.prepare("UPDATE reference_chapters SET extract_status = 'done' WHERE id = ?").run(chapterId);
}

// ---------- 抽取确认队列 ----------

const EXTRACTION_SELECT = `
  SELECT e.*, ch.title AS chapter_title, src.id AS source_skeleton_id, src.title AS source_skeleton_title
  FROM extraction_items e
  LEFT JOIN reference_chapters ch ON ch.id = e.chapter_id
  LEFT JOIN materials src ON src.id = e.source_skeleton_id`;

export function insertExtractionItems(db: DB, referenceId: number, items: ExtractedItemInput[]): number[] {
  const insert = db.prepare(
    'INSERT INTO extraction_items (reference_id, chapter_id, source_skeleton_id, type, title, content, payload) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const ids: number[] = [];
  const run = db.transaction(() => {
    for (const item of items) {
      const info = insert.run(
        referenceId,
        item.chapterId,
        item.sourceSkeletonId,
        item.type,
        item.title,
        item.content,
        JSON.stringify(item.payload)
      );
      ids.push(Number(info.lastInsertRowid));
    }
  });
  run();
  return ids;
}

export function listExtractionItems(db: DB, referenceId: number, status?: ExtractionStatus): { items: ExtractionItemRecord[]; total: number } {
  const rows = (
    status
      ? db.prepare(`${EXTRACTION_SELECT} WHERE e.reference_id = ? AND e.status = ? ORDER BY e.id ASC`).all(referenceId, status)
      : db.prepare(`${EXTRACTION_SELECT} WHERE e.reference_id = ? ORDER BY e.id ASC`).all(referenceId)
  ) as ExtractionRow[];
  return { items: rows.map((row) => toExtractionRecord(db, row)), total: rows.length };
}

/** 骨骼 digest 的单章条目（issue #122）：逐章抽取产出的 trope/setting。含 rejected——拒绝只影响入库，
 * 不影响「该章讲了什么」的事件信息。无 chapter_id 的全书级条目（骨骼/仿写）不参与。 */
export interface ChapterDigestEntry {
  type: 'trope' | 'setting';
  title: string;
  content: string;
}

export function listChapterEntries(db: DB, referenceId: number): Map<number, ChapterDigestEntry[]> {
  const rows = db
    .prepare(
      "SELECT chapter_id, type, title, content FROM extraction_items WHERE reference_id = ? AND chapter_id IS NOT NULL AND type IN ('trope','setting') ORDER BY chapter_id ASC, id ASC"
    )
    .all(referenceId) as { chapter_id: number; type: string; title: string; content: string }[];
  const grouped = new Map<number, ChapterDigestEntry[]>();
  for (const row of rows) {
    const entries = grouped.get(row.chapter_id) ?? [];
    entries.push({ type: row.type as ChapterDigestEntry['type'], title: row.title, content: row.content });
    grouped.set(row.chapter_id, entries);
  }
  return grouped;
}

/** 该书是否已有待确认的全书级骨骼条目（避免重复触发全书提取） */
export function hasPendingBookSkeleton(db: DB, referenceId: number): boolean {
  const row = db
    .prepare(
      "SELECT id FROM extraction_items WHERE reference_id = ? AND chapter_id IS NULL AND type = 'skeleton' AND status = 'pending' LIMIT 1"
    )
    .get(referenceId);
  return row !== undefined;
}

export function getExtractionItem(db: DB, id: number): ExtractionItemRecord | null {
  const row = db.prepare(`${EXTRACTION_SELECT} WHERE e.id = ?`).get(id) as ExtractionRow | undefined;
  return row ? toExtractionRecord(db, row) : null;
}

/** 确认前修改条目字段（payload 按键合并，与确认入库/书内覆写同语义）；仅 pending 可改，其余返回 null（由 API 映射 409） */
export function updateExtractionItem(db: DB, id: number, patch: MaterialFieldPatch): ExtractionItemRecord | null {
  const run = db.transaction(() => {
    const row = db.prepare('SELECT status FROM extraction_items WHERE id = ?').get(id) as { status: string } | undefined;
    if (!row || row.status !== 'pending') return null;
    const existing = db.prepare('SELECT title, content, payload FROM extraction_items WHERE id = ?').get(id) as {
      title: string;
      content: string;
      payload: string;
    };
    const payload: MaterialPayload = { ...parsePayload(existing.payload), ...patch.payload };
    db.prepare(
      `UPDATE extraction_items SET title = ?, content = ?, payload = ?, updated_at = ${NOW} WHERE id = ?`
    ).run(patch.title ?? existing.title, patch.content ?? existing.content, JSON.stringify(payload), id);
    return id;
  });
  const updated = run();
  return updated === null ? null : getExtractionItem(db, id);
}

/** 归档条目（accept/reject）；仅 pending 可归档，其余返回 null（由 API 映射 409） */
export function archiveExtractionItem(
  db: DB,
  id: number,
  status: 'accepted' | 'rejected',
  resolution?: ExtractionResolution,
  materialId?: number | null
): ExtractionItemRecord | null {
  const run = db.transaction(() => {
    const row = db.prepare('SELECT status FROM extraction_items WHERE id = ?').get(id) as { status: string } | undefined;
    if (!row || row.status !== 'pending') return null;
    db.prepare(
      `UPDATE extraction_items SET status = ?, resolution = ?, material_id = ?, updated_at = ${NOW} WHERE id = ?`
    ).run(status, resolution ?? null, materialId ?? null, id);
    return id;
  });
  const archived = run();
  return archived === null ? null : getExtractionItem(db, id);
}

export interface BulkAcceptOutcome {
  accepted: number;
  /** 重名冲突未入库的条目（保持 pending，留给人工逐条裁决 new/merge/skip；title 与已有素材同名） */
  conflicts: { id: number; title: string }[];
  /** 本次新建素材 id（API 层据此事后同步向量索引） */
  materialIds: number[];
}

/** 按 new 口径入库单条（单条 accept 与批量通过共用，#128 审查收敛）：溯源章名、payload 透传、归档，返回素材 id。
 * patch 可覆盖标题/正文/payload（单条确认时的人工编辑；批量无 patch 走原值）。 */
export function acceptItemAsNew(db: DB, item: ExtractionItemRecord, patch?: MaterialFieldPatch): number {
  const title = patch?.title ?? item.title;
  const content = patch?.content ?? item.content;
  const payload = { ...item.payload, ...patch?.payload };
  const chapterLabel = item.sourceSkeleton ? `仿写自《${item.sourceSkeleton.title}》` : item.chapterTitle;
  const source: MaterialSource = { kind: 'reference', book: getReferenceTitle(db, item.referenceId) ?? '', chapter: chapterLabel };
  const created = createMaterial(db, { type: item.type, title, content, payload, tags: [], source });
  archiveExtractionItem(db, item.id, 'accepted', 'new', created.id);
  return created.id;
}

/** 批量确认入库（issue #128）：单事务处理该参考书全部 pending 条目，经 acceptItemAsNew 与单条口径共用。
 * 与全局库同类型同名的条目跳过（含同批先入库产生的重名），交人工逐条处理；embed 同步在 API 层事务外做。 */
export function bulkAcceptExtractionItems(db: DB, referenceId: number): BulkAcceptOutcome {
  const run = db.transaction((): BulkAcceptOutcome => {
    const outcome: BulkAcceptOutcome = { accepted: 0, conflicts: [], materialIds: [] };
    const items = listExtractionItems(db, referenceId, 'pending').items;
    for (const item of items) {
      const conflict = findConflictMaterial(db, item.type, item.title);
      if (conflict) {
        outcome.conflicts.push({ id: item.id, title: item.title });
        continue;
      }
      outcome.materialIds.push(acceptItemAsNew(db, item));
      outcome.accepted += 1;
    }
    return outcome;
  });
  return run();
}

// ---------- 内部 ----------

function parsePayload(raw: string): MaterialPayload {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as MaterialPayload;
  } catch {
    // 落库内容均由本模块序列化，防御性兜底
  }
  return {};
}

function toExtractionRecord(db: DB, row: ExtractionRow): ExtractionItemRecord {
  const conflict =
    row.status === 'pending'
      ? findConflictMaterial(db, row.type as MaterialType, row.title)
      : null;
  return {
    id: row.id,
    referenceId: row.reference_id,
    chapterId: row.chapter_id,
    chapterTitle: row.chapter_title ?? '全书',
    sourceSkeleton:
      row.source_skeleton_id !== null && row.source_skeleton_title !== null
        ? { materialId: row.source_skeleton_id, title: row.source_skeleton_title }
        : null,
    type: row.type as MaterialType,
    title: row.title,
    content: row.content,
    payload: parsePayload(row.payload),
    status: row.status as ExtractionStatus,
    resolution: (row.resolution as ExtractionResolution | null) ?? null,
    materialId: row.material_id,
    conflict,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 重名碰撞：全局库中同类型且标题完全一致的素材（仅取最早一条作提示） */
export function findConflictMaterial(db: DB, type: MaterialType, title: string): { materialId: number; title: string } | null {
  const row = db
    .prepare('SELECT id, title FROM materials WHERE type = ? AND title = ? ORDER BY id ASC LIMIT 1')
    .get(type, title) as { id: number; title: string } | undefined;
  return row ? { materialId: row.id, title: row.title } : null;
}

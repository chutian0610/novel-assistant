import type { DB } from '../db/open';
import {
  listCharacterRelations,
  listCharacterStates,
  listForeshadows,
  listTimelineEvents,
  CHARACTER_STATE_CATEGORY_LABELS,
  FORESHADOW_STATUS_LABELS,
  type CharacterRelationRecord,
  type CharacterStateRecord,
  type ForeshadowRecord,
  type TimelineEventRecord,
} from './store';

/**
 * 事实快照（#162）：draft 注入与 verify 核查共用的事实口径——两处看同一份事实，
 * 消除「draft 看不见、verify 拿全量历史对照」的不对称。
 *
 * 口径（一律以「截至目标章」为界，upToChapter 缺省取全库）：
 * - 角色状态：每角色×类目仅保留目标章前最新一条（latest-wins，章号最大；同章取后写入的
 *   id 最大行）——伤愈/状态演进以最新为准，历史状态行不进快照（此前 verify 逐行注入
 *   原始历史，且切片口径取到最旧行，是「旧真话撞新剧情」假阳性的直接来源）
 * - 人物关系：每对有向边（from→to）仅保留目标章前最新一条——关系演进同理
 * - 时间轴：目标章前的既成事件按章升序（无 latest-wins 语义）；只保留最近 FACT_EVENT_LIMIT
 *   条防超长书失控
 * - 伏笔账本：埋设章不晚于目标章且未回收（planted/progressing）——已回收/已放弃不再约束
 * - 全部行带章号标注（时序演进对双方可见）
 * 章号上界防「未来倒灌」：重新生成早期章时，后文章节的事实不得以既定事实身份进入上下文。
 */

/** 时间轴进入快照的最大条数（按章升序取最近 N 条） */
export const FACT_EVENT_LIMIT = 100;

export interface FactSnapshot {
  states: CharacterStateRecord[];
  relations: CharacterRelationRecord[];
  events: TimelineEventRecord[];
  foreshadows: ForeshadowRecord[];
}

/** 按章升序（同章按 id 升序）稳定排序 */
function byChapterThenId<T extends { chapter: number; id: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.chapter - b.chapter || a.id - b.id);
}

/** 组内 latest-wins：按键保留章号最大（同章 id 最大）的一行，结果按章升序 */
function latestWins<T extends { chapter: number; id: number }>(rows: T[], key: (row: T) => string): T[] {
  const latest = new Map<string, T>();
  for (const row of byChapterThenId(rows)) {
    latest.set(key(row), row);
  }
  return byChapterThenId([...latest.values()]);
}

export function buildFactSnapshot(db: DB, bookId: number, upToChapter?: number): FactSnapshot {
  const atOrBefore = (chapter: number) => upToChapter === undefined || chapter <= upToChapter;
  const states = latestWins(
    listCharacterStates(db, bookId).filter((state) => atOrBefore(state.chapter)),
    (state) => `${state.name}\u0000${state.category}`
  );
  const relations = latestWins(
    listCharacterRelations(db, bookId).filter((relation) => atOrBefore(relation.chapter)),
    (relation) => `${relation.fromName}\u0000${relation.toName}`
  );
  const events = byChapterThenId(listTimelineEvents(db, bookId).filter((event) => atOrBefore(event.chapter))).slice(
    -FACT_EVENT_LIMIT
  );
  // 伏笔无「本章」概念，按埋设章升序；埋设晚于目标章的不约束该章，只保留未回收（planted/progressing）
  const foreshadows = [...listForeshadows(db, bookId)]
    .filter((item) => atOrBefore(item.plantedChapter) && (item.status === 'planted' || item.status === 'progressing'))
    .sort((a, b) => a.plantedChapter - b.plantedChapter || a.id - b.id);
  return { states, relations, events, foreshadows };
}

// ---------- 行级文本渲染（单一出口：draft 注入与 verify 核查逐字同口径） ----------
// 注：状态行仅 verify 消费（draft 侧状态走 charactersLayer 自有格式：中文类目+证据），
// 三表（关系/时间轴/伏笔）才是两处逐字同口径。

export function renderStateLine(state: CharacterStateRecord): string {
  return `${state.name}·${CHARACTER_STATE_CATEGORY_LABELS[state.category]}（第${state.chapter}章）：${state.content}`;
}

export function renderRelationLine(relation: CharacterRelationRecord): string {
  return `${relation.fromName} → ${relation.toName}：${relation.relation}（第${relation.chapter}章）`;
}

export function renderEventLine(event: TimelineEventRecord): string {
  return `第${event.chapter}章 ${event.title}：${event.content}`;
}

export function renderForeshadowLine(item: ForeshadowRecord): string {
  return `${item.title}（${FORESHADOW_STATUS_LABELS[item.status]}，埋设第${item.plantedChapter}章，目标第${item.targetChapter}章）：${item.content}`;
}

import type { DB } from '../db/open';
import {
  updateCharacterRelation,
  updateCharacterState,
  updateForeshadow,
  updateTimelineEvent,
  type CharacterRelationRecord,
  type CharacterStateRecord,
  type ForeshadowRecord,
  type TimelineEventRecord,
} from './store';
import { buildFactSnapshot } from './snapshot';
import { RouteNotConfiguredError } from '../llm/routed';
import { resolveRoute } from '../llm/resolver';
import { parseLooseJson } from '../llm/parse';
import { STRUCTURED_MAX_TOKENS, type ChatMessage, type LLMProvider } from '../llm/types';

/**
 * 修正事实预览闭环（#165，grill 裁决）：作者在挂起队列点「修正事实」时，先由 LLM 依据
 * 正文与事实库现况提出事实行修正提案，作者预览确认后才落库——事实修正从「仅标记，
 * 手工去事实面板改」变成一键闭环，同时保留作者对设定的最终控制权（无预览不落库）。
 *
 * 提案是「更新既有行」语义（table + id + 新 content/evidence）：冲突对账的事实行必然已存在；
 * 新增/删除类修正仍走事实面板手工维护（V1 边界）。apply 前逐条校验目标行存在，防陈旧提案。
 */

/** 事实行修正提案：一条目标行 + 修正后的内容/证据 */
export interface FactUpdateProposal {
  table: 'state' | 'relation' | 'timeline' | 'foreshadow';
  id: number;
  content: string;
  evidence: string;
}

/** 带「原值」的预览条目（UI 展示 diff 用） */
export interface FactResolutionPreviewEntry {
  table: FactUpdateProposal['table'];
  id: number;
  title: string;
  /** 事实成立章（伏笔为埋设章）：预览可见性——作者据此分辨改的是现行行还是历史行 */
  chapter: number;
  before: string;
  beforeEvidence: string;
  after: string;
  afterEvidence: string;
}

export interface FactResolutionPreview {
  entries: FactResolutionPreviewEntry[];
  /** 提案说明（LLM 对修正思路的一句话解释，可为空串） */
  rationale: string;
}

export class FactResolutionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactResolutionParseError';
  }
}

const PROPOSE_SYSTEM_PROMPT = `你是小说事实管理员。作者已裁决：正文为准，事实库需要向正文看齐。依据给定的【矛盾】【相关正文片段】与【事实库现况（各行均为现行有效行，带成立章号）】，提出需要修正的事实行。
只输出 JSON，不要输出任何其他文字。格式：
{"rationale":"一句话说明修正思路","updates":[{"table":"state|relation|timeline|foreshadow","id":事实行id,"content":"修正后的事实内容","evidence":"正文中支持新内容的原句或片段"}]}
要求：
- 只提与该矛盾直接相关的事实行，不加戏；无需修正时 updates 为空数组。
- content 是修正后的完整事实描述；evidence 必须是正文中出现的原句或片段。
- id 必须来自【事实库现况】中列出的行。`;

/** 修正事实提案：对照矛盾与事实库现况（与语义核查同源的「截至目标章」快照，#163 review P1-1），
 *  产出待确认的修正预览（extract 路由） */
export async function proposeFactResolution(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  input: { quote: string; explanation: string; factHint: string; draft: string }
): Promise<FactResolutionPreview> {
  if (!resolveRoute(db, 'extract')) throw new RouteNotConfiguredError('extract');
  const result = await llm.complete('extract', {
    messages: buildProposeMessages(db, bookId, idx, input),
    temperature: 0.2,
    maxTokens: STRUCTURED_MAX_TOKENS,
  });
  return parseProposal(result.content, db, bookId, idx);
}

export function parseProposal(content: string, db: DB, bookId: number, upToChapter?: number): FactResolutionPreview {
  const parsed = parseLooseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new FactResolutionParseError(`LLM 修正提案不是合法的 JSON：${content.slice(0, 80)}`);
  }
  const rationale = typeof parsed.rationale === 'string' ? parsed.rationale.trim() : '';
  const rawUpdates = Array.isArray(parsed.updates) ? parsed.updates : [];
  const lookups = buildLookups(db, bookId, upToChapter);
  const entries: FactResolutionPreviewEntry[] = [];
  for (const raw of rawUpdates.slice(0, 20)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const table = record.table;
    if (table !== 'state' && table !== 'relation' && table !== 'timeline' && table !== 'foreshadow') continue;
    const id = typeof record.id === 'number' ? Math.trunc(record.id) : NaN;
    const after = typeof record.content === 'string' ? record.content.trim() : '';
    const afterEvidence = typeof record.evidence === 'string' ? record.evidence.trim() : '';
    if (after === '' || Number.isNaN(id)) continue;
    const existing = lookups.findRow(table, id);
    if (!existing) continue; // 提案指向不存在的行：逐条丢弃（apply 前同样校验，防陈旧提案）
    entries.push({
      table,
      id,
      title: existing.title,
      chapter: existing.chapter,
      before: existing.content,
      beforeEvidence: existing.evidence,
      after,
      afterEvidence,
    });
  }
  return { entries, rationale };
}

/** 预览确认后落库：单事务（防部分更新），逐条校验目标行存在（防陈旧提案），逐表更新 content/evidence（关系为 relation 字段） */
export function applyFactResolution(db: DB, bookId: number, updates: FactUpdateProposal[], upToChapter?: number): number {
  const apply = db.transaction(() => {
    const lookups = buildLookups(db, bookId, upToChapter);
    let applied = 0;
    for (const update of updates) {
      const existing = lookups.findRow(update.table, update.id);
      if (!existing) continue;
      if (update.table === 'state') {
        updateCharacterState(db, bookId, update.id, { content: update.content, evidence: update.evidence });
      } else if (update.table === 'relation') {
        updateCharacterRelation(db, bookId, update.id, { relation: update.content, evidence: update.evidence });
      } else if (update.table === 'timeline') {
        updateTimelineEvent(db, bookId, update.id, { content: update.content, evidence: update.evidence });
      } else {
        updateForeshadow(db, bookId, update.id, { content: update.content, evidence: update.evidence });
      }
      applied += 1;
    }
    return applied;
  });
  return apply();
}

// ---------- 内部 ----------

interface FactRowView {
  table: FactUpdateProposal['table'];
  id: number;
  title: string;
  content: string;
  evidence: string;
  /** 事实成立章（伏笔为埋设章） */
  chapter: number;
}

/** 事实行现况：与语义核查同源的事实快照（latest-wins/截至目标章/未回收伏笔），upToChapter 缺省取全库 */
function buildLookups(db: DB, bookId: number, upToChapter?: number) {
  const snapshot = buildFactSnapshot(db, bookId, upToChapter);
  const rows: FactRowView[] = [
    ...snapshot.states.map(
      (state: CharacterStateRecord): FactRowView => ({
        table: 'state',
        id: state.id,
        title: `${state.name}·${state.category}`,
        content: state.content,
        evidence: state.evidence,
        chapter: state.chapter,
      })
    ),
    ...snapshot.relations.map(
      (relation: CharacterRelationRecord): FactRowView => ({
        table: 'relation',
        id: relation.id,
        title: `${relation.fromName} → ${relation.toName}`,
        content: relation.relation,
        evidence: relation.evidence,
        chapter: relation.chapter,
      })
    ),
    ...snapshot.events.map(
      (event: TimelineEventRecord): FactRowView => ({
        table: 'timeline',
        id: event.id,
        title: event.title,
        content: event.content,
        evidence: event.evidence,
        chapter: event.chapter,
      })
    ),
    ...snapshot.foreshadows.map(
      (item: ForeshadowRecord): FactRowView => ({
        table: 'foreshadow',
        id: item.id,
        title: item.title,
        content: item.content,
        evidence: item.evidence,
        chapter: item.plantedChapter,
      })
    ),
  ];
  return {
    rows,
    findRow(table: unknown, id: number): FactRowView | undefined {
      if (table !== 'state' && table !== 'relation' && table !== 'timeline' && table !== 'foreshadow') return undefined;
      return rows.find((row) => row.table === table && row.id === id);
    },
  };
}

function buildProposeMessages(
  db: DB,
  bookId: number,
  idx: number,
  input: { quote: string; explanation: string; factHint: string; draft: string }
): ChatMessage[] {
  const rows = buildLookups(db, bookId, idx).rows;
  const sections = [
    `【矛盾】${input.explanation}${input.factHint ? `\n相关事实：${input.factHint}` : ''}`,
    `【相关正文片段】${input.quote}`,
    `【正文全文】\n${input.draft}`,
  ];
  if (rows.length > 0) {
    sections.push(
      `【事实库现况】\n${rows
        .map((row) => `- (${row.table}#${row.id}) ${row.title}（第${row.chapter}章）：${row.content}`)
        .join('\n')}`
    );
  }
  return [
    { role: 'system', content: PROPOSE_SYSTEM_PROMPT },
    { role: 'user', content: sections.join('\n\n') },
  ];
}

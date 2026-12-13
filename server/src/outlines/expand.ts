import { parseLooseJson } from '../llm/parse';
import { STRUCTURED_MAX_TOKENS, type LLMProvider } from '../llm/types';
import type { BookRecord } from '../books/store';
import { OUTLINE_STATUS_LABELS, type ChapterOutlineRecord, type VolumeRecord } from './store';

/** 展开方案：AI 对某一章的一种剧情展开提案（index 从 1 起，供作者选定引用） */
export interface ExpansionOption {
  index: number;
  title: string;
  summary: string;
}

export interface ExpansionResult {
  options: ExpansionOption[];
  /** 产出方案的生效模型（路由解析结果透传） */
  model: string;
}

/** LLM 产出不合法（非 JSON / 方案数不达 3 个下限）——API 层映射 502 */
export class OutlineParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutlineParseError';
  }
}

/** 方案数契约（spec 用户故事 17）：一次 3-5 个，作者选定其中一个 */
const MIN_OPTIONS = 3;
const MAX_OPTIONS = 5;
const MAX_TITLE_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 20_000;

const EXPAND_PROMPT = `你是网文大纲编辑。给定书契约、卷纲与某章的当前章纲，为该章提出 3-5 个差异化的剧情展开方案：每个方案包含章节标题（title）与 100-200 字的展开概要（summary），方案之间在冲突来源、推进方式、章末钩子上应有明显差异。
只输出 JSON，不要输出任何其他文字。格式：
{"options":[{"title":"章节标题","summary":"剧情展开概要"}]}`;

export interface ExpandContext {
  book: BookRecord;
  volume: VolumeRecord;
  chapter: ChapterOutlineRecord;
  /** 卷在书内的序号（1 起）与章在书内的全局序号（1 起），供模型定位叙事位置 */
  volumeOrdinal: number;
  chapterOrdinal: number;
  /** 作者对展开方向的附加要求，可省略 */
  hint?: string;
}

/** 一次调用产出 3-5 个展开方案（outline 任务路由），方案无状态：作者选定后由普通编辑接口写入 */
export async function expandChapterOutline(llm: LLMProvider, ctx: ExpandContext): Promise<ExpansionResult> {
  const { book, volume, chapter } = ctx;
  const lines = [
    `【书契约】题材：${book.genre || '未填'}；基调：${book.tone || '未填'}；对读者的承诺：${book.promise || '未填'}`,
    `【卷纲】第${ctx.volumeOrdinal}卷《${volume.title}》概述：${volume.summary || '（无）'}`,
    `【本章】第${ctx.chapterOrdinal}章《${chapter.title}》（当前状态：${OUTLINE_STATUS_LABELS[chapter.status]}）\n当前章纲：${chapter.summary || '（空）'}`,
  ];
  if (ctx.hint) lines.push(`【作者要求】${ctx.hint}`);

  const result = await llm.complete('outline', {
    messages: [
      { role: 'system', content: EXPAND_PROMPT },
      { role: 'user', content: lines.join('\n') },
    ],
    temperature: 0.8,
    maxTokens: STRUCTURED_MAX_TOKENS,
  });
  return { options: parseOptions(result.content), model: result.model };
}

/** 解析 LLM 响应：容忍代码围栏与前后杂讯；非法条目逐条丢弃，有效方案不足 3 个视为整体失败 */
export function parseOptions(content: string): ExpansionOption[] {
  const parsed = parseLooseJson(content);
  const rawOptions = parsed && Array.isArray(parsed.options) ? (parsed.options as unknown[]) : null;
  if (!rawOptions) throw new OutlineParseError(`LLM 响应不是合法的展开方案 JSON：${content.slice(0, 80)}`);

  const options: { title: string; summary: string }[] = [];
  for (const raw of rawOptions.slice(0, MAX_OPTIONS)) {
    const option = sanitizeOption(raw);
    if (option) options.push(option);
  }
  if (options.length < MIN_OPTIONS) {
    throw new OutlineParseError(`LLM 只给出 ${options.length} 个有效展开方案，不足 ${MIN_OPTIONS} 个下限`);
  }
  return options.map((option, i) => ({ ...option, index: i + 1 }));
}

function sanitizeOption(raw: unknown): { title: string; summary: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const title = typeof record.title === 'string' ? record.title.trim().slice(0, MAX_TITLE_LENGTH) : '';
  const summary = typeof record.summary === 'string' ? record.summary.trim().slice(0, MAX_SUMMARY_LENGTH) : '';
  if (title === '' || summary === '') return null;
  return { title, summary };
}

// ---------- 卷纲 AI 生成（issue #139，Q7=A 多方案 / Q3=C 骨骼参照开关） ----------

/** 卷方案：AI 对新书下一卷的一种提案；chapterCount 为建议章数，仅展示不落库（volumes 无此列） */
export interface VolumeProposal {
  index: number;
  title: string;
  summary: string;
  chapterCount: number;
}

export interface VolumeProposalResult {
  options: VolumeProposal[];
  model: string;
}

export interface VolumeProposalContext {
  book: BookRecord;
  /** 已有卷（防重复立项，模型据此提出「下一卷」而非重建） */
  existingVolumes: { title: string; summary: string; chapterCount: number }[];
  /** 参照书骨骼：true 时 skeletonText 必带（调用方从本书引用的 skeleton 素材取） */
  useRefSkeleton: boolean;
  /** 已确认书骨骼的紧凑文本（调用方截断），useRefSkeleton=true 时注入 prompt */
  skeletonText?: string;
  hint?: string;
}

const VOLUME_PROPOSAL_PROMPT = `你是网文主编。给定书契约与已有卷列表，为这本书提出 3 个新卷方案：每个方案包含卷名（title）、100-200 字的叙事弧线概要（summary，写明主线冲突推进、新引入的角色/势力与卷末高潮）、建议章数（chapterCount，20-40 的整数）。方案之间在冲突来源与推进节奏上应有明显差异，且不得与已有卷重复立项。
${'参照骨骼时：只借鉴其节奏曲线与卷纲结构方法论，不得复用其中的任何专有名词（人名/势力/地名）。'}
只输出 JSON，不要输出任何其他文字。格式：
{"options":[{"title":"卷名","summary":"叙事弧线概要","chapterCount":24}]}`;

/** 一次调用产出 3 个卷方案（outline 任务路由）；方案无状态：作者采纳后由普通建卷接口写入 */
export async function proposeVolumes(llm: LLMProvider, ctx: VolumeProposalContext): Promise<VolumeProposalResult> {
  const { book } = ctx;
  const lines = [
    `【书契约】书名：${book.title || '未定'}；题材：${book.genre || '未填'}；基调：${book.tone || '未填'}；对读者的承诺：${book.promise || '未填'}`,
    ctx.existingVolumes.length > 0
      ? `【已有卷】${ctx.existingVolumes.map((v, i) => `第${i + 1}卷《${v.title}》约${v.chapterCount}章：${v.summary || '（无）'}`).join('；')}`
      : '【已有卷】无，这是本书的第一卷',
  ];
  if (ctx.useRefSkeleton && ctx.skeletonText) lines.push(`【参照书骨骼】${ctx.skeletonText}`);
  if (ctx.hint) lines.push(`【作者要求】${ctx.hint}`);

  const result = await llm.complete('outline', {
    messages: [
      { role: 'system', content: VOLUME_PROPOSAL_PROMPT },
      { role: 'user', content: lines.join('\n') },
    ],
    temperature: 0.8,
    maxTokens: STRUCTURED_MAX_TOKENS,
  });
  return { options: parseVolumeProposals(result.content), model: result.model };
}

/** 解析卷方案响应：同 expandChapterOutline 的 3 个下限契约；chapterCount 非正整数视为无效方案 */
export function parseVolumeProposals(content: string): VolumeProposal[] {
  const parsed = parseLooseJson(content);
  const rawOptions = parsed && Array.isArray(parsed.options) ? (parsed.options as unknown[]) : null;
  if (!rawOptions) throw new OutlineParseError(`LLM 响应不是合法的卷方案 JSON：${content.slice(0, 80)}`);

  const options: VolumeProposal[] = [];
  for (const raw of rawOptions.slice(0, MAX_OPTIONS)) {
    const option = sanitizeVolumeProposal(raw);
    if (option) options.push(option);
  }
  if (options.length < MIN_OPTIONS) {
    throw new OutlineParseError(`LLM 只给出 ${options.length} 个有效卷方案，不足 ${MIN_OPTIONS} 个下限`);
  }
  return options.map((option, i) => ({ ...option, index: i + 1 }));
}

function sanitizeVolumeProposal(raw: unknown): VolumeProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const title = typeof record.title === 'string' ? record.title.trim().slice(0, MAX_TITLE_LENGTH) : '';
  const summary = typeof record.summary === 'string' ? record.summary.trim().slice(0, MAX_SUMMARY_LENGTH) : '';
  const chapterCount = typeof record.chapterCount === 'number' && Number.isFinite(record.chapterCount) ? Math.round(record.chapterCount) : 0;
  if (title === '' || summary === '' || chapterCount <= 0) return null;
  return { title, summary, chapterCount, index: 0 };
}

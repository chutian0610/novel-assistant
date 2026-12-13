import { parseLooseJson } from '../llm/parse';
import { DEFAULT_TARGET_CHAPTER_LENGTH } from '../books/store';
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

// ---------- 上下文行与调用样板（三个生成服务共用，防口径漂移——#141 审查提取） ----------

function contractLine(book: BookRecord): string {
  return `【书契约】书名：${book.title || '未定'}；题材：${book.genre || '未填'}；基调：${book.tone || '未填'}；对读者的承诺：${book.promise || '未填'}`;
}

function volumeListLine(volumes: { title: string; summary: string; chapterCount: number }[]): string {
  if (volumes.length === 0) return '【已有卷】无，这是本书的第一卷';
  return `【已有卷】${volumes.map((v, i) => `第${i + 1}卷《${v.title}》约${v.chapterCount}章：${v.summary || '（无）'}`).join('；')}`;
}

/** 卷定位行：首卷承担开局责任，大结局卷收束主线（互斥，首卷优先；中段卷无定位行） */
function volumePositionLine(pos: { isFirst: boolean; isFinal: boolean }): string | null {
  if (pos.isFirst) return '【卷定位】这是全书第一卷：承担开局责任——黄金三章抓住读者、立主角目标与世界观，卷末留强钩子。';
  if (pos.isFinal) return '【卷定位】这是全书大结局卷：收束主线冲突、回收核心伏笔、推向最高潮，不留续读钩子。';
  return null;
}

function skeletonLine(skeletonText: string | undefined): string | null {
  return skeletonText ? `【参照书骨骼】${skeletonText}` : null;
}

/** outline 任务统一调用样板：system/user + temperature/maxTokens（各服务只差 prompt 文案与温度） */
async function completeOutline(
  llm: LLMProvider,
  systemPrompt: string,
  userContent: string,
  temperature: number
): Promise<{ content: string; model: string }> {
  const result = await llm.complete('outline', {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    temperature,
    maxTokens: STRUCTURED_MAX_TOKENS,
  });
  return { content: result.content, model: result.model };
}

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
    contractLine(book),
    `【卷纲】第${ctx.volumeOrdinal}卷《${volume.title}》概述：${volume.summary || '（无）'}`,
    `【本章】第${ctx.chapterOrdinal}章《${chapter.title}》（当前状态：${OUTLINE_STATUS_LABELS[chapter.status]}）\n当前章纲：${chapter.summary || '（空）'}`,
  ];
  if (ctx.hint) lines.push(`【作者要求】${ctx.hint}`);

  const expandPrompt = `${EXPAND_PROMPT}\n${expandGranularityAnchor(ctx.book.targetChapterLength ?? DEFAULT_TARGET_CHAPTER_LENGTH)}`;
  const { content, model } = await completeOutline(llm, expandPrompt, lines.join('\n'), 0.8);
  return { options: parseOptions(content), model };
}

/** 方案解析共享核：宽松 JSON → 逐条清洗 → 有效数下限校验（章纲展开/卷方案/整卷铺排共用，防口径漂移） */
function parseProposalOptions<T>(
  content: string,
  sanitize: (raw: unknown) => T | null,
  failLabel: string,
  opts: { key?: string; min?: number; max?: number } = {}
): T[] {
  const key = opts.key ?? 'options';
  const min = opts.min ?? MIN_OPTIONS;
  const max = opts.max ?? MAX_OPTIONS;
  const parsed = parseLooseJson(content);
  const rawOptions = parsed && Array.isArray(parsed[key]) ? (parsed[key] as unknown[]) : null;
  if (!rawOptions) throw new OutlineParseError(`LLM 响应不是合法的${failLabel} JSON：${content.slice(0, 80)}`);

  const options: T[] = [];
  for (const raw of rawOptions.slice(0, max)) {
    const option = sanitize(raw);
    if (option) options.push(option);
  }
  if (options.length < min) {
    throw new OutlineParseError(`LLM 只给出 ${options.length} 个有效${failLabel}，不足 ${min} 个下限`);
  }
  return options;
}

/** 解析 LLM 响应：容忍代码围栏与前后杂讯；非法条目逐条丢弃，有效方案不足 3 个视为整体失败 */
export function parseOptions(content: string): ExpansionOption[] {
  return parseProposalOptions(content, sanitizeOption, '展开方案').map((option, i) => ({ ...option, index: i + 1 }));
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
  /** 未回收伏笔账本文本（调用方从 facts 取，格式化好）；缺省 = 无伏笔或未接账本 */
  foreshadowLedger?: string;
  /** 大结局卷：收束主线、回收伏笔、不留续读钩子（issue #147）；与首卷定位互斥（首卷优先） */
  isFinal?: boolean;
  /** 参照书骨骼的紧凑文本（调用方从本书引用的 skeleton 素材取并截断）；缺省 = 不参照 */
  skeletonText?: string;
  hint?: string;
}

const VOLUME_PROPOSAL_PROMPT = `你是网文主编。给定书契约与已有卷列表，为这本书提出 3 个新卷方案：每个方案包含卷名（title）、100-200 字的叙事弧线概要（summary，写明主线冲突推进、新引入的角色/势力与卷末高潮）、建议章数（chapterCount，16-40 的整数）。方案之间在冲突来源与推进节奏上应有明显差异，且不得与已有卷重复立项。
若提供【伏笔账本】：中段卷方案应安排相关伏笔的推进或新伏笔的埋设。
若【卷定位】指定了第一卷或大结局卷，把定位要求体现在 summary 中（大结局卷的 summary 须写明收束主线与核心伏笔的回收安排）。
${'参照骨骼时：只借鉴其节奏曲线与卷纲结构方法论，不得复用其中的任何专有名词（人名/势力/地名）。'}
只输出 JSON，不要输出任何其他文字。格式：
{"options":[{"title":"卷名","summary":"叙事弧线概要","chapterCount":24}]}`;

/** 一次调用产出 3 个卷方案（outline 任务路由）；方案无状态：作者采纳后由普通建卷接口写入 */
export async function proposeVolumes(llm: LLMProvider, ctx: VolumeProposalContext): Promise<VolumeProposalResult> {
  const { book } = ctx;
  const lines = [contractLine(book), volumeListLine(ctx.existingVolumes)];
  const positioning = volumePositionLine({ isFirst: ctx.existingVolumes.length === 0, isFinal: ctx.isFinal === true });
  if (positioning) lines.push(positioning);
  const skeleton = skeletonLine(ctx.skeletonText);
  if (skeleton) lines.push(skeleton);
  if (ctx.foreshadowLedger) lines.push(ctx.foreshadowLedger);
  if (ctx.isFinal && ctx.foreshadowLedger) lines.push('【伏笔回收要求】大结局卷的 summary 必须逐一写明伏笔账本中未回收伏笔的回收安排（哪章收、怎么收）。');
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
  return parseProposalOptions(content, sanitizeVolumeProposal, '卷方案').map((option, i) => ({ ...option, index: i + 1 }));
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

// ---------- 章纲整卷铺排（issue #141，Q8=A 整卷落 draft + 页面批量把关） ----------

const MIN_CHAPTER_OUTLINES = 5;
const MAX_CHAPTER_OUTLINES = 60;

export interface ChapterOutlineDraft {
  title: string;
  summary: string;
}

export interface ChapterOutlineDraftResult {
  chapters: ChapterOutlineDraft[];
  model: string;
}

export interface ChapterOutlineAutofillContext {
  book: BookRecord;
  volume: { title: string; summary: string };
  /** 前卷概要（标题+弧线+章数），供模型衔接叙事连续性；首卷为空数组 */
  priorVolumes: { title: string; summary: string; chapterCount: number }[];
  /** 大结局卷：收束主线回收伏笔，末章不留续读钩子（issue #149，与铺排 prompt 的钩子规则互斥） */
  isFinal?: boolean;
  /** 参照书骨骼的紧凑文本（调用方取书内生效视图并截断）；缺省 = 不参照 */
  skeletonText?: string;
}

/** 颗粒度锚点（#169 review P2-2）：按书内目标章长生成，章纲剧情量与正文篇幅约定同源 */
function granularityAnchor(target: number): string {
  return `颗粒度锚点：每章概要只装单章目标篇幅（约 ${target} 字）能承载的剧情量——约 1 个核心冲突加 2-3 个场景；装不下的剧情拆到后续章，不要把一条完整故事线塞进一章。`;
}

function expandGranularityAnchor(target: number): string {
  return `展开概要的剧情量以单章目标篇幅（约 ${target} 字）能写完为准——约 1 个核心冲突加 2-3 个场景，不要塞入超过单章容量的剧情。`;
}

const AUTOFILL_PROMPT_BASE = `你是网文大纲编辑。给定书契约、本卷卷纲与前卷概要，为这一卷铺出全部章纲草案：每章包含章节标题（title）与 80-150 字的剧情概要（summary）。
要求：章数按卷纲信息量定（16-40 章）；相邻章之间剧情有推进关系；不得与前卷剧情重复。
`;
/** 章末规则二选一（issue #149）：普通卷每章留钩追读；大结局卷收束主线，末章不留续读钩子 */
const AUTOFILL_RULE_NORMAL = '每章末尾有钩子。';
const AUTOFILL_RULE_FINAL = '本卷为全书大结局：整体收束主线冲突、回收核心伏笔、推向最高潮，末章收束全卷、不留续读钩子。';
const AUTOFILL_FORMAT = `只输出 JSON，不要输出任何其他文字。格式：
{"chapters":[{"title":"章节标题","summary":"剧情概要"}]}`;

/** 整卷铺出章纲草案（outline 任务路由）：草案无状态，落库由路由层批量写入 draft 状态 */
export async function proposeChapterOutlines(llm: LLMProvider, ctx: ChapterOutlineAutofillContext): Promise<ChapterOutlineDraftResult> {
  const { book, volume } = ctx;
  const lines = [
    contractLine(book),
    `【本卷】《${volume.title}》概述：${volume.summary || '（无）'}`,
    ctx.priorVolumes.length > 0
      ? `【前卷概要】${ctx.priorVolumes.map((v, i) => `第${i + 1}卷《${v.title}》约${v.chapterCount}章：${v.summary || '（无）'}`).join('；')}`
      : '【前卷概要】无，这是本书的第一卷',
  ];
  const positioning = volumePositionLine({ isFirst: false, isFinal: ctx.isFinal === true });
  if (positioning) lines.push(positioning);
  const skeleton = skeletonLine(ctx.skeletonText);
  if (skeleton) lines.push(skeleton);

  const anchor = granularityAnchor(ctx.book.targetChapterLength ?? DEFAULT_TARGET_CHAPTER_LENGTH);
  const prompt = `${AUTOFILL_PROMPT_BASE}\n${anchor}\n${ctx.isFinal ? AUTOFILL_RULE_FINAL : AUTOFILL_RULE_NORMAL}\n${AUTOFILL_FORMAT}`;
  const { content, model } = await completeOutline(llm, prompt, lines.join('\n'), 0.7);
  return { chapters: parseChapterOutlineDrafts(content), model };
}

/** 解析章纲草案：数量按卷纲自定（≥5 有效否则失败，上限 60 截断）；复用章纲展开的字段清洗 */
export function parseChapterOutlineDrafts(content: string): ChapterOutlineDraft[] {
  return parseProposalOptions(content, sanitizeOption, '章纲草案', {
    key: 'chapters',
    min: MIN_CHAPTER_OUTLINES,
    max: MAX_CHAPTER_OUTLINES,
  });
}

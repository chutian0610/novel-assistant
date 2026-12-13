import { parseLooseJson } from '../llm/parse';
import { resolveRoute } from '../llm/resolver';
import { RouteNotConfiguredError } from '../llm/routed';
import { LLMError, STRUCTURED_MAX_TOKENS, type ChatRequest, type LLMProvider } from '../llm/types';
import { MATERIAL_TYPES, PAYLOAD_FIELDS, type MaterialPayload, type MaterialType } from '../materials/store';
import type { DB } from '../db/open';
import { insertExtractionItems, markChapterDone, pendingChapters, remainingChapterCount, type ChapterDigestEntry, type ChapterRecord } from './store';

/** 单章最多入队条数，约束异常 LLM 输出的规模 */
const MAX_ITEMS_PER_CHAPTER = 20;
const MAX_TITLE_LENGTH = 200;
const MAX_CONTENT_LENGTH = 50_000;

/** 单章正文截断上限（issue #77）：网文章节 2-7k 字且素材集中在前段，超长章全量进 prompt
 * 只徒增消耗（上下文越大成本越大）。可用环境变量 EXTRACT_PREVIEW_CHARS 调整。 */
const EXTRACT_PREVIEW_CHARS = Number(process.env.EXTRACT_PREVIEW_CHARS) || 4_000;

/** 单批抽取的并发章数（issue #77）：extract 走 effort=low 后单章仅数秒，受限并发把数百章
 * 长书的逐章抽取总时长压到约 1/N；默认保守 3 防网关限流。可用环境变量 EXTRACT_CONCURRENCY 调整。 */
const EXTRACT_CONCURRENCY = Math.max(1, Number(process.env.EXTRACT_CONCURRENCY) || 3);

/** 解析失败重试（issue #130）：M3.1 偶发输出截断 JSON（悬挂键截断连 parse.ts 括号补全都救不回），
 * 实证失败章续跑重试一次即过——对 ExtractionParseError 退避重试消化偶发故障；默认 3 次尝试
 * （1 次原调 + 2 次重试，比实证的「重试一次即过」留一档余量）；非解析错误维持一次失败即 failed 的原语义。
 * 尝试数与退避基数均动态读环境变量（测试可注零延迟；延迟 0 合法，尝试数下限 1）。 */
const getParseAttempts = (): number => {
  const parsed = Number(process.env.EXTRACT_PARSE_ATTEMPTS);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 3;
};
const getRetryDelayMs = (): number => Math.max(0, Number(process.env.EXTRACT_RETRY_DELAY_MS ?? 1_000));

async function extractChapterWithRetry(llm: LLMProvider, chapterTitle: string, content: string): Promise<ExtractedMaterial[]> {
  let lastError: ExtractionParseError | null = null;
  for (let attempt = 1; attempt <= getParseAttempts(); attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, getRetryDelayMs() * (attempt - 1)));
    try {
      return await extractChapter(llm, chapterTitle, content);
    } catch (cause) {
      // 非 ExtractionParseError（含 RouteNotConfiguredError）不重试：路由丢失等原样抛出，
      // 由调用方按原语义处理（停分发 / 入 failed）
      if (!(cause instanceof ExtractionParseError)) throw cause;
      lastError = cause;
    }
  }
  throw lastError!;
}

const SYSTEM_PROMPT = `你是网文拆书助手，从给定章节中抽取四类素材：setting（设定卡：世界观/人物/物品/势力/地点）、trope（桥段：冲突模式与情节展开）、style（文风样本：场景描写与句式节奏）、skeleton（书骨骼：节奏曲线/卷纲结构/人物原型）。
只输出 JSON，不要输出任何其他文字。格式：
{"materials":[{"type":"setting","title":"素材标题","content":"素材正文","payload":{}}]}
payload 可用键：setting→category；trope→structure；style→rhythm；skeleton→pacingCurve/volumeStructure/archetypes。
章节中没有值得积累的内容时输出 {"materials":[]}。`;

export interface ExtractRunResult {
  processed: { chapterId: number; chapterTitle: string; itemCount: number }[];
  failed: { chapterId: number; chapterTitle: string; error: string }[];
  remaining: number;
}

/** LLM 抽取/仿写产出的通用条目形状 */
export interface ExtractedMaterial {
  type: MaterialType;
  title: string;
  content: string;
  payload: MaterialPayload;
}

/**
 * 逐章抽取：每章独立调用 extract 任务路由，成功即落盘（条目 + 章节标记 done），
 * 单章失败不影响其余章节——失败的章保持 pending，下次请求继续（断点续跑）。
 * 批内按 EXTRACT_CONCURRENCY 受限并发调用（issue #77）；同步假实现下响应脚本仍按章序消费，
 * 真实网关下各章完成顺序不定，返回的 processed/failed 按章序排序保证稳定。
 * 路由未配置时整体抛 RouteNotConfiguredError（由 API 层映射 409）。
 */
export async function runExtraction(
  db: DB,
  llm: LLMProvider,
  referenceId: number,
  options: { chapterIds?: number[]; limit?: number } = {}
): Promise<ExtractRunResult> {
  if (!resolveRoute(db, 'extract')) throw new RouteNotConfiguredError('extract');

  const limit = options.limit ?? 1;
  const chapters = pendingChapters(db, referenceId, options.chapterIds).slice(0, limit);
  const processed: ExtractRunResult['processed'] = [];
  const failed: ExtractRunResult['failed'] = [];
  const orderById = new Map(chapters.map((chapter, index) => [chapter.id, index]));

  // 受限并发的工作池（issue #77）：游标分发章节，单章失败入 failed 不中断其余；
  // 路由丢失（提取中被删）停止分发新章并整体抛出，与原串行语义一致
  let cursor = 0;
  let routeLost: RouteNotConfiguredError | null = null;
  const worker = async (): Promise<void> => {
    while (cursor < chapters.length && routeLost === null) {
      const chapter = chapters[cursor++]!;
      try {
        const items = await extractChapterWithRetry(llm, chapter.title, chapter.content);
        db.transaction(() => {
          insertExtractionItems(
            db,
            referenceId,
            items.map((item) => ({ ...item, chapterId: chapter.id, sourceSkeletonId: null }))
          );
          markChapterDone(db, chapter.id);
        })();
        processed.push({ chapterId: chapter.id, chapterTitle: chapter.title, itemCount: items.length });
      } catch (cause) {
        if (cause instanceof RouteNotConfiguredError) {
          routeLost = cause;
          return;
        }
        const message = cause instanceof Error ? cause.message : String(cause);
        failed.push({ chapterId: chapter.id, chapterTitle: chapter.title, error: message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(EXTRACT_CONCURRENCY, chapters.length) }, () => worker()));

  if (routeLost) throw routeLost;
  const byChapterOrder = (a: { chapterId: number }, b: { chapterId: number }) =>
    orderById.get(a.chapterId)! - orderById.get(b.chapterId)!;
  processed.sort(byChapterOrder);
  failed.sort(byChapterOrder);
  return { processed, failed, remaining: remainingChapterCount(db, referenceId) };
}

// ---------- 全书骨骼提取（T5） ----------

/** 全书上下文规模上限：最多均匀采样 60 章、每章取开头 400 字 */
const SKELETON_MAX_CHAPTERS = 60;
const SKELETON_CHAPTER_PREVIEW = 400;

/** 骨骼 prompt 的字符预算（issue #52）：约 2 字符/token 的中文粗估，按输出预算的一半留输入，
 * 防止小 ctx 模型（ollama 默认 4k/16k）输入截断后模型跟丢任务复读原文。超限按比例缩减每章预览字数。 */
const SKELETON_PROMPT_CHAR_BUDGET = Number(process.env.SKELETON_PROMPT_CHAR_BUDGET) || 24_000;

const SKELETON_PROMPT = `你是网文结构分析师。根据参考书的章节要点（抽取条目〔trope〕〔setting〕）或开头片段，提炼整本书的书骨骼：节奏曲线（pacingCurve）、卷纲结构（volumeStructure）、人物原型（archetypes），三个字段都不得为空。
只输出 JSON，不要输出任何其他文字。格式：
{"materials":[{"type":"skeleton","title":"一句话概括该书结构","content":"结构方法论描述","payload":{"pacingCurve":"...","volumeStructure":"...","archetypes":"..."}}]}`;

export type BookSkeletonDraft = ExtractedMaterial & { type: 'skeleton' };

/** 按字符预算计算每章预览字数：预算内按 SKELETON_CHAPTER_PREVIEW 足额给；超限按比例缩减（下限 120 字符）。
 * reservedChars 为条目部分已占用的预算（issue #122 条目优先,片段按剩余均分）。返回实际采用的预览字数。 */
export function resolvePreviewChars(chapterCount: number, reservedChars = 0): number {
  const titleAllowance = chapterCount * 20; // 每章标题行【】+分隔的粗估
  const budget = SKELETON_PROMPT_CHAR_BUDGET - titleAllowance - reservedChars;
  const proportional = Math.floor(budget / chapterCount);
  return Math.max(120, Math.min(SKELETON_CHAPTER_PREVIEW, proportional));
}

/** 全书均匀采样（issue #77）：超长书不再头部截取——全书等距取 N 个采样点（含首尾两端，
 * 结局对结构同样关键），后半部分的结构信息不丢失。间距 &gt;1 时采样点严格递增，无重复。 */
function sampleSkeletonChapters(chapters: ChapterRecord[]): ChapterRecord[] {
  if (chapters.length <= SKELETON_MAX_CHAPTERS) return chapters;
  const step = (chapters.length - 1) / (SKELETON_MAX_CHAPTERS - 1);
  const picked: ChapterRecord[] = [];
  for (let i = 0; i < SKELETON_MAX_CHAPTERS; i += 1) {
    picked.push(chapters[Math.round(i * step)]!);
  }
  return picked;
}

/** 单章条目段：〔trope〕标题:content〔setting〕标题:content（紧凑单行） */
function entryDigest(entries: ChapterDigestEntry[]): string {
  return entries.map((entry) => `〔${entry.type}〕${entry.title}：${entry.content}`).join('');
}

/** 从全书章节提取结构完整的书骨骼；产出缺任一必备键视为失败。
 * 输入混合策略（issue #122）：已抽取章节用其 trope/setting 条目（完整事件流）,
 * 未抽取章节回退开头片段采样（issue #77 等距采样,纯采样态行为与现状完全一致）。
 * 条目优先占预算（issue #122）：片段预览按「预算 − 条目部分」均分;缩到下限仍超则告警不硬截
 * （条目硬截会破坏单章语义,云模型上下文远大于保守预算）。prompt 如实标注输入构成。 */
export async function extractBookSkeleton(
  llm: LLMProvider,
  chapters: ChapterRecord[],
  chapterEntries: Map<number, ChapterDigestEntry[]>
): Promise<BookSkeletonDraft> {
  // 过滤时带出条目,消除 get 处的非空断言
  const entryChapters = chapters.flatMap((chapter) => {
    const entries = chapterEntries.get(chapter.id);
    return entries ? [{ chapter, entries }] : [];
  });
  const entryPart = entryChapters
    .map(({ chapter, entries }) => `【${chapter.title}】\n${entryDigest(entries)}`)
    .join('\n\n');
  const entryChars = entryChapters.reduce(
    (sum, { chapter, entries }) => sum + `【${chapter.title}】\n`.length + entryDigest(entries).length,
    0
  );
  const unextractedCount = chapters.length - entryChapters.length;
  // 采样上限只作用于开头片段组——条目紧凑,全保留以维持完整事件流
  const sampledChapters = sampleSkeletonChapters(chapters.filter((chapter) => !chapterEntries.has(chapter.id)));
  const previewChars = resolvePreviewChars(sampledChapters.length, entryChars);
  const previewTruncated = previewChars < SKELETON_CHAPTER_PREVIEW;
  const previewPart = sampledChapters
    .map((chapter) => `【${chapter.title}】\n${chapter.content.slice(0, previewChars)}`)
    .join('\n\n');
  const digest = [entryPart, previewPart].filter((part) => part !== '').join('\n\n');
  const totalChars = digest.length;
  // 纯采样态 scope 与现状（#77）逐字一致;混合态如实标注两种输入构成
  const scope =
    entryChapters.length === 0
      ? sampledChapters.length === chapters.length
        ? `全书 ${chapters.length} 章`
        : `全书 ${chapters.length} 章均匀采样 ${sampledChapters.length} 章`
      : [
          `全书 ${chapters.length} 章`,
          `${entryChapters.length} 章为抽取条目`,
          sampledChapters.length > 0
            ? `${sampledChapters.length} 章为开头片段${sampledChapters.length < unextractedCount ? '（等距采样）' : ''}`
            : null,
        ]
          .filter(Boolean)
          .join('，');
  if (previewTruncated || totalChars > SKELETON_PROMPT_CHAR_BUDGET) {
    console.warn(
      `[skeleton] 输入约 ${totalChars} 字符（预算 ${SKELETON_PROMPT_CHAR_BUDGET}${previewTruncated ? `，片段预览已缩减至 ${previewChars} 字` : ''}）——当前模型上下文可能不足，产出质量可能下降`
    );
  }
  const request: ChatRequest = {
    messages: [
      { role: 'system', content: SKELETON_PROMPT },
      {
        role: 'user',
        content: `【章节一览（${scope}${previewTruncated ? `，每章预览已缩减至 ${previewChars} 字` : ''}）】\n${digest}`,
      },
    ],
    temperature: 0.2,
    maxTokens: STRUCTURED_MAX_TOKENS,
  };
  const result = await llm.complete('extract', request);
  const items = parseExtraction(result.content);
  const skeleton = items.find((item) => item.type === 'skeleton');
  if (!skeleton) throw new ExtractionParseError('LLM 响应中没有书骨骼条目');
  return { ...skeleton, type: 'skeleton' as const };
}

// ---------- 书骨骼一键仿写（T5） ----------

const ADAPT_PROMPT = `你是网文创意生成器。给定一份书骨骼（节奏曲线/卷纲结构/人物原型），生成一套全新原创的设定卡（世界观/人物/势力/地点/物品，payload.category 标注领域），共 4-8 条，其中人物卡至少 2 条。
铁律：只借鉴结构方法论，不得复述参考书原文段落；所有人名/势力名/地名/物品名必须重新命名，不得复用源材料中出现的任何专有名词。
只输出 JSON，不要输出任何其他文字。格式：
{"materials":[{"type":"setting","title":"全新名称","content":"设定描述","payload":{"category":"人物|势力|地点|物品|世界观"}}]}`;

export type AdaptedSetting = ExtractedMaterial & { type: 'setting' };

/** 基于源书骨骼生成全新设定卡（只保留 setting 条目，空产出视为失败） */
export async function adaptBookSkeleton(llm: LLMProvider, skeleton: BookSkeletonDraft): Promise<AdaptedSetting[]> {
  const request: ChatRequest = {
    messages: [
      { role: 'system', content: ADAPT_PROMPT },
      {
        role: 'user',
        content: `【源书骨骼】${skeleton.title}\n【结构方法论】\n${skeleton.content}\n【节奏曲线】${skeleton.payload.pacingCurve ?? ''}\n【卷纲结构】${skeleton.payload.volumeStructure ?? ''}\n【人物原型】${skeleton.payload.archetypes ?? ''}`,
      },
    ],
    temperature: 0.8,
    maxTokens: STRUCTURED_MAX_TOKENS,
  };
  const result = await llm.complete('outline', request);
  const items = parseExtraction(result.content)
    .filter((item): item is AdaptedSetting => item.type === 'setting')
    .slice(0, MAX_ITEMS_PER_CHAPTER);
  if (items.length === 0) throw new ExtractionParseError('仿写未产出任何设定条目');
  return items;
}

async function extractChapter(llm: LLMProvider, chapterTitle: string, content: string) {
  // 正文截断（issue #77）：素材集中前段是网文惯例，超长章截取并在 prompt 中如实标注截取口径
  const body =
    content.length > EXTRACT_PREVIEW_CHARS
      ? `${content.slice(0, EXTRACT_PREVIEW_CHARS)}\n（本章共 ${content.length} 字，已截取前 ${EXTRACT_PREVIEW_CHARS} 字）`
      : content;
  const request: ChatRequest = {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `【章节标题】${chapterTitle}\n【章节正文】\n${body}` },
    ],
    temperature: 0.2,
    maxTokens: STRUCTURED_MAX_TOKENS,
  };
  const result = await llm.complete('extract', request);
  return parseExtraction(result.content);
}

export class ExtractionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractionParseError';
  }
}

/** 解析 LLM 响应：容忍代码围栏与前后杂讯；非法条目逐条丢弃，整体非 JSON 视为失败 */
export function parseExtraction(content: string): ExtractedMaterial[] {
  const parsed = parseLooseJson(content);
  const materials = parsed && Array.isArray(parsed.materials) ? (parsed.materials as unknown[]) : null;
  if (parsed === null || materials === null) {
    throw new ExtractionParseError(`LLM 响应不是合法的抽取 JSON：${content.slice(0, 80)}`);
  }
  if (!materials) throw new ExtractionParseError('LLM 响应缺少 materials 数组');

  const items: { type: MaterialType; title: string; content: string; payload: MaterialPayload }[] = [];
  for (const raw of materials.slice(0, MAX_ITEMS_PER_CHAPTER)) {
    const item = sanitizeItem(raw);
    if (item) items.push(item);
  }
  return items;
}

function sanitizeItem(raw: unknown): ExtractedMaterial | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  const title = typeof record.title === 'string' ? record.title.trim().slice(0, MAX_TITLE_LENGTH) : '';
  const content = typeof record.content === 'string' ? record.content.trim().slice(0, MAX_CONTENT_LENGTH) : '';
  if (typeof type !== 'string' || !(MATERIAL_TYPES as readonly string[]).includes(type)) return null;
  if (title === '' || content === '') return null;

  const allowedKeys = new Set(PAYLOAD_FIELDS[type as MaterialType].map((rule) => rule.key));
  const payload: MaterialPayload = {};
  if (record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)) {
    for (const [key, value] of Object.entries(record.payload)) {
      if (allowedKeys.has(key) && typeof value === 'string' && value.trim() !== '') {
        payload[key] = value.trim();
      }
    }
  }
  // 结构完整契约：书骨骼必须三键齐备（节奏曲线/卷纲结构/人物原型），残缺骨骼直接丢弃——
  // 否则确认入库时无法通过素材 schema 校验
  if (type === 'skeleton' && !PAYLOAD_FIELDS.skeleton.every((rule) => (payload[rule.key] ?? '') !== '')) {
    return null;
  }
  return { type: type as MaterialType, title, content, payload };
}

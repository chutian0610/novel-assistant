import { DEFAULT_TARGET_CHAPTER_LENGTH, getBook } from '../books/store';
import { getDetectorConfig } from '../detectors/config';
import {
  analyzeText,
  METRIC_LABELS,
  splitSentences,
  type DetectionReport,
  type MetricResult,
  type MetricThreshold,
} from '../detectors/metrics';
import type { DB } from '../db/open';
import { extractFacts } from '../facts/extract-facts';
import { analyzeChapter } from '../radar/analyze';
import { syncChapterBlockEmbeddings } from '../embeddings/store';
import {
  buildFactSnapshot,
  renderEventLine,
  renderForeshadowLine,
  renderRelationLine,
  renderStateLine,
} from '../facts/snapshot';
import { RouteNotConfiguredError } from '../llm/routed';
import { resolveRoute } from '../llm/resolver';
import { parseLooseJson } from '../llm/parse';
import { STRUCTURED_MAX_TOKENS, VERIFY_MAX_TOKENS, type ChatMessage, type LLMProvider } from '../llm/types';
import { PackingRangeError } from '../packing/pack';
import { getPipelineConfig } from './config';
import { appendVerdictLog } from './verdict-log';
import {
  advanceRun,
  commitChapterRun,
  type CommitOutcome,
  countPendingSuspensions,
  createSuspension,
  getRun,
  listSuspensions,
  resolveSuspension,
  upsertChapterMetrics,
  type PipelineRunRecord,
  type PipelineStage,
  type SemanticConflict,
  type SemanticConfidence,
  type SemanticReport,
  type SuspensionRecord,
} from './store';

/**
 * verify→fix 闭环（T11）：verify 出双报告（8 维确定性检测 + LLM 语义核查对照事实库），
 * fix 对不达标段落定向重写（只动问题段落、带前后文保文风，默认最多 2 轮），
 * 轮次用尽仍不达标或存在语义冲突 → 挂起进人工裁决队列。
 *
 * 断点续跑契约与 prepare/draft 一致：双报告落盘后 stage 推进到 fix；
 * fix 每轮重写后清空报告、stage 退回 verify 强制复检；挂起（status=suspended）后
 * 队列裁决/重写动作经同一入口 driveVerification 续跑。
 *
 * 闸门规则（gate）：
 * - 检测：有不达标维时先走 fix 轮；轮次用尽后看当前轮（round = fixRounds）的挂起项——
 *   有 pending 即挂起，全部已裁决（ignore/fact）视作人工放行，无项则建项挂起。
 * - 语义：冲突项按 quote 对账——pending 与当前冲突集保持一致（消失的自动消除），
 *   已裁决（ignore/fact）的 quote 不再重建；有 pending 即挂起。
 */

/** 定向重写默认最多 2 轮（spec Further Notes；接入点预留 verify/fix 之后仍适用） */
export const MAX_FIX_ROUNDS = 2;

/** 语义冲突自动修复轮上限（#165）：首次冲突不挂起，先自动定向重写一轮；仍冲突才进队列。
 *  与检测 MAX_FIX_ROUNDS 独立计数（grill 裁决：语义轮不得挤占检测轮） */
export const MAX_SEMANTIC_FIX_ROUNDS = 1;

/** 字数压缩轮上限（#169）：正文超目标章长容忍带时先自动压缩一轮；仍超限才建篇幅挂起。
 *  独立计数；auto 挂机下篇幅挂起不进检测自动放行名单（grill 裁决：停人调章纲） */
export const MAX_LENGTH_FIX_ROUNDS = 1;

/** 目标章长容忍带（#169 grill 裁决）：0.6×~1.5× 目标字数，双边 */
const LENGTH_BAND_MIN = 0.6;
const LENGTH_BAND_MAX = 1.5;

/** 正文内容指纹（#169 review P0-1）：篇幅裁决的接受/等待作用域键——按字数限定会在
 *  「不同文本恰好等长」时误命中（实测：压缩产物与被接受文本等长 → 旧 ignore 静默放行新文） */
export function textFingerprint(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/** 语义冲突清单上限（防 prompt 失控） */
const MAX_CONFLICTS = 20;

/** 阶段执行失败（产物已落盘、run 已记 failed），API 层映射 502 */
/** semantic 挂起的 quote 在正文变更后失效（issue #62）：rewrite 无法定位段落，
 * API 层映射为 409，客户端据此改走 resolve-ignore（闸门会用当前正文重新评估） */
export class QuoteStaleError extends Error {}

export class PipelineStageError extends Error {
  constructor(
    public readonly stage: PipelineStage,
    message: string
  ) {
    super(message);
    this.name = 'PipelineStageError';
  }
}

/** LLM 语义核查产出不合法（非 JSON / 字段缺失） */
export class SemanticParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SemanticParseError';
  }
}

export type GateVerdict = 'commit' | 'suspended';

/**
 * verify→fix 主循环：从当前 run 状态驱动到「可 commit」或「挂起」。
 * 入口 stage 必须是 verify（报告未出）或 fix（报告已出待闸门）。
 */
export async function driveVerification(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number
): Promise<GateVerdict> {
  for (;;) {
    const run = requireRun(db, bookId, idx);
    if (run.stage === 'verify') {
      await executeVerify(db, llm, bookId, idx, run);
      continue;
    }
    if (run.stage !== 'fix') return 'commit';
    const outcome = await runGate(db, llm, bookId, idx, run);
    if (outcome === 'suspended') return 'suspended';
    if (outcome === 'loop') continue;
    return 'commit';
  }
}

// ---------- verify：双报告 ----------

/**
 * 语义核查 system prompt（#162 降噪版）：对照事实快照找矛盾，只输出 JSON。
 * 判定规则与 confidence 分级是 grill 裁决的降噪三件套——此前仅一句「检查是否存在矛盾」，
 * 无时序演进规则、无保守指令，核查器天然偏激进（春台几许前 4 章 14 条冲突的直接成因之一）。
 */
const SEMANTIC_SYSTEM_PROMPT = `你是小说事实核查员。对照给定的事实快照（人物状态、人物关系、时间轴、伏笔账本）检查正文是否存在与之矛盾的设定或情节。
判定规则：
- 只报确定性矛盾：正文陈述与事实快照明确相悖才报；拿不准的以 low 置信度记录，不作为矛盾结论。
- 事实按章号演进：角色状态与人物关系以最新章为准，旧状态被新状态取代是正常演进，不是矛盾；剧情正常推进（伤愈、关系变化、获得新物品、境界提升）不算冲突，只有与最新状态明确相悖才算。
- 时间轴事件是既成事实：正文重述既有事件时，人物、动作、结果与记录不一致才算改写冲突；措辞压缩、换说法不是冲突；推进新剧情不是冲突。
- 伏笔按账本计划兑现是正常推进；提前揭底、变更兑现方式或与埋设内容矛盾才是冲突。
只输出 JSON，不要输出任何其他文字。格式：
{"conflicts":[{"quote":"正文中矛盾的原句","explanation":"矛盾说明","factHint":"冲突的事实摘要","confidence":"high|medium|low"}]}
无矛盾时 conflicts 为空数组。quote 必须是正文中的原句摘录；confidence 取值 high（明确相悖）、medium（高度疑似）、low（存疑）。`;

async function executeVerify(db: DB, llm: LLMProvider, bookId: number, idx: number, run: PipelineRunRecord): Promise<void> {
  const draft = run.draftContent;
  if (draft === null) throw new Error('draft 产物缺失（断点状态不一致）');

  let semantic: SemanticReport;
  try {
    if (!resolveRoute(db, 'verify')) throw new RouteNotConfiguredError('verify');
    const result = await llm.complete('verify', {
      messages: buildSemanticMessages(db, bookId, idx, draft),
      temperature: 0.2,
      // 语义核查是思考量最失控的任务（全文+事实库多约束），独立预算给到 64k（issue #64）
      maxTokens: VERIFY_MAX_TOKENS,
    });
    semantic = { conflicts: parseConflicts(result.content) };
  } catch (cause) {
    failRun(db, bookId, idx, run.attempts + 1, 'verify', cause);
  }
  // 8 维确定性检测：纯函数，与语义核查并行出报告
  const detection = analyzeText(draft, getDetectorConfig(db));
  advanceRun(db, bookId, idx, {
    stage: 'fix',
    status: 'running',
    attempts: run.attempts + 1,
    error: null,
    detectionReport: detection,
    semanticReport: semantic,
  });
  // 指标按章落库（跨章趋势数据源）；每轮复检后覆盖为最新
  upsertChapterMetrics(db, bookId, idx, {
    aiScore: detection.aiScore,
    confidence: detection.confidence,
    adjustedScore: detection.adjustedScore,
    wordCount: detection.wordCount,
    metrics: detection.metrics,
  });
}

/** 解析语义核查响应：容忍代码围栏与前后杂讯；非法条目逐条丢弃，整体不可解析视为失败 */
export function parseConflicts(content: string): SemanticConflict[] {
  const parsed = parseLooseJson(content);
  const rawConflicts = parsed && Array.isArray(parsed.conflicts) ? (parsed.conflicts as unknown[]) : null;
  if (!rawConflicts) throw new SemanticParseError(`LLM 语义核查响应不是合法的 JSON：${content.slice(0, 80)}`);

  const conflicts: SemanticConflict[] = [];
  for (const raw of rawConflicts.slice(0, MAX_CONFLICTS)) {
    const conflict = sanitizeConflict(raw);
    if (conflict) conflicts.push(conflict);
  }
  return conflicts;
}

function sanitizeConflict(raw: unknown): SemanticConflict | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const quote = typeof record.quote === 'string' ? record.quote.trim() : '';
  const explanation = typeof record.explanation === 'string' ? record.explanation.trim() : '';
  const factHint = typeof record.factHint === 'string' ? record.factHint.trim() : '';
  if (quote === '' || explanation === '') return null;
  return { quote, explanation, factHint, confidence: sanitizeConfidence(record.confidence) };
}

/** confidence 解析：非法/缺省一律按 high（兼容旧响应格式与旧报告，语义上宁报不漏） */
function sanitizeConfidence(raw: unknown): SemanticConfidence {
  return raw === 'high' || raw === 'medium' || raw === 'low' ? raw : 'high';
}

/**
 * 核查上下文（#162）：正文 + 与 draft 注入同源的事实快照（facts/snapshot.ts 单一口径）。
 * 告知本章章号与「快照截至本章之前」——时序演进规则的前提是模型知道现在写到哪章、
 * 快照是什么时点。此前四表逐行注入原始历史（角色状态切片口径还恰好取到最旧行），
 * 是「旧真话撞新剧情」假阳性的直接来源。
 */
export function buildSemanticMessages(db: DB, bookId: number, idx: number, draft: string): ChatMessage[] {
  const snapshot = buildFactSnapshot(db, bookId, idx);
  const sections: string[] = [
    `本章是第 ${idx} 章；以下事实快照来自事实库当前内容（本章的新增事实要等本章落稿后才自动回灌，库中若有本章预登记事实亦以库内为准）。`,
    `【正文（第 ${idx} 章）】\n${draft}`,
  ];
  if (snapshot.states.length > 0) {
    sections.push(`【角色运行时】\n${snapshot.states.map(renderStateLine).join('\n')}`);
  }
  if (snapshot.relations.length > 0) {
    sections.push(`【人物关系】\n${snapshot.relations.map(renderRelationLine).join('\n')}`);
  }
  if (snapshot.events.length > 0) {
    sections.push(`【时间轴】\n${snapshot.events.map(renderEventLine).join('\n')}`);
  }
  if (snapshot.foreshadows.length > 0) {
    sections.push(`【伏笔账本】\n${snapshot.foreshadows.map(renderForeshadowLine).join('\n')}`);
  }
  return [
    { role: 'system', content: SEMANTIC_SYSTEM_PROMPT },
    { role: 'user', content: sections.join('\n\n') },
  ];
}

// ---------- fix：定向重写 ----------

/** fix system prompt：只重写问题段落，保留前后文风格 */
const FIX_SYSTEM_PROMPT = `你是网文修订者。只重写给定的【待重写段落】，修复【需修复的问题】中指出的统计缺陷。
保持前后文的语气、人称与情节连续；不要新增解释、前后缀或任何多余文字；直接输出重写后的段落文本本身，不要输出任何思考过程。`;

async function executeFixRound(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  run: PipelineRunRecord,
  failing: MetricResult[]
): Promise<void> {
  const draft = run.draftContent;
  const detection = run.detectionReport;
  if (draft === null || detection === null) throw new Error('verify 产物缺失（断点状态不一致）');
  if (detection.sentences.length === 0) throw new Error('正文为空，无法定位待重写段落');
  if (!resolveRoute(db, 'draft')) throw new RouteNotConfiguredError('draft');

  const sentences = detection.sentences;
  const spans = locateSentenceSpans(draft, sentences);
  // 句级证据并集按连续索引合并为段；仅全文级维度失败时整体重写（无法定位段落）
  const hits = [...new Set(failing.filter((metric) => metric.hits.length > 0).flatMap((metric) => metric.hits))].sort(
    (a, b) => a - b
  );
  const segments = hits.length > 0 ? groupContiguous(hits) : [{ first: 0, last: sentences.length - 1 }];
  const problemText = failing
    .map((metric) => `${METRIC_LABELS[metric.key]}（当前 ${formatValue(metric.value)}，阈值 ${formatThreshold(metric.threshold)}）`)
    .join('；');

  // 从后往前替换：段 span 基于当前内容定位，前面的段不受影响
  let content = draft;
  for (const segment of [...segments].reverse()) {
    const first = spans[segment.first]!;
    const last = spans[segment.last]!;
    const segmentText = content.slice(first.start, last.end);
    const before = sentences.slice(Math.max(0, segment.first - 2), segment.first).join('');
    const after = sentences.slice(segment.last + 1, segment.last + 3).join('');
    const rewritten = await rewriteSegment(llm, { segmentText, before, after, problemText });
    content = content.slice(0, first.start) + rewritten + content.slice(last.end);
  }

  advanceRun(db, bookId, idx, {
    stage: 'verify',
    status: 'running',
    attempts: run.attempts + 1,
    error: null,
    draftContent: content,
    fixRounds: run.fixRounds + 1,
    detectionReport: null,
    semanticReport: null,
  });
}

async function rewriteSegment(
  llm: LLMProvider,
  input: { segmentText: string; before: string; after: string; problemText: string }
): Promise<string> {
  const lines: string[] = [];
  if (input.before !== '') lines.push(`【上下文前文】${input.before}`);
  if (input.after !== '') lines.push(`【上下文后文】${input.after}`);
  lines.push(`【待重写段落】${input.segmentText}`);
  lines.push(`【需修复的问题】${input.problemText}`);
  const call = () =>
    llm.complete('draft', {
      messages: [
        { role: 'system', content: FIX_SYSTEM_PROMPT },
        { role: 'user', content: lines.join('\n') },
      ],
      temperature: 0.8,
      maxTokens: STRUCTURED_MAX_TOKENS,
    });
  // 空响应重试一次：思考型模型可能把预算耗在思考段（本地验收实测），瞬时失败不应直接判死管线
  let rewritten = (await call()).content.trim();
  if (rewritten === '') rewritten = (await call()).content.trim();
  if (rewritten === '') throw new Error('LLM 返回的重写段落为空（含一次重试）');
  return rewritten;
}

/** 句子在正文中的精确 span（切句保留标点、按序出现，顺序扫描即可对齐） */
function locateSentenceSpans(content: string, sentences: string[]): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let pointer = 0;
  for (const sentence of sentences) {
    const start = content.indexOf(sentence, pointer);
    if (start === -1) throw new Error('正文与检测报告切句失同步（断点状态不一致）');
    spans.push({ start, end: start + sentence.length });
    pointer = start + sentence.length;
  }
  return spans;
}

/** 连续句索引合并为段（段内连续重写一次完成，段间独立） */
function groupContiguous(indices: number[]): { first: number; last: number }[] {
  const groups: { first: number; last: number }[] = [];
  let first = indices[0]!;
  let last = indices[0]!;
  for (const index of indices.slice(1)) {
    if (index === last + 1) {
      last = index;
    } else {
      groups.push({ first, last });
      first = index;
      last = index;
    }
  }
  groups.push({ first, last });
  return groups;
}

function formatValue(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function formatThreshold(threshold: MetricThreshold): string {
  return typeof threshold === 'number' ? formatValue(threshold) : `${formatValue(threshold.min)}~${formatValue(threshold.max)}`;
}

// ---------- 闸门 ----------

async function runGate(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  run: PipelineRunRecord
): Promise<'commit' | 'suspended' | 'loop'> {
  const detection = run.detectionReport;
  if (detection === null) throw new Error('verify 报告缺失（断点状态不一致）');
  const failing = detection.metrics.filter((metric) => !metric.pass && !metric.skipped);

  // 检测闸门：不达标先走 fix 轮；轮次用尽看当前轮挂起项（人工裁决）。
  // 语义闸门在其后串行执行是有意的：fix 每轮都会改写正文并复检，先对账语义项会为
  // 即将被重写的正文建队列传票；检测放行（或被人工放行）后的正文才进入最终语义裁决。
  if (failing.length > 0) {
    if (run.fixRounds < MAX_FIX_ROUNDS) {
      await executeFixRound(db, llm, bookId, idx, run, failing);
      return 'loop';
    }
    const currentRound = listSuspensions(db, bookId, { idx }).filter(
      (item) => item.source === 'detection' && item.detail.lengthCheck !== true && item.round === run.fixRounds
    );
    if (currentRound.some((item) => item.status === 'pending')) return 'suspended';
    if (currentRound.length === 0) {
      createDetectionItems(db, bookId, idx, detection, run.fixRounds);
      // #70 D4：auto 预设（挂机连跑）按 V4 裁决分类学自动放行检测类——统计特征误报为主，
      // 每次都打断作者反而训练「无脑点忽略」；闸门内直接消化不留队，语义闸门照常。
      // 协作预设（作者在场）维持挂起人工裁决；裁决留痕沿 batch-verdicts JSON。
      if (getPipelineConfig(db).mode === 'auto') {
        const created = listSuspensions(db, bookId, { idx }).filter(
          (item) => item.source === 'detection' && item.round === run.fixRounds && item.status === 'pending'
        );
        // 篇幅挂起（#169）不进自动放行名单：超长是剧情量问题而非统计误报，auto 挂机也停人
        const autoIgnorable = created.filter((item) => item.detail.lengthCheck !== true);
        const lengthPending = created.filter((item) => item.detail.lengthCheck === true);
        for (const item of autoIgnorable) {
          resolveSuspension(db, bookId, idx, item.id, 'ignore');
          appendVerdictLog(bookId, {
            idx,
            suspensionId: item.id,
            rule: 'detection-auto-ignore',
            reason: item.reason,
            at: new Date().toISOString(),
          });
        }
        if (lengthPending.length > 0) {
          advanceRun(db, bookId, idx, { stage: 'fix', status: 'suspended', attempts: run.attempts, error: null });
          return 'suspended';
        }
      } else {
        advanceRun(db, bookId, idx, { stage: 'fix', status: 'suspended', attempts: run.attempts, error: null });
        return 'suspended';
      }
    }
    // 当前轮全部裁决（ignore/fact）→ 人工放行（auto 模式：刚被自动放行，同样走此处落空）
  }

  // 语义闸门：冲突项按 quote 对账，有 pending 即挂起。
  // 首次冲突先自动定向重写一轮（#165）：修好则复检通过直接 commit，不进队列；
  // 仍冲突（或 quote 定位失败）才建项挂起等人工。low confidence 冲突不参与。
  // 该章存在过语义项（pending 或已裁决）即跳过自动轮：自动轮机会已用掉，或作者
  // 已在裁决环中——「忽略放行」等人工结论后不得再被动改写正文（含迁移时点的旧挂起）。
  const conflicts = run.semanticReport?.conflicts ?? [];
  const actionable = conflicts.filter((conflict) => conflict.confidence !== 'low');
  const hasSemanticHistory = listSuspensions(db, bookId, { idx }).some((item) => item.source === 'semantic');
  if (actionable.length > 0 && !hasSemanticHistory && run.semanticFixRounds < MAX_SEMANTIC_FIX_ROUNDS) {
    await executeSemanticFixRound(db, llm, bookId, idx, run, actionable);
    return 'loop';
  }
  reconcileSemanticItems(db, bookId, idx, conflicts, run.fixRounds);
  if (countPendingSuspensions(db, bookId, idx, 'semantic') > 0) {
    advanceRun(db, bookId, idx, { stage: 'fix', status: 'suspended', attempts: run.attempts, error: null });
    return 'suspended';
  }

  // 字数轮（#169）：检测+语义过闸后正文已稳定，才做篇幅约定检查——压缩重写会整体改文，
  // 先于检测/语义跑会浪费它们的轮次。超限先自动压缩一轮，仍超限建篇幅挂起（auto 不放行）。
  const draft = run.draftContent ?? '';
  const target = getBook(db, bookId)?.targetChapterLength ?? DEFAULT_TARGET_CHAPTER_LENGTH;
  const min = Math.round(target * LENGTH_BAND_MIN);
  const max = Math.round(target * LENGTH_BAND_MAX);
  if (draft.length < min || draft.length > max) {
    const overlong = draft.length > max;
    // 自动压缩轮只对超上侧触发（#169 review P2-3）：过短章的修复方向是扩写而非压缩，
    // 自动轮帮不上忙，直接建项交人工
    if (overlong && run.lengthFixRounds < MAX_LENGTH_FIX_ROUNDS) {
      try {
        await executeLengthFixRound(db, llm, bookId, idx, run, { target, min, max });
      } catch (cause) {
        // 压缩失败落盘 failed（与 executeVerify 同口径），不留 running 断点
        failRun(db, bookId, idx, run.attempts + 1, 'fix', cause);
      }
      return 'loop';
    }
    const fingerprint = textFingerprint(draft);
    const lengthItems = listSuspensions(db, bookId, { idx }).filter((item) => item.detail.lengthCheck === true);
    // 按内容指纹限定作用域：同一文本的 pending 才算「正在等待裁决」；换章纲重写后
    // 正文变了，旧裁决/旧挂起不再约束新文（review P0-1 连带设计点——跨 run 永久抑制
    // 会让一次 ignore 把该章此后所有 run 的超限都静默放行）
    const sameText = (item: SuspensionRecord) => item.detail.fingerprint === fingerprint;
    for (const item of lengthItems) {
      if (item.status === 'pending' && !sameText(item)) resolveSuspension(db, bookId, idx, item.id, 'auto');
    }
    const currentItems = lengthItems.filter(sameText);
    const pendingLength = currentItems.some((item) => item.status === 'pending');
    // 作者人工接受（ignore/fact）当前文本的篇幅 → 放行 commit（与检测闸门「全部裁决→放行」
    // 同语义）；rewrite 是「尝试修复」而非接受——产物仍超带时必须重建挂起（否则挂死且队列空）
    const acceptedLength = currentItems.some(
      (item) => item.status === 'resolved' && (item.resolution === 'ignore' || item.resolution === 'fact')
    );
    if (pendingLength) {
      advanceRun(db, bookId, idx, { stage: 'fix', status: 'suspended', attempts: run.attempts, error: null });
      return 'suspended';
    }
    if (acceptedLength) {
      return 'commit';
    }
    createSuspension(db, bookId, idx, {
      source: 'detection',
      title: '篇幅超出目标区间',
      reason: overlong
        ? `当前 ${draft.length} 字，超出目标约 ${target} 字的容忍上限 ${max} 字；本章剧情量可能超出单章容量，建议考虑调整章纲颗粒度`
        : `当前 ${draft.length} 字，低于目标约 ${target} 字的容忍下限 ${min} 字；剧情量不足或收束过早，建议扩充或合并章纲`,
      detail: { lengthCheck: true, fullText: true, current: draft.length, target, min, max, fingerprint },
      round: run.fixRounds,
    });
    advanceRun(db, bookId, idx, { stage: 'fix', status: 'suspended', attempts: run.attempts, error: null });
    return 'suspended';
  }
  return 'commit';
}

/** 压缩重写 system prompt（#169）：整章压缩到目标字数，保关键剧情、不新增情节、不违背事实 */
const COMPRESSION_SYSTEM_PROMPT = `你是网文修订者。把给定的整章正文压缩到目标字数：
- 保持本章大纲的关键剧情节点、因果链与章末钩子完整；砍冗余铺陈、合并重复场景、删可有可无的过渡。
- 不得新增情节，不得违背【事实快照】中的既定事实，保持人物言行的语气与人称连续。
- 直接输出压缩后的完整正文，不要输出章节标题、序号、说明或任何额外文字。`;

/** 压缩输出预算：整章级产物，与 draft 同规格（STRUCTURED 可被 env 压低，截断产物会偏短失真） */
const LENGTH_COMPRESS_MAX_TOKENS = Number(process.env.DRAFT_MAX_TOKENS) || 32768;

/** 整章压缩内核：字数轮与篇幅项一键重写共用同一 prompt/事实快照/预算（#169 review P1-3） */
async function compressWholeChapter(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  run: PipelineRunRecord,
  draft: string,
  band: { target: number; min: number; max: number }
): Promise<string> {
  const outline = run.preparedView?.layers.find((layer) => layer.key === 'outline');
  const chapterOutlineText = outline?.items.map((item) => item.text).join('；') ?? '';
  const snapshot = buildFactSnapshot(db, bookId, idx);
  const factLines: string[] = [];
  if (snapshot.states.length > 0) factLines.push(`角色运行时：${snapshot.states.map(renderStateLine).join('；')}`);
  if (snapshot.relations.length > 0) factLines.push(`人物关系：${snapshot.relations.map(renderRelationLine).join('；')}`);
  if (snapshot.events.length > 0) factLines.push(`时间轴：${snapshot.events.map(renderEventLine).join('；')}`);
  if (snapshot.foreshadows.length > 0) factLines.push(`伏笔账本：${snapshot.foreshadows.map(renderForeshadowLine).join('；')}`);

  const lines: string[] = [];
  if (chapterOutlineText !== '') lines.push(`【本章大纲】${chapterOutlineText}`);
  lines.push(`【目标字数】约 ${band.target} 字（容忍 ${band.min}~${band.max} 字），当前 ${draft.length} 字`);
  if (factLines.length > 0) lines.push(`【事实快照（不得违背）】\n${factLines.join('\n')}`);
  lines.push(`【待压缩正文】\n${draft}`);

  const call = () =>
    llm.complete('draft', {
      messages: [
        { role: 'system', content: COMPRESSION_SYSTEM_PROMPT },
        { role: 'user', content: lines.join('\n\n') },
      ],
      temperature: 0.3,
      maxTokens: LENGTH_COMPRESS_MAX_TOKENS,
    });
  // 空响应重试一次：思考型模型可能把预算耗在思考段（与统计修复轮同口径）
  let compressed = (await call()).content.trim();
  if (compressed === '') compressed = (await call()).content.trim();
  if (compressed === '') throw new Error('LLM 返回的压缩正文为空（含一次重试）');
  return compressed;
}

/** 字数压缩轮（#169）：整章压缩到目标章长（区别于统计缺陷修复的「重写」语义——这里是「压缩」）。
 *  prompt 携带本章章纲、目标字数与事实快照：压缩是保剧情裁字数，模型需要知道哪些是关键节点。
 *  完成后清双报告退回 verify 复检，lengthFixRounds+1。 */
async function executeLengthFixRound(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  run: PipelineRunRecord,
  band: { target: number; min: number; max: number }
): Promise<void> {
  const draft = run.draftContent;
  if (draft === null) throw new Error('draft 产物缺失（断点状态不一致）');
  if (!resolveRoute(db, 'draft')) throw new RouteNotConfiguredError('draft');

  const compressed = await compressWholeChapter(db, llm, bookId, idx, run, draft, band);

  advanceRun(db, bookId, idx, {
    stage: 'verify',
    status: 'running',
    attempts: run.attempts + 1,
    error: null,
    draftContent: compressed,
    lengthFixRounds: run.lengthFixRounds + 1,
    detectionReport: null,
    semanticReport: null,
  });
}

/**
 * 语义自动修复轮（#165）：按冲突 quote 逐条定位并定向重写（带矛盾说明与 factHint，
 * 模型知道该向事实看齐），从后往前替换防 span 漂移；quote 定位失败的冲突跳过
 * （下一轮进挂起队列由人工处理）。完成后清双报告退回 verify 复检，semanticFixRounds+1。
 */
async function executeSemanticFixRound(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  run: PipelineRunRecord,
  conflicts: SemanticConflict[]
): Promise<void> {
  const draft = run.draftContent;
  if (draft === null) throw new Error('draft 产物缺失（断点状态不一致）');
  if (!resolveRoute(db, 'draft')) throw new RouteNotConfiguredError('draft');

  let content = draft;
  // 逐条重写：每轮对当前内容重新 indexOf 定位（前一条替换改变长度，顺序无关紧要）
  for (const conflict of [...conflicts].reverse()) {
    const start = content.indexOf(conflict.quote);
    if (conflict.quote === '' || start === -1) continue; // 定位失败跳过，下轮进挂起
    const end = start + conflict.quote.length;
    // 前后各取 2 句上下文：与检测修复轮的重写路径同口径（人工语义项重写因 quote 即段落，无前后文）
    const before = contextBefore(content, start);
    const after = contextAfter(content, end);
    const problemText = conflict.factHint
      ? `${conflict.explanation}；相关事实：${conflict.factHint}`
      : conflict.explanation;
    const rewritten = await rewriteSegment(llm, { segmentText: content.slice(start, end), before, after, problemText });
    content = content.slice(0, start) + rewritten + content.slice(end);
  }

  advanceRun(db, bookId, idx, {
    stage: 'verify',
    status: 'running',
    attempts: run.attempts + 1,
    error: null,
    draftContent: content,
    semanticFixRounds: run.semanticFixRounds + 1,
    detectionReport: null,
    semanticReport: null,
  });
}

/** 冲突段前文：向前取最多 2 句（按句边界截取，取不到就整段前文截断） */
function contextBefore(content: string, start: number): string {
  const before = content.slice(0, start);
  const sentences = splitSentences(before);
  return sentences.slice(-2).join('');
}

/** 冲突段后文：向后取最多 2 句 */
function contextAfter(content: string, end: number): string {
  const after = content.slice(end);
  const sentences = splitSentences(after);
  return sentences.slice(0, 2).join('');
}

/**
 * 轮次用尽时建检测挂起项：句级证据维度逐维建项（带命中句），全文级维度聚合一项。
 * 旧轮的 pending 项一律以 auto 收尾（被当前轮项取代），避免队列跨轮重复堆积。
 */
function createDetectionItems(db: DB, bookId: number, idx: number, detection: DetectionReport, round: number): void {
  for (const item of listSuspensions(db, bookId, { idx })) {
    if (item.source === 'detection' && item.status === 'pending' && item.round !== round) {
      resolveSuspension(db, bookId, idx, item.id, 'auto');
    }
  }
  const failing = detection.metrics.filter((metric) => !metric.pass && !metric.skipped);
  for (const metric of failing) {
    if (metric.hits.length === 0) continue;
    createSuspension(db, bookId, idx, {
      source: 'detection',
      title: `检测未达标：${METRIC_LABELS[metric.key]}`,
      reason: `${METRIC_LABELS[metric.key]} 当前 ${formatValue(metric.value)}，阈值 ${formatThreshold(metric.threshold)}`,
      detail: {
        metricKey: metric.key,
        hits: metric.hits,
        sentences: metric.hits.map((hit) => detection.sentences[hit] ?? ''),
      },
      round,
    });
  }
  const fullText = failing.filter((metric) => metric.hits.length === 0);
  if (fullText.length > 0) {
    createSuspension(db, bookId, idx, {
      source: 'detection',
      title: '检测未达标：全文级维度',
      reason: fullText.map((metric) => `${METRIC_LABELS[metric.key]} 当前 ${formatValue(metric.value)}`).join('；'),
      detail: { metricKeys: fullText.map((metric) => metric.key), fullText: true },
      round,
    });
  }
}

/**
 * 语义项与当前冲突集对账：pending 且冲突消失 → 自动消除；
 * 已裁决（ignore/fact）的 quote 不再重建（人工结论优先）；新冲突建项。
 * low confidence 冲突不建挂起（#162 降噪：核查器拿不准的只留报告参考，不打扰作者）。
 */
function reconcileSemanticItems(
  db: DB,
  bookId: number,
  idx: number,
  conflicts: SemanticConflict[],
  round: number
): void {
  const existing = listSuspensions(db, bookId, { idx }).filter((item) => item.source === 'semantic');
  const quotable = conflicts.filter((conflict) => conflict.confidence !== 'low');
  const quotes = new Set(quotable.map((conflict) => conflict.quote));
  for (const item of existing) {
    if (item.status === 'pending' && !quotes.has(item.detail.quote ?? '')) {
      resolveSuspension(db, bookId, idx, item.id, 'auto');
    }
  }
  const keptPending = new Set(
    existing.filter((item) => item.status === 'pending' && quotes.has(item.detail.quote ?? '')).map((item) => item.detail.quote ?? '')
  );
  // 人工结论（ignore/fact/rewrite）才永久抑制重建；auto 消除不是裁决——同一矛盾若
  // 复检时回升置信度，必须给作者再次裁决的机会（#163 review P1-2）
  const decidedQuotes = new Set(
    existing
      .filter((item) => item.status === 'resolved' && item.resolution !== 'auto' && quotes.has(item.detail.quote ?? ''))
      .map((item) => item.detail.quote ?? '')
  );
  for (const conflict of quotable) {
    if (keptPending.has(conflict.quote) || decidedQuotes.has(conflict.quote)) continue;
    createSuspension(db, bookId, idx, {
      source: 'semantic',
      title: '事实矛盾',
      reason: conflict.explanation,
      detail: {
        quote: conflict.quote,
        explanation: conflict.explanation,
        factHint: conflict.factHint,
        confidence: conflict.confidence ?? 'high',
      },
      round,
    });
  }
}

/**
 * commit 阶段 + 落稿回灌（T12 事实回灌 + T18 爽点雷达回灌）：单事务原子落盘后，
 * 用 extract / analyze 任务路由分别回灌四表事实与爽点标注。两条回灌互为旁路、
 * 互不阻塞（含不阻塞彼此）：失败分别落盘 runs.extract_error / runs.radar_error，
 * 可经各自的手动重灌端点恢复。generate 主流程与挂起队列的重写/裁决动作都经由这里收尾。
 */
export async function commitWithFactSync(db: DB, llm: LLMProvider, bookId: number, idx: number): Promise<CommitOutcome> {
  const outcome = commitChapterRun(db, bookId, idx);
  let factMessage: string | null = null;
  try {
    await extractFacts(db, llm, bookId, idx);
  } catch (cause) {
    factMessage = `事实回灌失败：${cause instanceof Error ? cause.message : String(cause)}`;
  }
  let radarMessage: string | null = null;
  try {
    await analyzeChapter(db, llm, bookId, idx);
  } catch (cause) {
    radarMessage = `爽点回灌失败：${cause instanceof Error ? cause.message : String(cause)}`;
  }
  // 正文块向量（T19）：第三旁路，失败静默——块缺失只影响呼应检索与查重，无错误列
  try {
    await syncChapterBlockEmbeddings(db, llm, bookId, idx);
  } catch {
    // 静默跳过（路由未配置或嵌入失败，查询侧自动缺席）
  }
  return {
    ...outcome,
    run: settleFactSync(db, bookId, idx, outcome.run.attempts, factMessage, radarMessage),
  };
}

/**
 * 回灌结果落盘（commit 之后的旁路标记，非阶段执行、不增 attempts）：
 * message 为 null 表示回灌成功；失败信息落 runs.extract_error 供写作台提示与手动重灌。
 */
export function settleFactSync(
  db: DB,
  bookId: number,
  idx: number,
  attempts: number,
  message: string | null,
  radarMessage: string | null = null
): PipelineRunRecord {
  advanceRun(db, bookId, idx, { stage: 'done', status: 'done', attempts, error: null, extractError: message, radarError: radarMessage });
  return getRun(db, bookId, idx)!;
}


// ---------- 挂起队列动作（一键重写 / 一键裁决） ----------

/**
 * 挂起项一键重写：按项定位问题段（检测句级证据 / 全文 / 语义引文），重写一轮后
 * 清报告退回 verify 复检，经同一闸门决定 commit 或再次挂起。
 */
export async function rewriteFromSuspension(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  item: SuspensionRecord
): Promise<void> {
  const run = requireRun(db, bookId, idx);
  const draft = run.draftContent;
  if (draft === null) throw new Error('draft 产物缺失（断点状态不一致）');

  // 定位重写 span（挂起期间正文被编辑守卫冻结，与生成挂起项时的内容一致）
  let start: number;
  let end: number;
  let before = '';
  let after = '';
  if (item.source === 'semantic') {
    const quote = item.detail.quote ?? '';
    start = draft.indexOf(quote);
    if (quote === '' || start === -1) throw new QuoteStaleError('引文已不在当前正文中：正文在挂起后被修改过，请改用「忽略」放行（闸门会用当前正文重新评估），或手工编辑正文后重试');
    end = start + quote.length;
  } else {
    const sentences = splitSentences(draft);
    const spans = locateSentenceSpans(draft, sentences);
    if (item.detail.fullText) {
      start = 0;
      end = draft.length;
    } else {
      const hits = item.detail.hits ?? [];
      if (hits.length === 0) throw new Error('挂起项缺少句级证据，无法定向重写');
      const first = spans[hits[0]!]!;
      const last = spans[hits[hits.length - 1]!]!;
      start = first.start;
      end = last.end;
      before = sentences.slice(Math.max(0, hits[0]! - 2), hits[0]!).join('');
      after = sentences.slice(hits[hits.length - 1]! + 1, hits[hits.length - 1]! + 3).join('');
    }
  }

  if (!resolveRoute(db, 'draft')) throw new RouteNotConfiguredError('draft');
  // 篇幅项（#169 review P1-3）：整章压缩语义（与字数轮同一内核），不走统计缺陷修复的
  // 重写 prompt；计数走 lengthFixRounds（检测轮次不受人工压缩尝试挤占）
  if (item.detail.lengthCheck === true) {
    const target = item.detail.target ?? getBook(db, bookId)?.targetChapterLength ?? DEFAULT_TARGET_CHAPTER_LENGTH;
    const band = { target, min: item.detail.min ?? Math.round(target * LENGTH_BAND_MIN), max: item.detail.max ?? Math.round(target * LENGTH_BAND_MAX) };
    const compressed = await compressWholeChapter(db, llm, bookId, idx, run, draft, band);
    advanceRun(db, bookId, idx, {
      stage: 'verify',
      status: 'running',
      attempts: run.attempts + 1,
      error: null,
      draftContent: compressed,
      lengthFixRounds: run.lengthFixRounds + 1,
      detectionReport: null,
      semanticReport: null,
    });
    resolveSuspension(db, bookId, idx, item.id, 'rewrite');
    if (await driveVerification(db, llm, bookId, idx) === 'commit') {
      await commitWithFactSync(db, llm, bookId, idx);
    }
    return;
  }
  // 矛盾定位重写（T12）：语义项的重写指令带矛盾说明与事实线索，模型知道该向事实看齐
  const problemText =
    item.source === 'semantic' && item.detail.factHint
      ? `${item.reason}；相关事实：${item.detail.factHint}`
      : item.reason;
  const rewritten = await rewriteSegment(llm, {
    segmentText: draft.slice(start, end),
    before,
    after,
    problemText,
  });
  const content = draft.slice(0, start) + rewritten + draft.slice(end);

  advanceRun(db, bookId, idx, {
    stage: 'verify',
    status: 'running',
    attempts: run.attempts + 1,
    error: null,
    draftContent: content,
    fixRounds: run.fixRounds + 1,
    detectionReport: null,
    semanticReport: null,
  });
  resolveSuspension(db, bookId, idx, item.id, 'rewrite');
  if (await driveVerification(db, llm, bookId, idx) === 'commit') {
    await commitWithFactSync(db, llm, bookId, idx);
  }
}

/** 挂起项裁决：落决议；该章 pending 清零且挂起中 → 续跑闸门（可能直接 commit） */
export async function resolveFromSuspension(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number,
  item: SuspensionRecord,
  resolution: 'ignore' | 'fact'
): Promise<void> {
  resolveSuspension(db, bookId, idx, item.id, resolution);
  await continueFromSuspensions(db, llm, bookId, idx);
}

/** 续跑原语（D4 批量裁决共用）：决议已全部落库后按章调用一次——挂起中且 pending=0
 *  则推回闸门（fix/verify/可能多轮）直至 commit 或再挂起。批量场景先逐条 resolveSuspension
 *  再按章调用本函数，避免首条裁决触发续跑导致同章后续条目 409。 */
export async function continueFromSuspensions(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  idx: number
): Promise<void> {
  const run = requireRun(db, bookId, idx);
  if (run.status === 'suspended' && countPendingSuspensions(db, bookId, idx) === 0) {
    advanceRun(db, bookId, idx, { stage: 'fix', status: 'running', attempts: run.attempts, error: null });
    if (await driveVerification(db, llm, bookId, idx) === 'commit') {
      await commitWithFactSync(db, llm, bookId, idx);
    }
  }
}

// ---------- 内部 ----------

function requireRun(db: DB, bookId: number, idx: number): PipelineRunRecord {
  const run = getRun(db, bookId, idx);
  if (!run) throw new Error(`管线状态缺失：book ${bookId} 第 ${idx} 章`);
  return run;
}

/** 阶段失败统一落盘后抛出：路由未配置原样上抛（API 层 409），其余包装为阶段错误（502）。
 *  run.ts（prepare/draft 阶段）与本文件（verify/fix 阶段）共用，PackingRangeError 仅 prepare 可能抛出。 */
export function failRun(db: DB, bookId: number, idx: number, attempts: number, stage: PipelineStage, cause: unknown): never {
  const message = cause instanceof Error ? cause.message : String(cause);
  advanceRun(db, bookId, idx, { stage, status: 'failed', attempts, error: message });
  if (cause instanceof RouteNotConfiguredError) throw cause;
  if (cause instanceof PackingRangeError) throw cause;
  throw new PipelineStageError(stage, `${stage} 阶段失败：${message}`);
}

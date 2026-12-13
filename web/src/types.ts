// 任务类型：与 server/src/llm/types.ts 为镜像副本（前端无构建期共享包），增删任务须两处同步
export const TASK_TYPES = ['outline', 'draft', 'extract', 'verify', 'embed', 'analyze'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_LABELS: Record<TaskType, string> = {
  outline: '大纲',
  draft: '正文',
  extract: '抽取',
  verify: '核查',
  embed: '向量化',
  analyze: '爽点评测',
};

/** 思考力度（OpenAI reasoning_effort 风格）：与 server/src/llm/types.ts 镜像；
 * null=未配置，服务端回退环境变量任务默认（结构化 low、创意任务网关默认） */
export const EFFORT_OPTIONS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof EFFORT_OPTIONS)[number];

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

/** 供应商模型类型（#76）：chat 任务只能指 chat 供应商，embed 任务只能指 embedding 供应商 */
export const PROVIDER_KINDS = ['chat', 'embedding'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  chat: '对话（chat）',
  embedding: '向量化（embedding）',
};

/** 与 server/src/api/settings.ts 的 ProviderRow/toProviderJson 为镜像副本（供应商形状不走 store.ts），增删字段须两处同步 */
export interface Provider {
  id: number;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  kind: ProviderKind;
  /** 持久化模型列表（#99）：最近一次成功拉取并保存的结果，任务路由覆写模型下拉复用 */
  models: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRoute {
  task: TaskType;
  providerId: number | null;
  providerName: string | null;
  model: string;
  effort: ReasoningEffort | null;
  enabled: boolean;
  effectiveModel: string | null;
  updatedAt: string;
}

export interface RouteTestResult {
  ok: boolean;
  latencyMs: number;
  provider: { id: number; name: string } | null;
  model: string | null;
  baseUrl: string | null;
  error?: string;
}

/** 供应商级连通检测结果（#98）：provider 恒为 null（探测的是表单值而非已保存的供应商），其余同 RouteTestResult 语义 */
export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  provider: null;
  model: string | null;
  baseUrl: string | null;
  error?: string;
}

// 素材四类：与 server/src/materials/store.ts 为镜像副本，增删类型须两处同步
export type MaterialType = 'setting' | 'trope' | 'style' | 'skeleton';

export const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  setting: '设定卡',
  trope: '桥段',
  style: '文风样本',
  skeleton: '书骨骼',
};

export interface MaterialSource {
  kind: 'manual' | 'reference';
  book: string;
  chapter: string;
}

export interface Material {
  id: number;
  type: MaterialType;
  title: string;
  content: string;
  payload: Record<string, string>;
  tags: string[];
  source: MaterialSource;
  createdAt: string;
  updatedAt: string;
}

export interface MaterialListResponse {
  items: Material[];
  total: number;
}

export interface TagCount {
  name: string;
  count: number;
}

// ---- 书架（与 server/src/books/store.ts 为镜像副本，增删字段须两处同步） ----

/** 契约 AI 起草响应（issue #135）——与 server/src/books/contract-draft.ts ContractDraftResult 为镜像副本，增删字段须两处同步 */
export interface ContractDraftResponse {
  genre: string;
  tone: string;
  promise: string;
  /** 目标章长（#169）；null = 未生成，落库回退默认 3000 */
  targetChapterLength: number | null;
  /** 产出草案的生效模型 */
  model: string;
}

/** 素材推荐条目（issue #137）——与 server/src/books/material-recommend.ts MaterialRecommendation 为镜像副本，增删字段须两处同步 */
export interface MaterialRecommendation {
  materialId: number;
  type: MaterialType;
  typeLabel: string;
  title: string;
  content: string;
  source: { book: string; chapter: string };
  rank: number;
}

/** 素材推荐响应（#137）——与 server/src/books/material-recommend.ts MaterialRecommendResult 为镜像副本 */
export interface MaterialRecommendResponse {
  recommendations: MaterialRecommendation[];
  /** false = embed 未配置/失败，降级纯 BM25 */
  vectorPathUsed: boolean;
}

/** 批量采纳书级素材引用响应（#137）——与 server/src/api/books.ts 批量路由响应为镜像副本 */
export interface BatchReferenceResponse {
  added: number[];
  skippedExisting: number[];
  missing: number[];
}

export interface Book {
  id: number;
  title: string;
  /** 书契约元数据：题材/基调/承诺 */
  genre: string;
  tone: string;
  promise: string;
  /** 全书卷规划（#153）：规划总卷数；null = 未规划 */
  plannedVolumes: number | null;
  /** 主线弧文本 */
  arcPlan: string;
  /** 目标章长（#169）：单章正文篇幅约定（字）；null = 用默认 3000 */
  targetChapterLength: number | null;
  materialCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BookListResponse {
  items: Book[];
  total: number;
}

/** 书内素材条目：全局素材实时引用 + 覆写补丁合并出的生效视图 */
export interface BookMaterialItem {
  materialId: number;
  addedAt: string;
  updatedAt: string;
  material: Material;
  effective: { title: string; content: string; payload: Record<string, string> };
  /** 被覆写的字段点路径（已排序），如 ['content', 'payload.category'] */
  overriddenFields: string[];
}

export interface BookMaterialListResponse {
  items: BookMaterialItem[];
  total: number;
}

// ---- 两级大纲（与 server/src/outlines/store.ts 为镜像副本，增删字段须两处同步） ----

// 章纲状态机：草稿→已批准→锁定；锁定后仅可显式解锁回「已批准」
export type OutlineStatus = 'draft' | 'approved' | 'locked';

export const OUTLINE_STATUS_LABELS: Record<OutlineStatus, string> = {
  draft: '草稿',
  approved: '已批准',
  locked: '锁定',
};

export interface Volume {
  id: number;
  bookId: number;
  title: string;
  /** 卷纲内容：本卷叙事弧线概述 */
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterOutline {
  id: number;
  volumeId: number;
  title: string;
  /** 章纲内容：本章剧情展开概要 */
  summary: string;
  status: OutlineStatus;
  createdAt: string;
  updatedAt: string;
}

export interface OutlineTree {
  volumes: (Volume & { chapters: ChapterOutline[] })[];
}

/** AI 展开方案：作者选定其中一个后写入章纲（index 从 1 起） */
export interface ExpansionOption {
  index: number;
  title: string;
  summary: string;
}

export interface ExpansionResult {
  options: ExpansionOption[];
  model: string;
}

/** 卷方案（issue #139）——与 server/src/outlines/expand.ts VolumeProposal 为镜像副本，增删字段须两处同步 */
export interface VolumeProposal {
  index: number;
  title: string;
  summary: string;
  /** 建议章数，仅展示（采纳时不落库，volumes 无此列） */
  chapterCount: number;
}

/** 卷方案生成响应（#139）——与 server/src/outlines/expand.ts VolumeProposalResult 为镜像副本 */
export interface VolumeProposalResult {
  options: VolumeProposal[];
  model: string;
}

// ---- 事实四表（与 server/src/facts/store.ts 为镜像副本，增删字段须两处同步） ----

export type CharacterStateCategory = 'injury' | 'secret' | 'possession' | 'realm' | 'other';

export const CHARACTER_STATE_CATEGORY_LABELS: Record<CharacterStateCategory, string> = {
  injury: '伤势',
  secret: '秘密',
  possession: '持有物',
  realm: '境界',
  other: '其他',
};

// 事实来源：落稿回灌（auto）或人工维护（manual）
export type FactOrigin = 'auto' | 'manual';

/** 角色运行时：人物在某章的动态状态，带来源章与原文证据 */
export interface CharacterState {
  id: number;
  bookId: number;
  name: string;
  chapter: number;
  category: CharacterStateCategory;
  content: string;
  evidence: string;
  origin: FactOrigin;
  createdAt: string;
  updatedAt: string;
}

/** 人物关系：有向边 from → to */
export interface CharacterRelation {
  id: number;
  bookId: number;
  fromName: string;
  toName: string;
  relation: string;
  chapter: number;
  evidence: string;
  origin: FactOrigin;
  createdAt: string;
  updatedAt: string;
}

export interface TimelineEvent {
  id: number;
  bookId: number;
  chapter: number;
  title: string;
  content: string;
  evidence: string;
  origin: FactOrigin;
  createdAt: string;
  updatedAt: string;
}

export type ForeshadowStatus = 'planted' | 'progressing' | 'resolved' | 'abandoned';

export const FORESHADOW_STATUS_LABELS: Record<ForeshadowStatus, string> = {
  planted: '已埋设',
  progressing: '推进中',
  resolved: '已回收',
  abandoned: '已放弃',
};

export interface Foreshadow {
  id: number;
  bookId: number;
  title: string;
  content: string;
  status: ForeshadowStatus;
  /** 埋设章 */
  plantedChapter: number;
  /** 目标章：当前章超过此章仍未回收即预警 */
  targetChapter: number;
  evidence: string;
  origin: FactOrigin;
  createdAt: string;
  updatedAt: string;
}

/** 伏笔视图 = 账本记录 + 预警标志 */
export interface ForeshadowView extends Foreshadow {
  overdue: boolean;
}

export interface FactListResponse<T> {
  items: T[];
  total: number;
}

// ---- 拆书提取（与 server/src/references/store.ts 为镜像副本，增删字段须两处同步） ----

export type ReferenceFormat = 'txt' | 'epub';

export interface ReferenceChapter {
  id: number;
  idx: number;
  title: string;
  content: string;
  charCount: number;
  extractStatus: 'pending' | 'done';
}

export interface ReferenceBook {
  id: number;
  title: string;
  format: ReferenceFormat;
  chapterCount: number;
  extractedCount: number;
  pendingItemCount: number;
  /** 有 extract 请求正在处理（服务端内存态，重启即清）。与 server toReferenceRecord 同构，改形状须两侧同步 */
  extracting: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReferenceDetail extends ReferenceBook {
  chapters: ReferenceChapter[];
}

/** 拆书任务汇总。与 server ExtractTaskSummary 同构（镜像副本，改形状须两侧同步） */
export interface ExtractTaskSummary {
  processedChapters: number;
  failedChapters: { chapterId: number; chapterTitle: string; error: string }[];
  stoppedReason: 'completed' | 'failed' | 'stopped';
  errorMessage: string | null;
  elapsedMs: number;
}

export interface ExtractRunResponse {
  run: {
    id: number;
    status: 'running' | 'stopping' | 'done' | 'interrupted';
    stopMessage: string | null;
    summary: ExtractTaskSummary | null;
    createdAt: string;
    finishedAt: string | null;
  } | null;
}

export interface ReferenceListResponse {
  items: ReferenceBook[];
  total: number;
}

/** 分章预览（#116）：mode=whole 表示无标记命中、整本将归入「全文」。与 server preview 响应同构（镜像副本，改形状须两侧同步） */
export interface SplitPreviewChapter {
  title: string;
  chars: number;
  preview: string;
}

export interface SplitPreviewResponse {
  mode: 'pattern' | 'whole';
  chapterCount: number;
  totalChars: number;
  truncated: boolean;
  chapters: SplitPreviewChapter[];
}

export interface ExtractionConflict {
  materialId: number;
  title: string;
}

export interface ExtractionItem {
  id: number;
  referenceId: number;
  /** 所属章节；null 表示全书级条目（全书骨骼提取 / 骨骼仿写产出），chapterTitle 为「全书」 */
  chapterId: number | null;
  chapterTitle: string;
  /** 仿写条目的源书骨骼素材 */
  sourceSkeleton: { materialId: number; title: string } | null;
  type: MaterialType;
  title: string;
  content: string;
  payload: Record<string, string>;
  status: 'pending' | 'accepted' | 'rejected';
  resolution: 'new' | 'merge' | 'skip' | null;
  materialId: number | null;
  conflict: ExtractionConflict | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExtractionListResponse {
  items: ExtractionItem[];
  total: number;
}

/** 批量确认入库响应（issue #128）——与 server/src/api/references.ts BulkAcceptResponse 为镜像副本，增删字段须两处同步 */
export interface BulkAcceptResponse {
  accepted: number;
  /** 重名冲突被跳过的条目（保持 pending 待人工处理；title 与已有素材同名） */
  conflicts: { id: number; title: string }[];
  /** embed 同步失败条数（入库本身不受影响） */
  embedFailed: number;
}

// ---- 注入视图（与 server/src/packing/pack.ts 为镜像副本，增删字段须两处同步） ----

export type PackingLayerKey =
  | 'contract'
  | 'authorProfile'
  | 'outline'
  | 'recentSummaries'
  | 'characters'
  | 'facts'
  | 'relevance';

export interface PackingItem {
  refType:
    | 'book-contract'
    | 'author-profile'
    | 'style-sample'
    | 'volume-outline'
    | 'chapter-outline'
    | 'chapter-summary'
    | 'character-state'
    | 'fact-relation'
    | 'timeline-event'
    | 'foreshadow'
    | 'material';
  refId: number | null;
  title: string;
  /** 注入文本（与后续 prompt 装填共用） */
  text: string;
  tokens: number;
  /** 出处章节号；null 表示该条目无章节维度 */
  sourceChapter: number | null;
  /** 相关度名次（1 = 最相关；混合装填时为融合名次，降级时即 BM25 名次）；仅相关性层条目携带 */
  rank?: number;
  /** BM25 单路名次（仅向量路参与装填时携带，T17） */
  bm25Rank?: number;
  /** 向量余弦单路名次（仅向量路参与装填时携带，T17） */
  vectorRank?: number;
}

export interface PackingLayer {
  key: PackingLayerKey;
  label: string;
  kind: 'must' | 'relevance';
  items: PackingItem[];
  tokens: number;
  /** 相关性层是否因预算截断 */
  truncated: boolean;
  /** 因预算放下的候选条数 */
  droppedCount: number;
}

export interface InjectionView {
  bookId: number;
  chapter: number;
  budgetTokens: number;
  usedTokens: number;
  /** 必带层不可截断，预算小于必带层时超额为 true */
  overBudget: boolean;
  layers: PackingLayer[];
}

// ---- 检测器（与 server/src/detectors/metrics.ts 为镜像副本，增删字段须两处同步） ----

export const METRIC_KEYS = [
  'trigramRepetition',
  'sentenceLengthCV',
  'lexicalDiversity',
  'templatePhrase',
  'punctuationCV',
  'dialogueRatio',
  'emotionDensity',
  'semanticSmoothness',
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

export const METRIC_KEY_LABELS: Record<MetricKey, string> = {
  trigramRepetition: '句内 3-gram 复读率',
  sentenceLengthCV: '句长波动',
  lexicalDiversity: '词汇多样性',
  templatePhrase: '模板套话',
  punctuationCV: '标点节奏',
  dialogueRatio: '对白比例',
  emotionDensity: '情绪密度',
  semanticSmoothness: '语义平滑',
};

/** 8 维提示语（D7 #73 F27）：表头 tooltip——这维度测什么、偏离了读感如何 */
export const METRIC_KEY_HINTS: Record<MetricKey, string> = {
  trigramRepetition: '句内用词重复度。偏高读起来像「复读机」，是最重的 AI 痕迹信号，权重最高。',
  sentenceLengthCV: '句子长短的波动。AI 行文句长均匀；波动更大更像人写的，过低会被扣分。',
  lexicalDiversity: '用词丰富度。偏低说明翻来覆去用同一批词，读感单调。',
  templatePhrase: '「只见…不见…」「宛如…一般」等套话密度。套话越多 AI 味越重。',
  punctuationCV: '标点使用的节奏变化。AI 标点过于规整；自然文更有顿挫。',
  dialogueRatio: '对白占正文比例。过高（对话推剧情）或过低（全程叙述）都偏离常见网文节奏。',
  emotionDensity: '情绪词密度。过高像「堆情绪」，过淡则缺乏代入感。',
  semanticSmoothness: '相邻句子衔接的平滑度波动。AI 过渡太顺滑，人写的衔接更有跳跃。',
};

/** AI 倾向分预警线（D7 #73 F34）：> 20 视为痕迹偏高需关注；验收口径而非平台标准 */
export const ADJUSTED_SCORE_WARN_THRESHOLD = 20;

/** 加权权重（与 server 同源固化；权重序：重复>句长>词汇>模板>标点>对白>情绪>语义） */
export const METRIC_WEIGHTS: Record<MetricKey, number> = {
  trigramRepetition: 0.25,
  sentenceLengthCV: 0.2,
  lexicalDiversity: 0.15,
  templatePhrase: 0.12,
  punctuationCV: 0.1,
  dialogueRatio: 0.08,
  emotionDensity: 0.06,
  semanticSmoothness: 0.04,
};

export interface DetectorConfig {
  lexicalDiversityThreshold: number;
  sentenceLengthCVThreshold: number;
  trigramRepetitionThreshold: number;
  templatePhrasePerKiloWordThreshold: number;
  punctuationCVMin: number;
  punctuationCVMax: number;
  dialogueRatioMin: number;
  dialogueRatioMax: number;
  emotionDensityMin: number;
  emotionDensityMax: number;
  semanticSmoothnessCVThreshold: number;
}

export interface MetricResult {
  key: MetricKey;
  /** 原始指标值 */
  value: number;
  threshold: number | { min: number; max: number };
  pass: boolean;
  /** 归一化问题分 0~1 */
  score: number;
  /** 问题/证据句索引（仅句级证据维度） */
  hits: number[];
  /** 样本不足无法计算，不计入评分 */
  skipped?: boolean;
}

export interface DetectionReport {
  sentences: string[];
  metrics: MetricResult[];
  /** 加权 AI 倾向分 0~100（未降权） */
  aiScore: number;
  /** 短文本降权系数 0~1 */
  confidence: number;
  /** aiScore × confidence */
  adjustedScore: number;
  wordCount: number;
  insufficient: boolean;
}

// ---- 章节管线与写作台（与 server/src/pipeline/store.ts 为镜像副本，增删字段须两处同步） ----

// 管线阶段：stage 记录「下一个待执行阶段」，done 表示全部完成
export type PipelineStage = 'prepare' | 'draft' | 'verify' | 'fix' | 'commit' | 'done';

export const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
  prepare: '准备',
  draft: '草稿',
  verify: '核查',
  fix: '修订',
  commit: '落盘',
  done: '完成',
};

// 管线状态：suspended = 闸门未过，挂起等待人工裁决
export type PipelineStatus = 'running' | 'done' | 'failed' | 'suspended';

export const PIPELINE_STATUS_LABELS: Record<PipelineStatus, string> = {
  running: '进行中',
  done: '已完成',
  failed: '失败',
  suspended: '已挂起',
};

/** LLM 语义核查报告（verify 任务路由产出，对照事实库） */
export interface SemanticConflict {
  /** 正文中矛盾的原句 */
  quote: string;
  explanation: string;
  /** 冲突的事实摘要（可为空串） */
  factHint: string;
}

export interface SemanticReport {
  conflicts: SemanticConflict[];
}

export interface PipelineRun {
  bookId: number;
  /** 章号（1 起，大纲树顺序） */
  idx: number;
  stage: PipelineStage;
  status: PipelineStatus;
  /** 已执行的阶段步数（含失败尝试；断点续跑累计） */
  attempts: number;
  error: string | null;
  /** prepare 产物：本次生成实际装填的注入视图 */
  preparedView: InjectionView | null;
  /** draft/fix 产物：当前正文草稿 */
  draftContent: string | null;
  /** 已执行的定向重写轮数（检测闸门） */
  fixRounds: number;
  /** 已执行的语义自动修复轮数（#165，语义闸门独立计数） */
  semanticFixRounds: number;
  /** verify 产物：8 维检测报告（双报告之一） */
  detectionReport: DetectionReport | null;
  /** verify 产物：LLM 语义核查报告（双报告之二） */
  semanticReport: SemanticReport | null;
  /** 落稿后事实回灌的失败信息（null = 已回灌或无需回灌）；失败不阻塞提交，可手动重灌 */
  extractError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Chapter {
  bookId: number;
  idx: number;
  /** 生成时章纲标题的快照 */
  title: string;
  outlineId: number | null;
  content: string;
  /** 滚动摘要（content 的派生物，随正文写入同步重算） */
  summary: string;
  charCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 快照来源：管线 commit / 人工编辑 / 快照回退 */
export type SnapshotSource = 'pipeline' | 'edit' | 'revert';

export const SNAPSHOT_SOURCE_LABELS: Record<SnapshotSource, string> = {
  pipeline: '管线生成',
  edit: '人工编辑',
  revert: '快照回退',
};

export interface ChapterSnapshot {
  id: number;
  content: string;
  summary: string;
  source: SnapshotSource;
  createdAt: string;
}

export interface ChapterDetail {
  chapter: Chapter;
  run: PipelineRun | null;
  snapshots: ChapterSnapshot[];
}

export interface ChapterListItem {
  idx: number;
  title: string;
  outlineId: number | null;
  summary: string;
  charCount: number;
  createdAt: string;
  updatedAt: string;
  run: Pick<PipelineRun, 'stage' | 'status' | 'attempts' | 'error'> | null;
}

export interface ChapterListResponse {
  items: ChapterListItem[];
  total: number;
}

export interface GenerateResult {
  /** commit 完成返回章节；挂起（闸门未过）返回 null */
  chapter: Chapter | null;
  run: PipelineRun;
  snapshots: ChapterSnapshot[];
}

// ---- 挂起队列（与 server/src/pipeline/store.ts 为镜像副本，增删字段须两处同步） ----

export type SuspensionSource = 'detection' | 'semantic';

export const SUSPENSION_SOURCE_LABELS: Record<SuspensionSource, string> = {
  detection: '检测未达标',
  semantic: '事实矛盾',
};

export type SuspensionResolution = 'rewrite' | 'ignore' | 'fact' | 'auto';

export const SUSPENSION_RESOLUTION_LABELS: Record<SuspensionResolution, string> = {
  rewrite: '定向重写',
  ignore: '忽略放行',
  fact: '修正事实',
  auto: '冲突消除',
};

export interface SuspensionDetail {
  metricKey?: string;
  hits?: number[];
  sentences?: string[];
  /** 全文级维度聚合项：无法定位段落的维度键列表 */
  metricKeys?: string[];
  fullText?: boolean;
  quote?: string;
  explanation?: string;
  factHint?: string;
  /** 语义项：核查置信度（#162；low 不建项，此处恒 high/medium；旧挂起项无此字段） */
  confidence?: 'high' | 'medium' | 'low';
  /** 篇幅挂起标记（#169）：true = 篇幅超目标章长（不进 auto-ignore 名单，fullText 整章重写） */
  lengthCheck?: boolean;
  /** 篇幅挂起：当前字数 / 目标章长 / 容忍带上下限 */
  current?: number;
  target?: number;
  min?: number;
  max?: number;
  /** 篇幅挂起：正文内容指纹（裁决接受的作用域键） */
  fingerprint?: number;
}

// ---- 修正事实预览闭环（#165，与 server/src/facts/fact-resolution.ts 为镜像副本） ----

export interface FactResolutionPreviewEntry {
  table: 'state' | 'relation' | 'timeline' | 'foreshadow';
  id: number;
  title: string;
  /** 事实成立章（伏笔为埋设章）：作者据此分辨改的是现行行还是历史行 */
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

export interface Suspension {
  id: number;
  bookId: number;
  idx: number;
  source: SuspensionSource;
  title: string;
  reason: string;
  detail: SuspensionDetail;
  /** 创建时的 fix 轮次：闸门只看当前轮的检测项 */
  round: number;
  status: 'pending' | 'resolved';
  resolution: SuspensionResolution | null;
  createdAt: string;
  updatedAt: string;
}

export interface SuspensionListResponse {
  items: Suspension[];
  total: number;
}

/** 挂起队列动作响应：运行状态 + 可能已 commit 的章节 + 剩余 pending 项 */
export interface SuspensionActionResult {
  run: PipelineRun | null;
  chapter: Chapter | null;
  suspensions: Suspension[];
}

// ---- 检测指标趋势（与 server/src/pipeline/store.ts 为镜像副本，增删字段须两处同步） ----

export interface ChapterMetrics {
  idx: number;
  title: string | null;
  aiScore: number;
  confidence: number;
  adjustedScore: number;
  wordCount: number;
  metrics: MetricResult[];
  updatedAt: string;
}

export interface ChapterMetricsResponse {
  items: ChapterMetrics[];
  total: number;
}

// ---- 介入点预设与批量连跑（与 server/src/pipeline/config.ts、batch.ts 为镜像副本，增删字段须两处同步） ----

// 介入点预设（ADR-0001 两预设）：协作 = 逐章审阅；全自动 = 连跑至上限暂停待审
export const INTERVENTION_MODES = ['collaborative', 'auto'] as const;
export type InterventionMode = (typeof INTERVENTION_MODES)[number];

export const INTERVENTION_MODE_LABELS: Record<InterventionMode, string> = {
  collaborative: '协作',
  auto: '全自动',
};

export interface PipelineSettings {
  mode: InterventionMode;
  autoRunLimit: number;
  /** 前文摘要层条数（0=关闭），与 server pipeline/config.ts 为镜像副本 */
  recentSummariesLimit: number;
  /** 连续压抑预警窗口（章），与 server pipeline/config.ts 为镜像副本 */
  radarDepressionWindow: number;
  /** 自相似报告排除窗口（章，0=不排除），镜像副本 */
  similarityExcludeWindow: number;
  /** 自相似报告相似度阈值（0~1），镜像副本 */
  similarityThreshold: number;
  /** 自相似报告 top-K 对数，镜像副本 */
  similarityTopK: number;
}

export type BatchStopReason = 'limit' | 'suspended' | 'error' | 'precondition' | 'stopped' | 'none';

export const BATCH_STOP_REASON_LABELS: Record<BatchStopReason, string> = {
  limit: '到达连跑上限',
  suspended: '章节挂起待裁决',
  error: '生成失败',
  precondition: '章纲缺失或未批准',
  stopped: '人工停止',
  none: '没有待生成章节',
};

/** 异步生成任务（#67）：连跑/单章同一套任务模型，202 发起后经 batch-run 端点轮询。
 *  镜像副本：server/src/pipeline/batch-runner.ts BatchTaskSummary，增删字段须两处同步 */
export interface BatchRunSummary {
  completedIdx: number[];
  stopped: {
    reason: BatchStopReason;
    idx: number | null;
    message: string;
    /** error 细分：route = 路由未配置 */
    errorKind?: 'route';
  };
  nextIdx: number | null;
  /** 完成章的字数合计 */
  charCount: number;
  /** 结束时本书待裁决挂起数 */
  suspensions: number;
  /** 任务窗口内自动放行的检测类挂起数（auto 预设闸门消化） */
  autoResolved: number;
  elapsedMs: number;
}

/** 镜像副本：server/src/api/chapters.ts toBatchRunStatus 投影，增删字段须两处同步 */
export interface BatchRunStatus {
  id: number;
  scope: 'batch' | 'single';
  status: 'running' | 'stopping' | 'done' | 'interrupted';
  targetIdx: number | null;
  currentIdx: number | null;
  stopMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  summary: BatchRunSummary | null;
  /** 进行中章的管线阶段（进度「第 X 章 · draft（2/5）」数据源） */
  current: { idx: number | null; stage: PipelineStage; status: PipelineStatus } | null;
}

export interface BatchRunResponse {
  run: BatchRunStatus | null;
}

/** 运行状态摘要（列表/队列等重负载场景用，不带注入视图与双报告） */
export interface CompactRun {
  stage: PipelineStage;
  status: PipelineStatus;
  attempts: number;
  fixRounds: number;
  error: string | null;
  extractError: string | null;
}

export interface BatchChapterOutcome {
  idx: number;
  chapter: Chapter;
  run: CompactRun;
}

export interface BatchResult {
  completed: BatchChapterOutcome[];
  stopped: {
    reason: BatchStopReason;
    /** 停止时所在章（limit/none 为 null） */
    idx: number | null;
    message: string;
  };
  /** 下一个待生成章号；无待生成章时为 null */
  nextIdx: number | null;
}

/** 批量队列视图项：大纲树全位置 ⋈ 运行状态（含未落稿断点） */
export interface QueueItem {
  idx: number;
  title: string;
  chapter: Chapter | null;
  run: CompactRun | null;
}

export interface QueueResponse {
  items: QueueItem[];
}

// ---- 作者偏好档案（与 server/src/profile/store.ts 为镜像副本，增删字段须两处同步） ----

/** 作者偏好档案（CONTEXT.md）：文风样本引用 + 主题偏好 + 创作禁区，全局默认配置，对所有书生效 */
export interface AuthorProfile {
  /** 主题偏好（多行文本） */
  themePreference: string;
  /** 创作禁区（多行文本） */
  taboos: string;
  /** 文风样本素材 id 引用 */
  styleSampleIds: number[];
}

export interface AuthorProfileView extends AuthorProfile {
  /** 解析后的文风样本素材（失效引用已过滤） */
  styleSamples: Material[];
}

// ---- 爽点雷达（与 server/src/radar/store.ts 为镜像副本，增删字段须两处同步） ----

export const THRILL_TYPES = ['face_slap', 'breakthrough', 'reversal', 'gain', 'other'] as const;
export type ThrillType = (typeof THRILL_TYPES)[number];

export const THRILL_TYPE_LABELS: Record<ThrillType, string> = {
  face_slap: '打脸',
  breakthrough: '晋级',
  reversal: '反转',
  gain: '获得',
  other: '其他',
};

export const HOOK_RATINGS = ['strong', 'medium', 'weak', 'none'] as const;
export type HookRating = (typeof HOOK_RATINGS)[number];

export const HOOK_RATING_LABELS: Record<HookRating, string> = {
  strong: '强钩子',
  medium: '中钩子',
  weak: '弱钩子',
  none: '无钩子',
};

export interface RadarMark {
  id: number;
  idx: number;
  kind: 'thrill' | 'hook';
  /** thrill：爽点类型；hook：钩子评级 */
  type: string;
  quote: string;
  intensity: number;
  reason: string;
  spanStart: number | null;
  spanEnd: number | null;
  origin: 'auto' | 'manual';
}

export interface RadarChapterSummary {
  idx: number;
  thrillCount: number;
  maxIntensity: number;
  hook: { rating: string; quote: string; reason: string } | null;
  thrills: RadarMark[];
}

export interface DepressionWarning {
  streak: number;
  window: number;
  fromIdx: number;
  toIdx: number;
}

export interface RadarResponse {
  items: RadarChapterSummary[];
  warning: DepressionWarning | null;
}

// ---- 跨章自相似（与 server/src/chapterblocks/similarity.ts 为镜像副本，增删字段须两处同步） ----

export interface SimilarPair {
  aIdx: number;
  aChunk: number;
  aExcerpt: string;
  bIdx: number;
  bChunk: number;
  bExcerpt: string;
  similarity: number;
}

export interface SimilarityReport {
  items: SimilarPair[];
  scannedChapters: number;
  scannedBlocks: number;
  model: string | null;
}

// ---- 呼应检索（与 server/src/chapterblocks/similarity.ts 为镜像副本，增删字段须两处同步） ----

export interface EchoSearchItem {
  idx: number;
  chunk: number;
  excerpt: string;
  similarity: number;
}

export interface EchoSearchResponse {
  model: string;
  items: EchoSearchItem[];
}

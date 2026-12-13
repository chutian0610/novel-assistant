/**
 * 任务类型：管线各阶段按任务路由到不同模型配置（spec 用户故事 2）。
 * 注意：web/src/types.ts 有一份镜像副本（前端无构建期共享包），增删任务时须两处同步，
 * 并同步更新 server/src/db/schema.ts 的 CHECK 约束与种子行。
 */
export const TASK_TYPES = ['outline', 'draft', 'extract', 'verify', 'embed', 'analyze'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** 思考力度（OpenAI reasoning_effort 风格）：思考型模型的思考段计入输出预算且耗时随其线性膨胀
   * （V4 实验实测：low 档思考 -97%、耗时 -66%）。省略 = 网关默认。仅对支持的网关生效，其余忽略。 */
  reasoningEffort?: ReasoningEffort;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface ChatResult {
  content: string;
  model: string;
}

/** 向量化请求：一批文本各产出一个向量（OpenAI 兼容 /embeddings 的 input 数组） */
export interface EmbedRequest {
  texts: string[];
}

export interface EmbedResult {
  /** 与 texts 一一对应；维度由服务端响应决定（ollama 本地模型各不相同，不手动配置） */
  vectors: number[][];
  model: string;
}

/** 解析后的生效配置：供应商三件套 + 路由覆写后的模型 + 路由覆写的思考力度 */
export interface ResolvedRoute {
  providerId: number;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 路由行的思考力度覆写（#65）：null=未配置，由注入方回退任务默认（环境变量） */
  effort: ReasoningEffort | null;
}

/**
 * 代码中唯一的 LLM 生成出口（ADR-0003 / spec 测试范式）：
 * 生产注入 createRoutedProvider，测试注入 FakeLLM；生成链路（chat/embed）除此之外不得直连 LLM 服务。
 * 例外：设置页管理调用（openai.ts listModels 与 chatCompletion/embedCompletion 连通探针，api/settings.ts 直调）
 * 非生成链路——参数是设置表单值而非库中任务路由，网络出口仍收敛在 openai.ts 白名单（#96/#98 裁决）。
 * complete 走 chat/completions（按 task 路由）；embed 走 /embeddings（固定 embed 路由）。
 */
export interface LLMProvider {
  complete(task: TaskType, req: ChatRequest): Promise<ChatResult>;
  embed(req: EmbedRequest): Promise<EmbedResult>;
}

/** 连通性测试用的最小请求，控制探测成本。maxTokens 给足余量：思考型模型（如 MiniMax M 系列）
 * 的思考段计入输出预算，预算过小会 content=null 导致探针误报（真实验收踩坑，见 e2e 报告 #9） */
export const PROBE_REQUEST: ChatRequest = {
  messages: [{ role: 'user', content: 'ping' }],
  maxTokens: 512,
};

/** 结构化短输出任务（extract/verify/analyze/outline/fix）的输出预算上限。
 * 思考型模型的思考段计入该预算且消耗不可预测（云上实测波动 1.3k~13.7k+，验收发现 #10），
 * 硬编码小预算会稳定产出空响应/截断 JSON，故集中可配 */
export const STRUCTURED_MAX_TOKENS = Number(process.env.STRUCTURED_MAX_TOKENS) || 32768;

/** verify（语义核查）的独立预算：输入含全文+事实库+检测报告，是思考量最失控的任务
 * （issue #64：V4 实验实测 32768 仍被纯思考耗尽三次）。默认给到 65536，可环境变量覆盖 */
export const VERIFY_MAX_TOKENS = Number(process.env.VERIFY_MAX_TOKENS) || 65536;

/** embed 路由的连通性探测文本（单条短文本，控制探测成本） */
export const EMBED_PROBE_TEXT = 'ping';

export class LLMError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LLMError';
  }
}

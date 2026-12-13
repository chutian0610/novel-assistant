import { LLMError, type ChatRequest, type ChatResult, type EmbedRequest, type EmbedResult, type ResolvedRoute } from './types';

// 本地模型（ollama CPU/低档 GPU）生成长输出常超 30s，超时须可配；默认 300s 兜底
const REQUEST_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 300_000;
// /models 列表服务于设置表单而非生成链路，超时用交互友好的短档
const MODEL_LIST_TIMEOUT_MS = Number(process.env.MODEL_LIST_TIMEOUT_MS) || 10_000;
const ERROR_BODY_LIMIT = 300;

/**
 * 对 OpenAI 兼容服务发起一次 chat/completions 调用。
 * 生成分支（chat/embeddings）只允许被 LLMProvider 的实现与设置页连通检测（#98 api/settings.ts 直调）调用；
 * /models 管理分支（listModels）同理由 api/settings.ts 直调——均不经 LLMProvider 接缝：
 * 参数是设置表单值而非库中任务路由，网络出口仍收敛在本文件白名单（#96/#98 裁决）。
 */
export async function chatCompletion(route: ResolvedRoute, req: ChatRequest): Promise<ChatResult> {
  const url = `${route.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let res: Response;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // 空 API Key（如本地免鉴权服务）时省略 authorization 头，避免空 Bearer 触发部分服务的 401
  if (route.apiKey !== '') {
    headers.authorization = `Bearer ${route.apiKey}`;
  }
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: route.model,
        messages: req.messages,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        // 思考力度透传：支持的网关（如 MiniMax M 系）用它压制思考段；不支持的会忽略或报参数错——
        // 由调用方按任务决定是否携带（结构化任务 low / 创意任务省略）
        ...(req.reasoningEffort !== undefined ? { reasoning_effort: req.reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new LLMError(`无法连接 LLM 服务（${url}）：${describeCause(cause)}`, { cause });
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT);
    throw new LLMError(`LLM 服务返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }

  const payload: unknown = await res.json().catch(() => {
    throw new LLMError('LLM 服务返回了无法解析的 JSON 响应');
  });
  const choices = (payload as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices) || !(choices[0] as object | undefined)) {
    throw new LLMError('LLM 响应缺少 choices[0]');
  }
  const message = (choices[0] as { message?: unknown } | null)?.message;
  if (!message || typeof message !== 'object') {
    throw new LLMError('LLM 响应缺少 choices[0].message');
  }
  // content 为 null（如思考型模型预算耗尽在思考段）视同空响应，交给下游解析器按空内容报错
  const content = (message as { content?: unknown }).content;
  return { content: typeof content === 'string' ? content : '', model: pickModel(payload) ?? route.model };
}

/**
 * 对 OpenAI 兼容服务发起一次 /embeddings 调用（唯一 LLM 网络出口的向量分支）。
 * 维度从响应读取（ollama 本地嵌入模型 768/1024 各不相同，不手动配置）；
 * 服务端返回条数必须与输入条数一致，缺失即报错。
 */
export async function embedCompletion(route: ResolvedRoute, req: EmbedRequest): Promise<EmbedResult> {
  if (req.texts.length === 0) return { vectors: [], model: route.model };
  const url = `${route.baseUrl.replace(/\/+$/, '')}/embeddings`;
  let res: Response;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // 空 API Key（如本地免鉴权服务）时省略 authorization 头，避免空 Bearer 触发部分服务的 401
  if (route.apiKey !== '') {
    headers.authorization = `Bearer ${route.apiKey}`;
  }
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: route.model, input: req.texts }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new LLMError(`无法连接 LLM 服务（${url}）：${describeCause(cause)}`, { cause });
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT);
    throw new LLMError(`LLM 服务返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }

  const payload: unknown = await res.json().catch(() => {
    throw new LLMError('LLM 服务返回了无法解析的 JSON 响应');
  });
  const vectors = pickEmbeddings(payload);
  if (!vectors) {
    throw new LLMError('LLM 响应缺少 data[].embedding 数组');
  }
  if (vectors.length !== req.texts.length) {
    throw new LLMError(`嵌入条数不匹配：请求 ${req.texts.length} 条，响应 ${vectors.length} 条`);
  }
  return { vectors, model: pickModel(payload) ?? route.model };
}

/**
 * 对 OpenAI 兼容服务发起一次 /models 列表调用（#96 设置页模型下拉）。
 * 服务于设置表单而非生成链路，超时用交互友好的短档；服务不支持该端点时由调用方降级为手动输入。
 */
export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = {};
  if (apiKey !== '') {
    headers.authorization = `Bearer ${apiKey}`;
  }
  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS) });
  } catch (cause) {
    throw new LLMError(`无法连接模型列表服务（${url}）：${describeCause(cause)}`, { cause });
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT);
    throw new LLMError(`模型列表服务返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  const payload: unknown = await res.json().catch(() => {
    throw new LLMError('模型列表服务返回了无法解析的 JSON 响应');
  });
  const ids = pickModelIds(payload);
  if (!ids) {
    throw new LLMError('模型列表响应缺少 data[].id 数组');
  }
  if (ids.length === 0) {
    throw new LLMError('模型列表服务未返回任何模型（检查该服务是否已装模型）');
  }
  return ids;
}

/** data[].id → string[]（保持响应顺序，去重）；任一条目缺 id 或非字符串返回 null（调用方统一报错） */
function pickModelIds(payload: unknown): string[] | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || id.length === 0) return null;
    ids.push(id);
  }
  return [...new Set(ids)];
}

/** data[].embedding → number[][]；任一条目缺数或非数组返回 null（调用方统一报错） */
function pickEmbeddings(payload: unknown): number[][] | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const vectors: number[][] = [];
  for (const item of data) {
    const embedding = (item as { embedding?: unknown } | null)?.embedding;
    if (!Array.isArray(embedding) || embedding.some((value) => typeof value !== 'number')) return null;
    vectors.push(embedding);
  }
  return vectors;
}

function pickModel(payload: unknown): string | null {
  const model = (payload as { model?: unknown } | null)?.model;
  return typeof model === 'string' && model.length > 0 ? model : null;
}

/** 递归解包 Error.cause 链：undici 对连接类失败抛笼统的 `fetch failed`，真实原因（如 bad port / ECONNREFUSED）在内层 cause */
function describeCause(cause: unknown, depth = 0): string {
  if (depth > 3 || !(cause instanceof Error)) return String(cause);
  const inner = cause.cause !== undefined ? `（${describeCause(cause.cause, depth + 1)}）` : '';
  return cause.message + inner;
}

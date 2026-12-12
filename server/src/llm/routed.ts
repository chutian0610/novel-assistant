import type { DB } from '../db/open';
import { chatCompletion, embedCompletion } from './openai';
import { resolveRoute } from './resolver';
import type { ChatRequest, ChatResult, EmbedRequest, EmbedResult, LLMProvider, TaskType } from './types';

export class RouteNotConfiguredError extends Error {
  constructor(task: TaskType) {
    super(`任务「${task}」尚未配置可用的模型路由（缺供应商或已停用）`);
    this.name = 'RouteNotConfiguredError';
  }
}

/** 环境变量回退的任务默认思考力度（路由行未覆写 effort 时生效）：结构化任务的产出是 JSON/段落修订，
 * 思考段只增加耗时与预算压力，对产出质量无益（V4 实验：low 档思考 -97%、耗时 -66%；
 * 创意任务 draft/outline 保持网关默认，思考对叙事质量有贡献）。设为 'none' 时一律不携带。
 * 页面按任务粒度的覆写存 llm_task_routes.effort（#65），运行时经 resolveRoute 即时读取。 */
const STRUCTURED_EFFORT = (process.env.LLM_STRUCTURED_EFFORT ?? 'low') as 'low' | 'medium' | 'high' | 'none';
const EFFORT_BY_TASK: Partial<Record<TaskType, 'low' | 'medium' | 'high'>> = {
  extract: STRUCTURED_EFFORT === 'none' ? undefined : STRUCTURED_EFFORT,
  verify: STRUCTURED_EFFORT === 'none' ? undefined : STRUCTURED_EFFORT,
  analyze: STRUCTURED_EFFORT === 'none' ? undefined : STRUCTURED_EFFORT,
};

/** 生产实现：从 SQLite 解析任务路由，经唯一网络出口调用 OpenAI 兼容服务 */
export function createRoutedProvider(db: DB): LLMProvider {
  return {
    async complete(task: TaskType, req: ChatRequest): Promise<ChatResult> {
      const route = resolveRoute(db, task);
      if (!route) throw new RouteNotConfiguredError(task);
      // 注入优先级：调用点显式指定 > 路由覆写（设置页）> 环境变量任务默认
      const effort = req.reasoningEffort ?? route.effort ?? EFFORT_BY_TASK[task];
      return chatCompletion(route, effort ? { ...req, reasoningEffort: effort } : req);
    },
    async embed(req: EmbedRequest): Promise<EmbedResult> {
      // 向量化固定走 embed 任务路由（ollama 本地模型优先，见 V2 spec）
      const route = resolveRoute(db, 'embed');
      if (!route) throw new RouteNotConfiguredError('embed');
      return embedCompletion(route, req);
    },
  };
}

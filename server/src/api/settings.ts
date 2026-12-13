import { Hono } from 'hono';
import { z } from 'zod';
import type { DB } from '../db/open';
import { resolveRoute } from '../llm/resolver';
import { chatCompletion, embedCompletion, listModels } from '../llm/openai';
import {
  EMBED_PROBE_TEXT,
  PROBE_REQUEST,
  TASK_TYPES,
  type LLMProvider,
  type ResolvedRoute,
  type TaskType,
} from '../llm/types';
import { getMaterial } from '../materials/store';
import {
  getPipelineConfig,
  INTERVENTION_MODES,
  MAX_AUTO_RUN_LIMIT,
  MAX_RADAR_DEPRESSION_WINDOW,
  MAX_RECENT_SUMMARIES_LIMIT,
  MAX_SIMILARITY_EXCLUDE_WINDOW,
  MAX_SIMILARITY_TOP_K,
  updatePipelineConfig,
} from '../pipeline/config';
import { getAuthorProfileView, updateAuthorProfile } from '../profile/store';
import { HttpError } from './errors';
import { parseBody, parseId, readJson } from './validate';

interface ProviderRow {
  // 与 web/src/types.ts 的 Provider 为镜像副本（供应商形状不走 store.ts），增删字段须两处同步
  id: number;
  name: string;
  base_url: string;
  api_key: string;
  model: string;
  kind: string;
  models_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface RouteRow {
  task: string;
  provider_id: number | null;
  model: string;
  effort: string | null;
  enabled: number;
  updated_at: string;
  provider_name: string | null;
  provider_model: string | null;
}

/** 路由 + 供应商联查（GET 列表与单行共用），列表顺序在 JS 侧按 TASK_TYPES 排 */
const ROUTE_WITH_PROVIDER_SELECT = `
  SELECT r.task, r.provider_id, r.model, r.effort, r.enabled, r.updated_at,
         p.name AS provider_name, p.model AS provider_model
  FROM llm_task_routes r
  LEFT JOIN llm_providers p ON p.id = r.provider_id`;

const providerKindSchema = z.enum(['chat', 'embedding']);

// #99 持久化模型列表：设置页拉取结果随保存供应商落库；PATCH 不传 = 保留库中值（表单态过期不破坏存量列表）
const providerModelsFieldSchema = z
  .array(z.string().trim().min(1, '模型名不能为空').max(200, '模型名过长'))
  .max(200, '模型列表最多 200 项');

const providerCreateSchema = z.object({
  name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长'),
  baseUrl: z.string().trim().refine(isHttpUrl, 'Base URL 必须是 http(s) 地址'),
  apiKey: z.string().max(500, 'API Key 过长').default(''),
  model: z.string().trim().min(1, '模型不能为空').max(200, '模型名过长'),
  kind: providerKindSchema.default('chat'),
  models: providerModelsFieldSchema.optional(),
  enabled: z.boolean().default(true),
});

const providerPatchSchema = z
  .object({
    name: z.string().trim().min(1, '名称不能为空').max(100, '名称过长').optional(),
    baseUrl: z.string().trim().refine(isHttpUrl, 'Base URL 必须是 http(s) 地址').optional(),
    apiKey: z.string().max(500, 'API Key 过长').optional(),
    model: z.string().trim().min(1, '模型不能为空').max(200, '模型名过长').optional(),
    kind: providerKindSchema.optional(),
    models: providerModelsFieldSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, '至少提供一个要更新的字段');

const routePutSchema = z
  .object({
    providerId: z.number().int().nullable().optional(),
    model: z.string().max(200, '模型名过长').optional(),
    // 思考力度覆写（#65）：null=未配置（回退环境变量任务默认）
    effort: z.enum(['low', 'medium', 'high']).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, '至少提供一个要更新的字段');

/** 设置模块：供应商管理 + 任务路由表 + 模型列表拉取 + 供应商级连通检测 + 路由连通性测试 */
export function settingsRoutes(deps: { db: DB; llm: LLMProvider }) {
  const { db, llm } = deps;
  const app = new Hono();

  // ---------- 供应商管理 ----------

  app.get('/providers', (c) => {
    const rows = db.prepare('SELECT * FROM llm_providers ORDER BY id').all() as ProviderRow[];
    return c.json(rows.map(toProviderJson));
  });

  app.post('/providers', async (c) => {
    const body = parseBody(providerCreateSchema, await readJson(c));
    assertNameFree(db, body.name);
    const info = db
      .prepare(
        'INSERT INTO llm_providers (name, base_url, api_key, model, kind, models_json, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(body.name, body.baseUrl, body.apiKey, body.model, body.kind, JSON.stringify(body.models ?? []), body.enabled ? 1 : 0);
    return c.json(toProviderJson(getProviderRow(db, Number(info.lastInsertRowid))), 201);
  });

  app.patch('/providers/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    const body = parseBody(providerPatchSchema, await readJson(c));
    const existing = getProviderRow(db, id);
    if (body.name !== undefined) assertNameFree(db, body.name, id);

    db.prepare(
      `UPDATE llm_providers
       SET name = ?, base_url = ?, api_key = ?, model = ?, kind = ?, models_json = ?, enabled = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).run(
      body.name ?? existing.name,
      body.baseUrl ?? existing.base_url,
      body.apiKey ?? existing.api_key,
      body.model ?? existing.model,
      body.kind ?? existing.kind,
      body.models !== undefined ? JSON.stringify(body.models) : existing.models_json,
      (body.enabled ?? existing.enabled === 1) ? 1 : 0,
      id
    );
    return c.json(toProviderJson(getProviderRow(db, id)));
  });

  app.delete('/providers/:id', (c) => {
    const id = parseId(c.req.param('id'));
    getProviderRow(db, id);
    db.prepare('DELETE FROM llm_providers WHERE id = ?').run(id);
    // 引用该供应商的任务路由由外键 ON DELETE SET NULL 自动取消指派
    return c.body(null, 204);
  });

  // ---------- 任务路由表 ----------

  app.get('/routes', (c) => {
    const rows = db.prepare(ROUTE_WITH_PROVIDER_SELECT).all() as RouteRow[];
    const order = TASK_TYPES as readonly string[];
    rows.sort((a, b) => order.indexOf(a.task) - order.indexOf(b.task));
    return c.json(rows.map(toRouteJson));
  });

  app.put('/routes/:task', async (c) => {
    const task = parseTask(c.req.param('task'));
    const body = parseBody(routePutSchema, await readJson(c));
    const current = getRouteRowPlain(db, task);

    // 类型校验对生效指派（含存量组合）执行：请求未带 providerId 时也校验现值，
    // 存量错配（如 embed 指到 chat 大模型）在任何保存时都会被拦下并给出可读提示（#76）
    const effectiveProviderId = body.providerId !== undefined ? body.providerId : current.provider_id;
    if (effectiveProviderId !== null) {
      const provider = db.prepare('SELECT id, name, kind FROM llm_providers WHERE id = ?').get(effectiveProviderId) as
        | { id: number; name: string; kind: string }
        | undefined;
      if (!provider) throw new HttpError(400, `供应商 ${effectiveProviderId} 不存在`);
      const requiredKind = task === 'embed' ? 'embedding' : 'chat';
      if (provider.kind !== requiredKind) {
        throw new HttpError(
          400,
          `任务「${task}」需要${requiredKind === 'embedding' ? '向量化（embedding）' : '对话（chat）'}类型的供应商，` +
            `供应商「${provider.name}」是${provider.kind === 'embedding' ? '向量化（embedding）' : '对话（chat）'}类型`
        );
      }
    }

    db.prepare(
      `UPDATE llm_task_routes
       SET provider_id = ?, model = ?, effort = ?, enabled = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE task = ?`
    ).run(
      body.providerId !== undefined ? body.providerId : current.provider_id,
      body.model !== undefined ? body.model : current.model,
      body.effort !== undefined ? body.effort : current.effort,
      (body.enabled !== undefined ? body.enabled : current.enabled === 1) ? 1 : 0,
      task
    );
    return c.json(toRouteJson(getRouteRowWithProvider(db, task)));
  });

  // ---------- 模型列表拉取（#96 供应商模型下拉） ----------

  // 传表单当前值而非 provider id：新建（尚无 id）与编辑（表单值可能未保存）都适用。
  // 信任假设：本端点按请求体原始 URL 向任意地址发 GET——仅限本地单用户部署（与 /routes/:task/test 的信任模型一致）
  const providerModelsSchema = z.object({
    baseUrl: z.string().trim().refine(isHttpUrl, 'Base URL 必须是 http(s) 地址'),
    apiKey: z.string().max(500, 'API Key 过长').default(''),
  });

  app.post('/provider-models', async (c) => {
    const body = parseBody(providerModelsSchema, await readJson(c));
    let models: string[];
    try {
      models = await listModels(body.baseUrl, body.apiKey);
    } catch (cause) {
      // 上游不可达/响应不符 → 502 透传可读原因，前端降级为手动输入
      throw new HttpError(502, cause instanceof Error ? cause.message : String(cause));
    }
    return c.json({ models });
  });

  // ---------- 供应商级连通检测（#98 保存前用表单值直接测试） ----------

  // 同 /provider-models 的信任模型：按表单当前值直接探测，仅限本地单用户部署。
  // 不经 LLMProvider 接缝：构造临时 ResolvedRoute 调入生成入口（chatCompletion/embedCompletion）——
  // 参数是设置表单值而非库中任务路由，网络出口仍收敛在 openai.ts 白名单（#96/#98 裁决），openai.ts 零新增代码。
  // 超时取舍：探针继承生成链路的 LLM_TIMEOUT_MS（默认 300s）——与 /routes/:task/test 一致；黑洞上游会让按钮转 5 分钟，
  // 收敛须给 openai.ts 加探针档位，与零新增约束冲突，留后续票定夺
  const providerTestSchema = z.object({
    baseUrl: z.string().trim().refine(isHttpUrl, 'Base URL 必须是 http(s) 地址'),
    apiKey: z.string().max(500, 'API Key 过长').default(''),
    model: z.string().trim().min(1, '模型不能为空').max(200, '模型名过长'),
    kind: providerKindSchema,
  });

  app.post('/provider-test', async (c) => {
    const body = parseBody(providerTestSchema, await readJson(c));
    const route: ResolvedRoute = {
      providerId: 0,
      providerName: '供应商表单',
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      model: body.model,
      effort: null,
    };
    const startedAt = Date.now();
    let ok = true;
    let error: string | undefined;
    try {
      if (body.kind === 'embedding') {
        await embedCompletion(route, { texts: [EMBED_PROBE_TEXT] });
      } else {
        await chatCompletion(route, PROBE_REQUEST);
      }
    } catch (cause) {
      ok = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    // 测试语义（非资源操作）：失败也返回 200 + ok:false，形状与 /routes/:task/test 对齐
    return c.json({ ok, latencyMs: Date.now() - startedAt, provider: null, model: body.model, baseUrl: body.baseUrl, error });
  });

  // ---------- 路由连通性测试 ----------

  app.post('/routes/:task/test', async (c) => {
    const task = parseTask(c.req.param('task'));
    const route = resolveRoute(db, task);
    if (!route) throw new HttpError(409, `任务「${task}」尚未配置可用的路由（缺供应商或已停用）`);

    const startedAt = Date.now();
    let ok = true;
    let error: string | undefined;
    try {
      // embed 任务打 /embeddings 探测（chat 探测对纯嵌入服务会失败）
      if (task === 'embed') {
        await llm.embed({ texts: [EMBED_PROBE_TEXT] });
      } else {
        await llm.complete(task, PROBE_REQUEST);
      }
    } catch (cause) {
      ok = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    return c.json({
      ok,
      latencyMs: Date.now() - startedAt,
      provider: { id: route.providerId, name: route.providerName },
      model: route.model,
      baseUrl: route.baseUrl,
      error,
    });
  });

  // ---------- 管线预设（T13，ADR-0001 两预设） ----------

  const pipelineConfigSchema = z
    .object({
      mode: z.enum(INTERVENTION_MODES).optional(),
      autoRunLimit: z.number().int().min(1, '连跑上限至少为 1').max(MAX_AUTO_RUN_LIMIT, `连跑上限最大 ${MAX_AUTO_RUN_LIMIT}`).optional(),
      recentSummariesLimit: z
        .number()
        .int()
        .min(0, '前文摘要条数不能为负（0 为关闭）')
        .max(MAX_RECENT_SUMMARIES_LIMIT, `前文摘要条数最大 ${MAX_RECENT_SUMMARIES_LIMIT}`)
        .optional(),
      radarDepressionWindow: z
        .number()
        .int()
        .min(1, '压抑预警窗口至少为 1 章')
        .max(MAX_RADAR_DEPRESSION_WINDOW, `压抑预警窗口最大 ${MAX_RADAR_DEPRESSION_WINDOW} 章`)
        .optional(),
      similarityExcludeWindow: z
        .number()
        .int()
        .min(0, '排除窗口不能为负（0 为不排除）')
        .max(MAX_SIMILARITY_EXCLUDE_WINDOW, `排除窗口最大 ${MAX_SIMILARITY_EXCLUDE_WINDOW} 章`)
        .optional(),
      similarityThreshold: z
        .number()
        .min(0, '相似度阈值不能为负')
        .max(1, '相似度阈值不能超过 1')
        .optional(),
      similarityTopK: z
        .number()
        .int()
        .min(1, 'top-K 至少为 1')
        .max(MAX_SIMILARITY_TOP_K, `top-K 最大 ${MAX_SIMILARITY_TOP_K}`)
        .optional(),
    })
    .strict()
    .refine((patch) => Object.keys(patch).length > 0, '至少提供一个要更新的字段');

  app.get('/pipeline', (c) => {
    return c.json(getPipelineConfig(deps.db));
  });

  app.put('/pipeline', async (c) => {
    const patch = parseBody(pipelineConfigSchema, await readJson(c));
    return c.json(updatePipelineConfig(deps.db, patch));
  });

  // ---------- 作者偏好档案（T14，全局单例） ----------

  const authorProfileSchema = z
    .object({
      themePreference: z.string().trim().max(2000, '主题偏好过长').optional(),
      taboos: z.string().trim().max(2000, '创作禁区过长').optional(),
      styleSampleIds: z.array(z.number().int().positive()).max(50, '文风样本引用过多').optional(),
    })
    .strict()
    .refine((patch) => Object.keys(patch).length > 0, '至少提供一个要更新的字段');

  app.get('/author-profile', (c) => {
    return c.json(getAuthorProfileView(deps.db));
  });

  app.put('/author-profile', async (c) => {
    const patch = parseBody(authorProfileSchema, await readJson(c));
    // 文风样本引用校验：素材必须存在且为 style 类型（回灌/注入都以此为准）
    if (patch.styleSampleIds !== undefined) {
      for (const id of patch.styleSampleIds) {
        const material = getMaterial(deps.db, id);
        if (!material) throw new HttpError(400, `参数 styleSampleIds：素材 ${id} 不存在`);
        if (material.type !== 'style') {
          throw new HttpError(400, `参数 styleSampleIds：素材 ${id} 不是文风样本（type=style）`);
        }
      }
    }
    return c.json(updateAuthorProfile(deps.db, patch));
  });

  return app;
}

// ---------- 工具函数 ----------

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseTask(raw: string): TaskType {
  if (!(TASK_TYPES as readonly string[]).includes(raw)) {
    throw new HttpError(404, `未知的任务类型：${raw}`);
  }
  return raw as TaskType;
}

function assertNameFree(db: DB, name: string, excludeId?: number): void {
  const row =
    excludeId === undefined
      ? db.prepare('SELECT id FROM llm_providers WHERE name = ?').get(name)
      : db.prepare('SELECT id FROM llm_providers WHERE name = ? AND id != ?').get(name, excludeId);
  if (row) throw new HttpError(409, `供应商名称「${name}」已存在`);
}

function getProviderRow(db: DB, id: number): ProviderRow {
  const row = db.prepare('SELECT * FROM llm_providers WHERE id = ?').get(id) as ProviderRow | undefined;
  if (!row) throw new HttpError(404, `供应商 ${id} 不存在`);
  return row;
}

function getRouteRowPlain(db: DB, task: TaskType) {
  const row = db.prepare('SELECT * FROM llm_task_routes WHERE task = ?').get(task) as
    | { task: string; provider_id: number | null; model: string; effort: string | null; enabled: number; updated_at: string }
    | undefined;
  if (!row) throw new HttpError(404, `任务路由 ${task} 不存在`);
  return row;
}

function getRouteRowWithProvider(db: DB, task: TaskType): RouteRow {
  const row = db.prepare(`${ROUTE_WITH_PROVIDER_SELECT} WHERE r.task = ?`).get(task) as RouteRow | undefined;
  if (!row) throw new HttpError(404, `任务路由 ${task} 不存在`);
  return row;
}

function toProviderJson(row: ProviderRow) {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    apiKey: row.api_key,
    model: row.model,
    kind: row.kind as 'chat' | 'embedding',
    models: parseModelsJson(row.models_json),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** models_json 解析失败回退空列表（脏数据不炸列表接口） */
function parseModelsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m): m is string => typeof m === 'string');
  } catch {
    return [];
  }
}

function toRouteJson(row: RouteRow) {
  return {
    task: row.task,
    providerId: row.provider_id,
    providerName: row.provider_name,
    model: row.model,
    effort: (row.effort as 'low' | 'medium' | 'high' | null) ?? null,
    enabled: row.enabled === 1,
    effectiveModel: row.provider_id === null ? null : row.model || row.provider_model,
    updatedAt: row.updated_at,
  };
}

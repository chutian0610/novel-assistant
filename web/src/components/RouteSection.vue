<script setup lang="ts">
import { reactive, watch } from 'vue';
import { api, errorMessage } from '../api';
import {
  EFFORT_LABELS,
  EFFORT_OPTIONS,
  PROVIDER_KIND_LABELS,
  TASK_LABELS,
  TASK_TYPES,
  type Provider,
  type ReasoningEffort,
  type RouteTestResult,
  type TaskRoute,
  type TaskType,
} from '../types';

const props = defineProps<{ providers: Provider[]; routes: TaskRoute[] }>();
const emit = defineEmits<{ changed: [] }>();

interface RowDraft {
  providerId: number | null;
  model: string;
  effort: ReasoningEffort | null;
  enabled: boolean;
}

interface RowState {
  draft: RowDraft;
  saving: boolean;
  testing: boolean;
  result: RouteTestResult | null;
  error: string | null;
}

const rows = reactive({} as Record<TaskType, RowState>);
// 上次的服务端快照：仅在本地无未保存改动时才用服务端数据覆盖草稿
let serverSnapshot = new Map<TaskType, RowDraft>();

watch(
  () => props.routes,
  (routes) => {
    const next = new Map<TaskType, RowDraft>();
    for (const route of routes) {
      next.set(route.task, { providerId: route.providerId, model: route.model, effort: route.effort, enabled: route.enabled });
    }
    for (const [task, server] of next) {
      const local = rows[task]?.draft;
      const prev = serverSnapshot.get(task);
      const untouched = !local || !prev || isSame(local, prev);
      if (!rows[task]) {
        rows[task] = { draft: { ...server }, saving: false, testing: false, result: null, error: null };
      } else if (untouched) {
        rows[task].draft = { ...server };
      }
    }
    serverSnapshot = next;
  },
  { immediate: true, deep: true }
);

function isSame(a: RowDraft, b: RowDraft): boolean {
  return a.providerId === b.providerId && a.model === b.model && a.effort === b.effort && a.enabled === b.enabled;
}

async function save(task: TaskType) {
  const row = rows[task];
  row.saving = true;
  row.error = null;
  try {
    await api.put(`/api/settings/routes/${task}`, {
      providerId: row.draft.providerId,
      model: row.draft.model.trim(),
      // embed 走 /embeddings，无思考力度概念
      effort: task === 'embed' ? null : row.draft.effort,
      enabled: row.draft.enabled,
    });
    emit('changed');
  } catch (cause) {
    row.error = errorMessage(cause);
  } finally {
    row.saving = false;
  }
}

async function runTest(task: TaskType) {
  const row = rows[task];
  // 探测按库中已保存配置解析（后端 resolveRoute），未落库的草稿改动不生效——前端拦下给可读指引（#102）
  // 不清 row.result：不发请求即没有新结果，旧结果（含失败原因）保留给用户对照
  if (isDirty(task)) {
    row.error = '有未保存的修改，请先点「保存全部」再测试';
    return;
  }
  row.testing = true;
  row.result = null;
  row.error = null;
  try {
    row.result = await api.post<RouteTestResult>(`/api/settings/routes/${task}/test`, {});
  } catch (cause) {
    row.error = errorMessage(cause);
  } finally {
    row.testing = false;
  }
}

function providerLabel(provider: Provider): string {
  return provider.enabled ? provider.name : `${provider.name}（已停用）`;
}

/** 按任务类型过滤供应商（#76）：chat 任务只列 chat 供应商，embed 任务只列 embedding 供应商 */
function providersFor(task: TaskType): Provider[] {
  const needEmbedding = task === 'embed';
  return props.providers.filter((p) => (p.kind === 'embedding') === needEmbedding);
}

/** #99：所指供应商的持久化模型列表（未指派或列表为空返回 null → 覆写模型保持手填） */
function modelsFor(task: TaskType): string[] | null {
  const pid = rows[task]?.draft.providerId;
  if (pid === null || pid === undefined) return null;
  const provider = props.providers.find((p) => p.id === pid);
  return provider && provider.models.length > 0 ? provider.models : null;
}

/** F24：行草稿与服务端快照比对（整块保存按钮的 dirty 圆点用） */
function isDirty(task: TaskType): boolean {
  const snapshot = serverSnapshot.get(task);
  const draft = rows[task]?.draft;
  if (!snapshot || !draft) return false;
  return (
    draft.providerId !== snapshot.providerId ||
    draft.model.trim() !== snapshot.model ||
    draft.effort !== snapshot.effort ||
    draft.enabled !== snapshot.enabled
  );
}

/** 整块保存：全部 dirty 行顺序保存（F24，替代逐行保存） */
async function saveAll(): Promise<void> {
  for (const task of TASK_TYPES) {
    if (isDirty(task)) await save(task);
  }
}

const anyDirty = () => TASK_TYPES.some((task) => isDirty(task));
const anySaving = () => TASK_TYPES.some((task) => rows[task]?.saving);

/** 存量错配提示：当前指派的供应商类型与任务不符时给出可读警告（保存会被服务端拦截） */
function kindMismatch(task: TaskType): string | null {
  const pid = rows[task]?.draft.providerId;
  if (pid === null || pid === undefined) return null;
  const provider = props.providers.find((p) => p.id === pid);
  if (!provider) return null;
  const need: Provider['kind'] = task === 'embed' ? 'embedding' : 'chat';
  if (provider.kind === need) return null;
  return `当前指派的供应商「${provider.name}」是${PROVIDER_KIND_LABELS[provider.kind]}类型，与本任务不匹配，保存将被拒绝`;
}

function resultText(task: TaskType): string {
  const row = rows[task];
  if (!row?.result) return '';
  const r = row.result;
  return r.ok ? `连通成功 · ${r.provider?.name ?? ''} · ${r.model ?? ''} · ${r.latencyMs}ms` : `连通失败：${r.error ?? '未知错误'}`;
}
</script>

<template>
  <section class="panel">
    <div class="panel-head">
      <div>
        <h2>任务路由</h2>
        <p class="muted">为每类生成任务指定供应商；可覆写模型（留空用供应商默认）与思考力度（未配置时结构化任务默认低、创意任务走网关默认）。修改后点「保存全部」，可用「测试连通」验证网关是否支持。</p>
      <button class="btn btn-primary" type="button" :disabled="!anyDirty() || anySaving()" @click="saveAll">
        {{ anySaving() ? '保存中……' : '保存全部' }}
      </button>
      </div>
    </div>

    <div class="route-list">
      <div v-for="task in TASK_TYPES" :key="task" class="route-row" :class="{ 'route-disabled': !rows[task]?.draft.enabled }">
        <div class="route-name">
          <span class="route-title">{{ TASK_LABELS[task] }}</span>
          <span class="muted small">{{ task }}</span>
        </div>

        <div class="route-controls">
          <select v-model="rows[task].draft.providerId" class="select" :aria-label="`任务 ${TASK_LABELS[task]} 的供应商`">
            <option :value="null">未配置</option>
            <option v-for="provider in providersFor(task)" :key="provider.id" :value="provider.id">
              {{ providerLabel(provider) }}
            </option>
          </select>
          <select
            v-if="modelsFor(task)"
            v-model="rows[task].draft.model"
            class="select route-model"
            :aria-label="`任务 ${TASK_LABELS[task]} 的覆写模型`"
          >
            <option value="">覆写模型：留空用默认</option>
            <option v-if="rows[task].draft.model.trim() && !(modelsFor(task) ?? []).includes(rows[task].draft.model.trim())" :value="rows[task].draft.model.trim()">
              {{ rows[task].draft.model.trim() }}（当前值，不在列表中）
            </option>
            <!-- 渲染层去重兜底：列表正常来自拉取端（已去重），API 直写可能带重复项，防 v-for 重复 key -->
            <option v-for="m in [...new Set(modelsFor(task) ?? [])]" :key="m" :value="m">{{ m }}</option>
          </select>
          <input
            v-else
            v-model="rows[task].draft.model"
            class="input route-model"
            type="text"
            placeholder="覆写模型（留空用供应商默认）"
          />
          <select
            v-if="task !== 'embed'"
            v-model="rows[task].draft.effort"
            class="select route-effort"
            :aria-label="`任务 ${TASK_LABELS[task]} 的思考力度`"
            title="思考力度（reasoning_effort）：思考型模型的思考段计入输出预算与耗时；未配置=按任务默认"
          >
            <option :value="null">力度：未配置</option>
            <option v-for="effort in EFFORT_OPTIONS" :key="effort" :value="effort">
              力度：{{ EFFORT_LABELS[effort] }}（{{ effort }}）
            </option>
          </select>
          <label class="checkbox-label"><input v-model="rows[task].draft.enabled" type="checkbox" /> 启用</label>
        </div>

        <div class="route-actions">
          <span v-if="isDirty(task)" class="chip chip-static route-dirty" title="有未保存修改">未保存</span>
          <button
            class="btn"
            type="button"
            :disabled="rows[task].testing"
            title="按已保存的路由配置发起最小调用；改动需先点「保存全部」"
            @click="runTest(task)"
          >
            {{ rows[task].testing ? '测试中……' : '测试连通' }}
          </button>
        </div>

        <div v-if="rows[task].result" class="route-result" :class="rows[task].result.ok ? 'ok-text' : 'error-text'">
          {{ resultText(task) }}
        </div>
        <div v-if="kindMismatch(task)" class="error-text">{{ kindMismatch(task) }}</div>
        <div v-if="rows[task].error" class="error-text">{{ rows[task].error }}</div>
        <div v-if="rows[task].draft.providerId !== null" class="muted small route-effective">
          生效模型：{{ routes.find((r) => r.task === task)?.effectiveModel ?? '—' }}
        </div>
      </div>
    </div>
  </section>
</template>

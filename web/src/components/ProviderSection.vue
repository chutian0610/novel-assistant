<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { api, errorMessage } from '../api';
import { PROVIDER_KIND_LABELS, type Provider, type ProviderKind, type ProviderTestResult } from '../types';
import ConfirmDialog from './ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';

const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();
const actionError = ref<string | null>(null);

const props = defineProps<{ providers: Provider[] }>();
const emit = defineEmits<{ changed: [] }>();

const formVisible = ref(false);
const editingId = ref<number | null>(null);
const saving = ref(false);
const formError = ref<string | null>(null);
const showKey = ref(false);

const form = reactive({
  name: '',
  baseUrl: '',
  apiKey: '',
  model: '',
  kind: 'chat' as ProviderKind,
  enabled: true,
});

// 模型列表拉取（#96）：拉取成功后模型字段切下拉，manualModel 切回手填兜底（服务不支持 /models 时）
const fetchingModels = ref(false);
const fetchedModels = ref<string[] | null>(null);
const fetchModelError = ref<string | null>(null);
const manualModel = ref(false);

// openEdit 程序性装填库值也会触发 baseUrl watch，suppress 一次防预载列表被当作过期清掉
let suppressModelListWatch = false;
// baseUrl/apiKey 变更后已拉取的列表视为过期，清空防错配
watch(
  () => [form.baseUrl, form.apiKey],
  () => {
    if (suppressModelListWatch) {
      suppressModelListWatch = false;
      return;
    }
    fetchedModels.value = null;
    fetchModelError.value = null;
    manualModel.value = false;
  }
);

const fetchButtonLabel = computed(() => {
  if (fetchingModels.value) return '拉取中……';
  return fetchedModels.value && !manualModel.value ? '重新拉取' : '拉取模型列表';
});

// 供应商级连通检测（#98）：表单当前值直接打探针，保存前即可验证
const testingConn = ref(false);
const connResult = ref<ProviderTestResult | null>(null);

// baseUrl/apiKey/model/kind 任一变更后旧检测结果作废（kind 决定探针端点，也须作废）
watch(
  () => [form.baseUrl, form.apiKey, form.model, form.kind],
  () => {
    connResult.value = null;
  }
);

async function testConnection() {
  // 竞态守卫（同 fetchModels）：await 期间表单可继续编辑；快照含 kind（决定探针端点），
  // 并要求表单本身未切换（openCreate/openEdit 会重置 connResult 但挡不住在途响应回填到另一个供应商的表单）
  const snapshot = {
    visible: formVisible.value,
    editingId: editingId.value,
    baseUrl: form.baseUrl,
    apiKey: form.apiKey,
    model: form.model.trim(),
    kind: form.kind,
  };
  const stale = () =>
    formVisible.value !== snapshot.visible ||
    editingId.value !== snapshot.editingId ||
    form.baseUrl !== snapshot.baseUrl ||
    form.apiKey !== snapshot.apiKey ||
    form.model.trim() !== snapshot.model ||
    form.kind !== snapshot.kind;
  testingConn.value = true;
  connResult.value = null;
  try {
    const res = await api.post<ProviderTestResult>('/api/settings/provider-test', {
      baseUrl: snapshot.baseUrl,
      apiKey: snapshot.apiKey,
      model: snapshot.model,
      kind: snapshot.kind,
    });
    if (!stale()) connResult.value = res;
  } catch (cause) {
    if (!stale()) connResult.value = { ok: false, latencyMs: 0, provider: null, model: snapshot.model, baseUrl: snapshot.baseUrl, error: errorMessage(cause) };
  } finally {
    testingConn.value = false;
  }
}

async function fetchModels() {
  // 竞态守卫：await 期间表单可继续编辑，响应回来时若表单值已变则丢弃旧结果（#97 审查）
  const reqBaseUrl = form.baseUrl;
  const reqApiKey = form.apiKey;
  fetchingModels.value = true;
  fetchModelError.value = null;
  try {
    const res = await api.post<{ models: string[] }>('/api/settings/provider-models', {
      baseUrl: reqBaseUrl,
      apiKey: reqApiKey,
    });
    if (form.baseUrl !== reqBaseUrl || form.apiKey !== reqApiKey) return;
    fetchedModels.value = res.models;
  } catch (cause) {
    // 失败保留已拉取的旧列表（重新拉取失败时旧列表仍可用），只记错误
    if (form.baseUrl !== reqBaseUrl || form.apiKey !== reqApiKey) return;
    fetchModelError.value = errorMessage(cause);
  } finally {
    fetchingModels.value = false;
  }
}

function openCreate() {
  editingId.value = null;
  Object.assign(form, { name: '', baseUrl: '', apiKey: '', model: '', kind: 'chat', enabled: true });
  formError.value = null;
  fetchedModels.value = null;
  fetchModelError.value = null;
  manualModel.value = false;
  connResult.value = null;
  formVisible.value = true;
}

function openEdit(provider: Provider) {
  editingId.value = provider.id;
  // 仅在装填会触发 baseUrl/apiKey watch 时 suppress（Vue 对相同值赋值不触发，
  // 无条件置位会在「取消→再编辑同一供应商」等路径残留，吞掉用户下一次真实编辑——#101 审查）
  if (form.baseUrl !== provider.baseUrl || form.apiKey !== provider.apiKey) {
    suppressModelListWatch = true;
  }
  Object.assign(form, {
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.model,
    kind: provider.kind,
    enabled: provider.enabled,
  });
  // 预载库中已保存的模型列表为表单态：直接保存不抹列表，重拉后保存即刷新（#99）
  fetchedModels.value = provider.models.length > 0 ? provider.models : null;
  formError.value = null;
  fetchModelError.value = null;
  manualModel.value = false;
  connResult.value = null;
  formVisible.value = true;
}

function cancelForm() {
  formVisible.value = false;
  editingId.value = null;
  formError.value = null;
}

async function submitForm() {
  saving.value = true;
  formError.value = null;
  // 模型列表随保存落库（#99）：null=本次未拉取（PATCH 语义=保留库中值，POST=空列表）
  const payload = { ...form, models: fetchedModels.value ?? undefined };
  try {
    if (editingId.value === null) {
      await api.post('/api/settings/providers', payload);
    } else {
      await api.patch(`/api/settings/providers/${editingId.value}`, payload);
    }
    cancelForm();
    emit('changed');
  } catch (cause) {
    formError.value = errorMessage(cause);
  } finally {
    saving.value = false;
  }
}

async function remove(provider: Provider) {
  if (!(await confirmAction({ title: '删除供应商', message: `确定删除供应商「${provider.name}」？引用它的任务路由将取消指派。`, danger: true, confirmText: '删除' }))) return;
  try {
    await api.delete(`/api/settings/providers/${provider.id}`);
    emit('changed');
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}
</script>

<template>
  <section class="panel">
    <p v-if="actionError" class="error-text">{{ actionError }}</p>
    <div class="panel-head">
      <div>
        <h2>供应商管理</h2>
        <p class="muted">任意 OpenAI 兼容服务（含本地服务），可添加多个。</p>
      </div>
      <button v-if="!formVisible" class="btn btn-primary" type="button" @click="openCreate">新增供应商</button>
    </div>

    <form v-if="formVisible" class="provider-form" @submit.prevent="submitForm">
      <h3>{{ editingId === null ? '新增供应商' : '编辑供应商' }}</h3>
      <div class="form-grid">
        <label>名称<input v-model="form.name" class="input" type="text" placeholder="如：DeepSeek / 本地 Ollama" /></label>
        <label>类型
          <select v-model="form.kind" class="select" aria-label="供应商类型">
            <option v-for="(label, kind) in PROVIDER_KIND_LABELS" :key="kind" :value="kind">{{ label }}</option>
          </select>
        </label>
        <label>Base URL<input v-model="form.baseUrl" class="input" type="text" placeholder="如：https://api.deepseek.com/v1 或 http://localhost:11434/v1（ollama）" /></label>
        <label>API Key
          <div class="key-row">
            <input v-model="form.apiKey" class="input" :type="showKey ? 'text' : 'password'" placeholder="本地服务可为空" />
            <button class="btn btn-ghost" type="button" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</button>
          </div>
        </label>
        <label>默认模型
          <div class="key-row">
            <select v-if="fetchedModels && !manualModel" v-model="form.model" class="select" aria-label="从服务拉取的模型列表">
              <option value="" disabled>请选择模型</option>
              <option v-if="form.model && !fetchedModels.includes(form.model)" :value="form.model">{{ form.model }}（当前值，不在列表中）</option>
              <option v-for="m in [...new Set(fetchedModels)]" :key="m" :value="m">{{ m }}</option>
            </select>
            <input v-else v-model="form.model" class="input" type="text" placeholder="如：deepseek-chat / bge-m3（ollama 嵌入）" />
            <button class="btn btn-ghost" type="button" :disabled="fetchingModels || form.baseUrl === ''" @click="fetchModels">
              {{ fetchButtonLabel }}
            </button>
            <button
              class="btn btn-ghost"
              type="button"
              :disabled="testingConn || form.baseUrl === '' || form.model.trim() === ''"
              title="用表单当前的 Base URL / API Key / 模型发起最小探测（对话类型打 /chat/completions，向量化类型打 /embeddings）"
              @click="testConnection"
            >
              {{ testingConn ? '测试中……' : '测试连接' }}
            </button>
            <button v-if="fetchedModels" class="btn btn-ghost" type="button" @click="manualModel = !manualModel">
              {{ manualModel ? '选择列表' : '手动输入' }}
            </button>
          </div>
          <span v-if="fetchModelError" class="error-text small">拉取失败：{{ fetchModelError }}，可改手动输入</span>
          <span v-if="connResult" :class="connResult.ok ? 'ok-text small' : 'error-text small'">
            {{ connResult.ok ? `连通成功 · ${connResult.latencyMs}ms` : `连通失败：${connResult.error ?? '未知错误'}` }}
          </span>
        </label>
        <label class="checkbox-label"><input v-model="form.enabled" type="checkbox" /> 启用该供应商</label>
      </div>
      <p class="muted small">类型决定可指派的任务：对话（chat）→ 大纲/正文/抽取/核查/爽点评测；向量化（embedding）→ 向量化检索。</p>
      <p v-if="formError" class="error-text">{{ formError }}</p>
      <div class="form-actions">
        <button class="btn btn-primary" type="submit" :disabled="saving">{{ saving ? '保存中……' : '保存' }}</button>
        <button class="btn btn-ghost" type="button" @click="cancelForm">取消</button>
      </div>
    </form>

    <div v-else-if="providers.length === 0" class="empty muted">
      还没有供应商，点击「新增供应商」开始配置。
    </div>

    <ul v-else class="provider-list">
      <li v-for="provider in providers" :key="provider.id" class="provider-card">
        <div class="provider-info">
          <div class="provider-name">
            {{ provider.name }}
            <span class="badge" :class="provider.enabled ? 'badge-ok' : 'badge-off'">
              {{ provider.enabled ? '启用' : '停用' }}
            </span>
            <span class="badge">{{ PROVIDER_KIND_LABELS[provider.kind] }}</span>
          </div>
          <div class="muted small">{{ provider.baseUrl }}</div>
          <div class="muted small">默认模型：{{ provider.model }}{{ provider.models.length > 0 ? ` · 模型列表 ${provider.models.length} 个` : '' }}</div>
        </div>
        <div class="provider-actions">
          <button class="btn btn-ghost" type="button" @click="openEdit(provider)">编辑</button>
          <button class="btn btn-danger-ghost" type="button" @click="remove(provider)">删除</button>
        </div>
      </li>
    </ul>
  <ConfirmDialog
    :open="confirmState !== null"
    :title="confirmState?.title ?? ''"
    :message="confirmState?.message ?? ''"
    :danger="confirmState?.danger"
    :details="confirmState?.details"
    :confirm-text="confirmState?.confirmText"
    @confirm="settleConfirm(true)"
    @cancel="settleConfirm(false)"
  />
  </section>
</template>

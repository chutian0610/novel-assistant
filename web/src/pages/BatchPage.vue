<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import BookNav from '../components/BookNav.vue';
import { isTaskActive, useBatchRun } from '../composables/useBatchRun';
import type { Book, PipelineSettings, QueueItem, QueueResponse } from '../types';
import { BATCH_STOP_REASON_LABELS, INTERVENTION_MODE_LABELS, PIPELINE_STATUS_LABELS, PIPELINE_STAGE_LABELS } from '../types';

const route = useRoute();
const bookId = computed(() => Number(route.params.id));

const book = ref<Book | null>(null);
const loading = ref(true);
const loadError = ref<string | null>(null);
const generateError = ref<string | null>(null);

// 管线预设与队列视图（从 WritingPage 迁入：跑批 persona 一页全）
const pipelineSettings = ref<PipelineSettings | null>(null);
const queueItems = ref<QueueItem[]>([]);

/** 任务收尾：刷新队列视图（汇总卡数据来自 batchRun.summary） */
async function refreshQueue() {
  queueItems.value = (await api.get<QueueResponse>(`/api/books/${bookId.value}/pipeline-queue`)).items;
}

const { batchRun, batchRunning, generating, progressText, startPolling, pollOnce, resume } = useBatchRun(bookId, async () => {
  await refreshQueue().catch(() => {});
});

/** 继跑提示：上次连跑自然停（上限/挂起/人工停）且有剩余章 → 按钮呈现续跑语义 */
const resumeHint = computed(() => {
  const run = batchRun.value;
  const summary = run?.scope === 'batch' ? run.summary : null;
  if (!run || isTaskActive(run) || !summary) return null;
  if (['limit', 'suspended', 'stopped'].includes(summary.stopped.reason) && summary.nextIdx !== null) {
    return `继续连跑（从第 ${summary.nextIdx} 章起）`;
  }
  return null;
});

/** 队列项展示状态：未开始 / 阶段·状态 / 已完成 */
function queueStatus(item: QueueItem): string {
  if (!item.run) return '未开始';
  if (item.run.status === 'done') return '已完成';
  return `${PIPELINE_STATUS_LABELS[item.run.status]} · ${PIPELINE_STAGE_LABELS[item.run.stage]}`;
}

function queueStatusClass(item: QueueItem): string {
  if (!item.run) return 'muted';
  if (item.run.status === 'done') return 'ok-text';
  if (item.run.status === 'failed' || item.run.status === 'suspended') return 'error-text';
  return '';
}

/** 耗时人性化（#67 汇总卡）：秒级直接显示，超一分钟进位 */
function formatElapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

/** 全自动连跑：从第一个未完成章连续生成至上限；断点续跑幂等（继续连跑即此按钮） */
async function runBatch() {
  if (batchRunning.value) return;
  generateError.value = null;
  try {
    await api.post<{ runId: number }>(`/api/books/${bookId.value}/chapters/batch-generate`, {});
    startPolling();
  } catch (cause) {
    generateError.value = errorMessage(cause);
    await refreshQueue().catch(() => {});
  }
}

/** 优雅停：写 stopping，当前章 commit 完整落盘后停（不开新章） */
async function stopBatch() {
  if (!batchRunning.value) return;
  try {
    await api.post(`/api/books/${bookId.value}/batch-run/stop`, {});
    await pollOnce();
  } catch (cause) {
    generateError.value = errorMessage(cause);
  }
}

async function load() {
  const id = bookId.value;
  if (!Number.isInteger(id) || id <= 0) {
    loadError.value = `非法的书 id：${route.params.id}`;
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = null;
  generateError.value = null;
  try {
    book.value = await api.get<Book>(`/api/books/${id}`);
    await refreshQueue();
    pipelineSettings.value = await api.get<PipelineSettings>('/api/settings/pipeline').catch(() => null);
    await resume(); // 刷新后恢复任务轮询（#67：连跑不因页面关闭而中断）
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

// 同组件路由复用（/books/1/batch → /books/2/batch）时重载
watch(bookId, load);
onMounted(load);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <RouterLink :to="`/books/${bookId}`" class="muted small">← 返回书详情</RouterLink>
      <h1>跑批仪表盘<template v-if="book"> · {{ book.title }}</template></h1>
      <p class="page-sub">
        连跑在后台执行：从这里启动、看进度、随时停止；关掉页面不影响生成，回来这里看结果。
        每章需多次模型调用、通常数分钟；到达上限自动暂停待审，任一章挂起即阻塞后续（到挂起队列处理后恢复）。
      </p>
    </header>

    <BookNav :book-id="bookId" />

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else>
      <p v-if="generateError" class="panel error-text">{{ generateError }}</p>

      <!-- 连跑控制 -->
      <section class="panel">
        <div class="panel-head">
          <h2>连跑</h2>
          <span v-if="pipelineSettings" class="muted small">
            预设：{{ INTERVENTION_MODE_LABELS[pipelineSettings.mode] }} · 连跑上限 {{ pipelineSettings.autoRunLimit }} 章
          </span>
        </div>
        <div class="writing-generate">
          <button
            class="btn btn-primary"
            type="button"
            :disabled="batchRunning || generating || (pipelineSettings !== null && pipelineSettings.mode !== 'auto')"
            @click="runBatch"
          >
            {{ batchRunning && batchRun ? `连跑中 · ${progressText(batchRun)}……` : resumeHint ?? `连跑至多 ${pipelineSettings?.autoRunLimit ?? 5} 章` }}
          </button>
          <button
            v-if="batchRunning"
            class="btn btn-danger-ghost"
            type="button"
            :disabled="batchRun?.status === 'stopping'"
            @click="stopBatch"
          >
            {{ batchRun?.status === 'stopping' ? '停止中（当前章跑完即停）' : '停止连跑' }}
          </button>
          <span v-if="pipelineSettings && pipelineSettings.mode !== 'auto'" class="muted small">
            当前为协作预设，连跑不可用——可在设置中切换。
          </span>
        </div>
        <p v-if="batchRunning" class="batch-notice">
          {{ batchRun ? progressText(batchRun) : '' }}……{{ batchRun?.status === 'stopping' ? '（停止中：跑完当前章即停，不再开新章）' : '' }}
        </p>
        <div
          v-else-if="batchRun && batchRun.scope === 'batch' && batchRun.summary"
          class="batch-notice"
          :class="{ 'error-text': batchRun.summary.stopped.reason === 'suspended' || batchRun.summary.stopped.reason === 'error' }"
        >
          <strong>【{{ BATCH_STOP_REASON_LABELS[batchRun.summary.stopped.reason] }}】</strong>{{ batchRun.summary.stopped.message }}
          <span class="muted small">
            · 完成 {{ batchRun.summary.completedIdx.length }} 章 / {{ batchRun.summary.charCount }} 字 · 挂起 {{ batchRun.summary.suspensions }} 条<template v-if="batchRun.summary.autoResolved > 0"> · 检测自动放行 {{ batchRun.summary.autoResolved }} 条</template> · 耗时 {{ formatElapsed(batchRun.summary.elapsedMs) }}
          </span>
          <RouterLink v-if="batchRun.summary.suspensions > 0" :to="`/books/${bookId}/suspensions`" class="btn btn-ghost small">去挂起队列 →</RouterLink>
        </div>
        <p v-else-if="batchRun && batchRun.status === 'interrupted' && batchRun.scope === 'batch'" class="batch-notice muted">
          上次连跑中断（{{ batchRun.stopMessage ?? '进程重启' }}）：断点已保留，再次连跑即从断点继续。
        </p>
      </section>

      <!-- 队列视图：带 run 状态的章节列表（跑批 persona 的完整队列） -->
      <section class="panel">
        <div class="panel-head">
          <h2>队列（{{ queueItems.length }}）</h2>
          <RouterLink :to="`/books/${bookId}/suspensions`" class="btn btn-ghost small">挂起队列</RouterLink>
        </div>
        <div v-if="queueItems.length === 0" class="empty muted">本书还没有章纲，队列视图随两级大纲实时生成。</div>
        <div v-else class="writing-list">
          <div v-for="item in queueItems" :key="item.idx" class="writing-row writing-row-static">
            <span class="writing-row-title">第{{ item.idx }}章 {{ item.title }}</span>
            <span v-if="item.run && item.run.status !== 'done'" class="chip chip-static">断点</span>
            <span class="muted small">{{ item.chapter ? `${item.chapter.charCount} 字` : '未落稿' }}</span>
            <span class="chip chip-static" :class="queueStatusClass(item)">{{ queueStatus(item) }}</span>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

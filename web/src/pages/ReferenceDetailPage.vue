<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import type { ExtractionItem, ExtractionListResponse, ExtractRunResult, ReferenceDetail, ReferenceListResponse } from '../types';
import ExtractionCard from '../components/ExtractionCard.vue';

const route = useRoute();
const referenceId = computed(() => Number(route.params.id));

const reference = ref<ReferenceDetail | null>(null);
const pendingItems = ref<ExtractionItem[]>([]);
const archivedItems = ref<ExtractionItem[]>([]);
const showArchived = ref(false);
const loading = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);

const extracting = ref(false);
const extractMessage = ref<string | null>(null);
/** 全书骨骼提取 / 一键仿写共用的忙状态（两者都产出入队条目） */
const skeletonBusy = ref(false);

const progressPercent = computed(() =>
  reference.value && reference.value.chapterCount > 0
    ? Math.round((reference.value.extractedCount / reference.value.chapterCount) * 100)
    : 0
);

/** 待抽取章数与预计输入规模（issue #77）：逐章 prompt 输入 ≈ Σ min(章长, 4000 字截断上限)，
 * 粗估口径对齐 extract.ts 的 EXTRACT_PREVIEW_CHARS 默认值，仅供抽取前知情 */
const pendingChapterCount = computed(
  () => reference.value?.chapters.filter((chapter) => chapter.extractStatus === 'pending').length ?? 0
);
const pendingInputChars = computed(() =>
  reference.value
    ? reference.value.chapters
        .filter((chapter) => chapter.extractStatus === 'pending')
        .reduce((sum, chapter) => sum + Math.min(chapter.charCount, 4000), 0)
    : 0
);

function formatChars(chars: number): string {
  if (chars >= 10_000) return `${(chars / 10_000).toFixed(1)} 万`;
  return `${Math.max(1, Math.round(chars / 1000))} 千`;
}

/** 加载参考书 + 全部状态的抽取队列（pending 与已处理分开存放）。
 * 四请求全并行、全成功才落状态：任一失败页面保持旧值，轮询计数比对仍判「有变化」下个 tick 自动重试 */
async function loadQueue() {
  const id = referenceId.value;
  const [referenceRes, pending, accepted, rejected] = await Promise.all([
    api.get<ReferenceDetail>(`/api/references/${id}`),
    api.get<ExtractionListResponse>(`/api/references/${id}/extractions?status=pending`),
    api.get<ExtractionListResponse>(`/api/references/${id}/extractions?status=accepted`),
    api.get<ExtractionListResponse>(`/api/references/${id}/extractions?status=rejected`),
  ]);
  reference.value = referenceRes;
  pendingItems.value = pending.items;
  archivedItems.value = [...accepted.items, ...rejected.items];
}

async function load() {
  const id = referenceId.value;
  if (!Number.isInteger(id) || id <= 0) {
    loadError.value = `非法的参考书 id：${route.params.id}`;
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = null;
  try {
    await loadQueue();
    syncPolling();
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

/** 逐批抽取直到抽完或出现失败章；中断后已抽章已落盘，再次点击从剩余章节继续（断点续跑） */
async function extractAll() {
  extracting.value = true;
  extractMessage.value = null;
  actionError.value = null;
  try {
    let guard = 0;
    for (;;) {
      guard += 1;
      if (guard > 500) {
        extractMessage.value = '抽取轮次过多，已中止，请再次点击继续。';
        break;
      }
      const run = await api.post<ExtractRunResult>(`/api/references/${referenceId.value}/extract`, { limit: 5 });
      await loadQueue();
      if (run.failed.length > 0) {
        extractMessage.value = `有 ${run.failed.length} 章抽取失败已暂停：${run.failed[0]!.error}（失败章节可再次点击重试）`;
        break;
      }
      if (run.remaining === 0) {
        extractMessage.value = '全部章节抽取完成，请在下方确认队列逐条处理。';
        break;
      }
    }
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    extracting.value = false;
    await reloadQueue();
  }
}

async function reloadQueue() {
  try {
    await loadQueue();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
  syncPolling();
}

// ---------- 他处变更轮询（#118） ----------

/** 拆书是前端循环驱动的长任务，另一标签页/入口触发时本页不会感知；轮询探测对齐进度与确认队列。
 * 探测走轻量列表接口（无章节全文），计数有变才重拉详情+队列。 */
let pollTimer: number | null = null;

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 拆书未完（extractedCount < chapterCount）才轮询；拆完即终态（章节不可追加），收尾停轮避免空转。
 * 失败章暂停也维持轮询：那是待重试态而非完成，任一标签重试时本页仍能自动跟上 */
function syncPolling() {
  const extractingOngoing = reference.value !== null && reference.value.extractedCount < reference.value.chapterCount;
  if (extractingOngoing && pollTimer === null) {
    pollTimer = setInterval(() => void pollTick(), 3000);
  } else if (!extractingOngoing) {
    stopPolling();
  }
}

async function pollTick() {
  if (document.hidden) return; // 页面不可见跳过请求，间隔照走；切回后的下个 tick 自动对齐
  if (extracting.value || skeletonBusy.value || loading.value) return; // 本页自有操作自带刷新，不并发探测
  try {
    const res = await api.get<ReferenceListResponse>('/api/references');
    const latest = res.items.find((book) => book.id === referenceId.value);
    if (!latest) {
      stopPolling(); // 书被删：停轮询避免空转
      return;
    }
    const current = reference.value;
    // 比对含 extracting：他标签从空闲转抽取而计数未变时（如 LLM 长调用卡在单章），徽章也要数秒内跟上
    if (
      current &&
      latest.extractedCount === current.extractedCount &&
      latest.pendingItemCount === current.pendingItemCount &&
      latest.extracting === current.extracting
    )
      return;
    await loadQueue();
    syncPolling();
  } catch {
    // 轮询失败静默：下个间隔重试
  }
}

/** 全书骨骼提取：全书章节标题 + 开头片段 → 结构完整的骨骼条目进确认队列 */
async function extractSkeleton() {
  skeletonBusy.value = true;
  extractMessage.value = null;
  actionError.value = null;
  try {
    await api.post(`/api/references/${referenceId.value}/extract-skeleton`, {});
    extractMessage.value = '全书骨骼已提取，请在确认队列中处理。';
    await loadQueue();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    skeletonBusy.value = false;
  }
}

/** 一键仿写：基于已入库书骨骼生成全新设定/角色卡（走确认队列入库） */
async function adaptSkeleton(item: ExtractionItem) {
  if (item.materialId === null) return;
  skeletonBusy.value = true;
  extractMessage.value = null;
  actionError.value = null;
  try {
    const res = await api.post<{ created: number }>(`/api/references/${referenceId.value}/adapt-skeleton`, {
      materialId: item.materialId,
    });
    extractMessage.value = `仿写完成：已生成 ${res.created} 条原创设定/角色，请在确认队列中逐条处理。`;
    await loadQueue();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    skeletonBusy.value = false;
  }
}

watch(referenceId, load);
onMounted(load);
onUnmounted(stopPolling);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <RouterLink to="/references" class="muted small">← 返回拆书</RouterLink>
      <h1 v-if="reference">{{ reference.title }}</h1>
      <h1 v-else>拆书详情</h1>
      <p v-if="reference" class="page-sub">共 {{ reference.chapterCount }} 章 · 已抽取 {{ reference.extractedCount }} 章 · {{ reference.pendingItemCount }} 条待确认</p>
    </header>

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else-if="reference">
      <section class="panel">
        <div class="panel-head">
          <h2>章节抽取进度 <span v-if="reference.extracting" class="badge badge-ok">抽取中</span></h2>
          <button class="btn btn-primary" type="button" :disabled="extracting || reference.extractedCount === reference.chapterCount" @click="extractAll">
            {{ extracting ? '抽取中……' : reference.extractedCount === 0 ? '开始逐章抽取' : '继续抽取剩余章节' }}
          </button>
        </div>
        <div class="progress-track">
          <div class="progress-fill" :style="{ width: `${progressPercent}%` }"></div>
        </div>
        <p class="muted small">逐批并发抽取；超长章节自动截取前 4000 字进 prompt（素材集中前段是网文惯例）。</p>
        <p v-if="pendingChapterCount > 0" class="muted small">
          待抽取 {{ pendingChapterCount }} 章，预计输入约 {{ formatChars(pendingInputChars) }}字。
        </p>
        <p v-if="extractMessage" class="ok-text small">{{ extractMessage }}</p>
        <p v-if="actionError" class="error-text">{{ actionError }}</p>
        <div class="chapter-list">
          <span
            v-for="chapter in reference.chapters"
            :key="chapter.id"
            class="chapter-chip"
            :class="{ 'chapter-done': chapter.extractStatus === 'done' }"
            :title="`${chapter.title}（${chapter.charCount} 字）`"
          >
            {{ chapter.title }}
          </span>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>确认队列（{{ pendingItems.length }}）</h2>
          <div class="material-actions">
            <button
              class="btn"
              type="button"
              :disabled="skeletonBusy"
              title="全书均匀采样（最多 60 章）提炼结构骨架——超长书后半部分不丢失"
              @click="extractSkeleton"
            >
              {{ skeletonBusy ? '提取中……' : '提取全书骨骼' }}
            </button>
            <label class="checkbox-label">
              <input v-model="showArchived" type="checkbox" /> 显示已处理（{{ archivedItems.length }}）
            </label>
          </div>
        </div>
        <div v-if="pendingItems.length === 0 && !showArchived" class="empty muted">
          队列为空。点击「开始逐章抽取」抽取素材，或「提取全书骨骼」提炼整本书的结构骨架。
        </div>
        <div class="material-list">
          <ExtractionCard
            v-for="item in pendingItems"
            :key="item.id"
            :item="item"
            @changed="reloadQueue"
            @removed="reloadQueue"
          />
          <template v-if="showArchived">
            <ExtractionCard
              v-for="item in archivedItems"
              :key="`a-${item.id}`"
              :item="item"
              @changed="reloadQueue"
              @adapt="adaptSkeleton(item)"
            />
          </template>
        </div>
      </section>
    </template>
  </div>
</template>

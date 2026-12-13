<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import type { BulkAcceptResponse, ExtractRunResponse, ExtractTaskSummary, ExtractionItem, ExtractionListResponse, ReferenceDetail, ReferenceListResponse } from '../types';
import ExtractionCard from '../components/ExtractionCard.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';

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
/** 批量确认入库忙状态（issue #128） */
const bulkBusy = ref(false);
// D8 #74：批量通过复用全局异步确认对话框体系（与同页 ExtractionCard 一致）
const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();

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
  stopRunPolling(); // 切书即停旧任务的终态跟踪,避免 timer 以新 id 轮询旧书任务
  loading.value = true;
  loadError.value = null;
  try {
    await loadQueue();
    syncPolling();
    // 他处发起的抽取(切页返回/另一标签):任务在跑即恢复终态跟踪,收尾显示汇总
    if (reference.value?.extracting) void pollExtractRun();
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

/** 发起拆书任务（#124 后台化）：POST 202 立即返回，worker 服务端循环抽取（页面离开不中断）。
 * 本页 2s 轮询任务状态到终态：收尾刷新队列并显示汇总；失败章重发即续跑（已抽章不重抽） */
async function extractAll() {
  extracting.value = true;
  extractMessage.value = null;
  actionError.value = null;
  try {
    await api.post(`/api/references/${referenceId.value}/extract`, {});
    await pollExtractRun(); // 立即拉一次，随后定时轮询
  } catch (cause) {
    actionError.value = errorMessage(cause);
    extracting.value = false;
  }
}

/** 拆书任务状态轮询（发起页驱动；他处发起的进度由 #119 列表轮询的 extracting 字段跟上）。
 * 单次 GET 失败不断链：继续排下一次轮询直到终态或组件卸载 */
let runPollTimer: number | null = null;

function stopRunPolling() {
  if (runPollTimer !== null) {
    clearInterval(runPollTimer);
    runPollTimer = null;
  }
}

function summaryText(summary: ExtractTaskSummary): string {
  if (summary.stoppedReason === 'completed') return `全部章节抽取完成（${summary.processedChapters} 章），请在下方确认队列逐条处理。`;
  if (summary.stoppedReason === 'stopped') return `已停止：本次新抽取 ${summary.processedChapters} 章，已抽章节已落盘，再次点击继续抽取剩余章节。`;
  const first = summary.failedChapters[0];
  if (summary.errorMessage) return `抽取任务失败：${summary.errorMessage}`;
  return `有 ${summary.failedChapters.length} 章抽取失败已暂停${first ? `：${first.error}` : ''}（失败章节可再次点击重试）`;
}

async function pollExtractRun() {
  try {
    const res = await api.get<ExtractRunResponse>(`/api/references/${referenceId.value}/extract-run`);
    if (res.run && (res.run.status === 'running' || res.run.status === 'stopping')) {
      rescheduleRunPolling();
      return;
    }
    if (res.run?.summary) extractMessage.value = summaryText(res.run.summary);
    await reloadQueue();
    extracting.value = false;
    stopRunPolling();
  } catch {
    // 轮询失败静默：继续排下一次,网络恢复自动接上（组件卸载才停）
    rescheduleRunPolling();
  }
}

function rescheduleRunPolling() {
  stopRunPolling();
  runPollTimer = setInterval(() => void pollExtractRun(), 2000);
}

/** 停止拆书任务：running → stopping，worker 在批界优雅停（#124） */
async function stopExtract() {
  try {
    await api.post(`/api/references/${referenceId.value}/extract/stop`, {});
    extractMessage.value = '正在停止……当前批完成后收尾。';
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

/** 批量确认入库（issue #128）：一键入库全部待确认条目；ConfirmDialog（D8 体系，与同页卡片一致）先行告知
 * 数量与跳过语义——重名条目（与已有素材或同批重复）服务端跳过保持 pending，避免误点大批量入库难以撤回 */
async function acceptAllPending() {
  const count = pendingItems.value.length;
  if (count === 0) return;
  const ok = await confirmAction({
    title: '批量通过',
    message: `将一次性入库 ${count} 条待确认素材；与已有素材重名的条目（含同批重复）会跳过，仍留在队列逐条处理。`,
    confirmText: '全部通过',
  });
  if (!ok) return;
  bulkBusy.value = true;
  actionError.value = null;
  try {
    const res = await api.post<BulkAcceptResponse>(`/api/references/${referenceId.value}/extractions/accept-all`, {});
    extractMessage.value =
      res.conflicts.length > 0
        ? `批量入库 ${res.accepted} 条；${res.conflicts.length} 条与已有素材重名已跳过，请逐条处理。`
        : `批量入库 ${res.accepted} 条。`;
    await reloadQueue();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    bulkBusy.value = false;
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
onUnmounted(() => {
  stopPolling();
  stopRunPolling();
});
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
          <div class="material-actions">
            <button
              v-if="!reference.extracting"
              class="btn btn-primary"
              type="button"
              :disabled="reference.extractedCount === reference.chapterCount"
              @click="extractAll"
            >
              {{ reference.extractedCount === 0 ? '开始逐章抽取' : '继续抽取剩余章节' }}
            </button>
            <button v-else class="btn" type="button" @click="stopExtract">停止抽取</button>
          </div>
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
              :disabled="pendingItems.length === 0 || bulkBusy"
              title="一键入库全部待确认素材；与已有素材重名的条目会跳过，留待逐条处理"
              @click="acceptAllPending"
            >
              {{ bulkBusy ? '批量入库中……' : `全部通过（${pendingItems.length}）` }}
            </button>
            <button
              class="btn"
              type="button"
              :disabled="skeletonBusy"
              title="已抽取章用抽取条目、未抽取章按开头片段等距采样（上限 60 章）提炼结构骨架——条目覆盖全部已抽章，不丢后半部分"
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
    <ConfirmDialog
      :open="confirmState !== null"
      :title="confirmState?.title ?? ''"
      :message="confirmState?.message ?? ''"
      :confirm-text="confirmState?.confirmText"
      @confirm="settleConfirm(true)"
      @cancel="settleConfirm(false)"
    />
  </div>
</template>

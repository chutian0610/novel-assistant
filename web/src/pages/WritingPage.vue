<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import BookNav from '../components/BookNav.vue';
import { useBatchRun } from '../composables/useBatchRun';
import { useDirtyGuard } from '../composables/useDirtyGuard';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';
import { formatTime } from '../utils/format';

// D8 #74（F19）：原生 confirm/alert 换异步确认对话框
const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();
import type {
  Book,
  Chapter,
  ChapterDetail,
  ChapterListItem,
  ChapterListResponse,
  EchoSearchResponse,
  OutlineTree,
  PipelineRun,
} from '../types';
import {
  METRIC_KEY_LABELS,
  PIPELINE_STAGE_LABELS,
  PIPELINE_STATUS_LABELS,
  SNAPSHOT_SOURCE_LABELS,
} from '../types';

const route = useRoute();
const bookId = computed(() => Number(route.params.id));

const book = ref<Book | null>(null);
const outlineTree = ref<OutlineTree | null>(null);
const chapters = ref<ChapterListItem[]>([]);
const detail = ref<ChapterDetail | null>(null);
const selectedIdx = ref<number | null>(null);
/** 正文编辑缓冲：打开章节时装载，保存后与详情同步 */
const editorContent = ref('');
const editorEl = ref<HTMLTextAreaElement | null>(null);

// 呼应旧章（T21）：选中段/手输一句话 → 全书相似旧段 top-K → 点击切章定位
const echoQuery = ref('');
const echoResults = ref<EchoSearchResponse | null>(null);
const echoSearching = ref(false);
const echoError = ref<string | null>(null);

/** 用编辑器里选中的文本作为查询；无选中则取光标所在段落 */
function useSelectionAsQuery() {
  const editor = editorEl.value;
  if (!editor) return;
  const { selectionStart, selectionEnd, value } = editor;
  let picked = value.slice(selectionStart, selectionEnd).trim();
  if (picked === '') {
    // 无选中：取光标所在段（前后空行之间）
    const start = value.lastIndexOf('\n\n', Math.max(0, selectionStart - 1)) + 2;
    const nextBreak = value.indexOf('\n\n', selectionStart);
    picked = value.slice(start, nextBreak === -1 ? value.length : nextBreak).trim();
  }
  echoQuery.value = picked.slice(0, 2000);
}

async function searchEcho() {
  if (echoQuery.value.trim() === '' || echoSearching.value) return;
  echoSearching.value = true;
  echoError.value = null;
  try {
    echoResults.value = await api.post<EchoSearchResponse>(`/api/books/${bookId.value}/chapter-blocks/search`, {
      query: echoQuery.value,
      excludeIdx: selectedIdx.value ?? undefined,
    });
  } catch (cause) {
    echoResults.value = null;
    echoError.value = errorMessage(cause);
  } finally {
    echoSearching.value = false;
  }
}

const loading = ref(true);
const loadError = ref<string | null>(null);
const generateError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const saving = ref(false);

// 异步生成任务（#67）：本页只操心单章流；跑批仪表盘在 /batch（D3 拆双页）
const { batchRun, batchRunning, generating, progressText, startPolling, stopPolling, resume } = useBatchRun(bookId, async (run) => {
  await refreshList().catch(() => {});
  if (run.scope === 'batch') return; // 连跑收尾由 /batch 呈现汇总卡
  const summary = run.summary;
  if (!summary) return;
  if (summary.stopped.reason === 'none' && summary.completedIdx.length > 0) {
    await select(summary.completedIdx[summary.completedIdx.length - 1]!);
  } else {
    generateError.value = summary.stopped.message;
  }
});

/** 单章生成入口：只列已批准/锁定的章纲（章号 = 大纲树扁平序，与管线章号映射一致） */
const generatableChapters = computed(() => {
  const options: { value: number; label: string }[] = [];
  let ordinal = 0;
  for (const volume of outlineTree.value?.volumes ?? []) {
    for (const outline of volume.chapters) {
      ordinal += 1;
      if (outline.status === 'approved' || outline.status === 'locked') {
        options.push({
          value: ordinal,
          label: `${ordinal} · ${volume.title} / ${outline.title}${outline.status === 'locked' ? '（已锁定）' : ''}`,
        });
      }
    }
  }
  return options;
});
const newChapterIdx = ref<number | null>(null);

const detailRun = computed(() => detail.value?.run ?? null);
const editorDirty = computed(() => detail.value !== null && editorContent.value !== detail.value.chapter.content);

// D2 丢稿守卫（#68）：切章/echo 点击/路由离开三入口共用，dirty 时弹确认
const { visible: dirtyModalVisible, confirmLeave, settle: settleDirtyGuard } = useDirtyGuard(() => editorDirty.value);

async function refreshList() {
  chapters.value = (await api.get<ChapterListResponse>(`/api/books/${bookId.value}/chapters`)).items;
}

async function select(idx: number) {
  actionError.value = null;
  try {
    detail.value = await api.get<ChapterDetail>(`/api/books/${bookId.value}/chapters/${idx}`);
    selectedIdx.value = idx;
    editorContent.value = detail.value.chapter.content;
  } catch (cause) {
    detail.value = null;
    selectedIdx.value = null;
    actionError.value = errorMessage(cause);
  }
}

/**
 * 用户发起的切章（章节列表/echo 点击）：dirty 先过守卫，再由 select 覆盖缓冲即丢弃。
 * 程序内定位（生成/连跑完成后的跳转）不经此——入口已确认并 discard，无需二次询问。
 */
async function openChapter(idx: number) {
  if (await confirmLeave()) await select(idx);
}

/** 显式丢弃未保存修改：生成/连跑/回退等动作入口确认后调用，保证收尾定位跳转时 buffer 干净 */
function discardDirty() {
  if (detail.value !== null) editorContent.value = detail.value.chapter.content;
}

/** 单章生成（#67 异步任务）：与连跑同一套任务模型，进度「第 X 章 · draft（2/5）」 */
async function generate() {
  if (newChapterIdx.value === null || generating.value) return;
  // 完成后会定位到新章；dirty 先确认丢弃，避免收尾覆盖丢稿
  if (!(await confirmLeave())) return;
  discardDirty();
  generateError.value = null;
  try {
    await api.post<{ runId: number }>(
      `/api/books/${bookId.value}/chapters/${newChapterIdx.value}/generate`,
      {}
    );
    startPolling();
  } catch (cause) {
    generateError.value = errorMessage(cause);
    // 失败也已落盘（断点续跑的起点），刷新列表呈现运行状态
    await refreshList().catch(() => {});
  }
}

async function saveEdit() {
  if (detail.value === null || !editorDirty.value || saving.value) return;
  saving.value = true;
  actionError.value = null;
  try {
    const chapter = await api.patch<Chapter>(
      `/api/books/${bookId.value}/chapters/${detail.value.chapter.idx}`,
      { content: editorContent.value }
    );
    detail.value = { ...detail.value, chapter: { ...detail.value.chapter, ...chapter } };
    await refreshList();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    saving.value = false;
  }
}

async function revert(snapshotId: number) {
  if (detail.value === null) return;
  const snapshot = detail.value.snapshots.find((item) => item.id === snapshotId);
  const dirtyNote = editorDirty.value ? '未保存的修改将被丢弃。' : '';
  if (
    !(await confirmAction({
      title: '回退快照',
      message: `回退到「${snapshot ? SNAPSHOT_SOURCE_LABELS[snapshot.source] : '快照'}」（${formatTime(snapshot?.createdAt ?? '')}）？当前正文会成为一条新快照。${dirtyNote}`,
      danger: true,
      confirmText: '回退',
    }))
  ) {
    return;
  }
  discardDirty();
  actionError.value = null;
  try {
    await api.post(`/api/books/${bookId.value}/chapters/${detail.value.chapter.idx}/revert`, { snapshotId });
    await select(detail.value.chapter.idx);
    await refreshList();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

/** 事实回灌失败后的手动重灌（同章 auto 事实整章替换，幂等） */
async function resyncFacts() {
  if (detail.value === null) return;
  actionError.value = null;
  try {
    const result = await api.post<{ run: PipelineRun }>(
      `/api/books/${bookId.value}/chapters/${detail.value.chapter.idx}/extract`,
      {}
    );
    detail.value = { ...detail.value, run: result.run };
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

async function load() {
  const id = bookId.value;
  stopPolling(); // 换书/重载：先停旧轮询，防旧 interval 对新书端点空转
  if (!Number.isInteger(id) || id <= 0) {
    loadError.value = `非法的书 id：${route.params.id}`;
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = null;
  try {
    book.value = await api.get<Book>(`/api/books/${id}`);
    outlineTree.value = await api.get<OutlineTree>(`/api/books/${id}/outlines`);
    await refreshList();
    await resume(); // 页面刷新后恢复任务轮询（#67：连跑不因页面关闭/刷新而中断）
    // 选中章仍在则保留；否则按 ?chapter=N 定位（雷达标注页跳转入口），再退回第一已生成章
    const queryChapter = Number(route.query.chapter);
    if (selectedIdx.value === null && Number.isInteger(queryChapter) && queryChapter >= 1) {
      selectedIdx.value = queryChapter;
    }
    if (selectedIdx.value !== null && chapters.value.some((item) => item.idx === selectedIdx.value)) {
      await select(selectedIdx.value);
    } else {
      selectedIdx.value = null;
      detail.value = null;
      if (chapters.value.length > 0) await select(chapters.value[0]!.idx);
    }
    if (newChapterIdx.value === null && generatableChapters.value.length > 0) {
      newChapterIdx.value = generatableChapters.value[0]!.value;
    }
    // F41（D9 #75）：挂起命中句跳转——在编辑器里定位并选中该句
    const hit = typeof route.query.hit === 'string' ? route.query.hit : '';
    if (hit !== '' && detail.value !== null && editorEl.value !== null) {
      const start = editorContent.value.indexOf(hit);
      if (start >= 0) {
        editorEl.value.focus();
        editorEl.value.setSelectionRange(start, start + hit.length);
        const ratio = start / Math.max(editorContent.value.length, 1);
        editorEl.value.scrollTop = Math.max(ratio * editorEl.value.scrollHeight - editorEl.value.clientHeight / 2, 0);
      }
    }
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

// 离开/同组件换书先过 dirty 守卫；确认后 watch(bookId)→load 的 select 直接覆盖缓冲
onBeforeRouteLeave(confirmLeave);
onBeforeRouteUpdate(confirmLeave);
watch(bookId, load);
onMounted(load);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <RouterLink :to="`/books/${bookId}`" class="muted small">← 返回书详情</RouterLink>
      <h1>写作台<template v-if="book"> · {{ book.title }}</template></h1>
      <p class="page-sub">
        在这里逐章精修：选章、改稿、保存即出快照（可随时回退）。生成新章前需先在两级大纲批准章纲；
        生成需要几分钟且关页不停，批量连跑请到跑批页。检测指标会在侧栏随保存更新。
      </p>
    </header>

    <BookNav :book-id="bookId" />

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else>
      <template v-if="detail">
        <!-- 正文阅读 / 编辑 -->
        <section class="panel">
          <div class="panel-head">
            <h2>第{{ detail.chapter.idx }}章 {{ detail.chapter.title }}</h2>
            <span class="muted small">{{ editorContent.length }} 字<template v-if="editorDirty">（已保存 {{ detail.chapter.charCount }} 字）</template> · 更新于 {{ formatTime(detail.chapter.updatedAt) }}</span>
          </div>
          <p v-if="detailRun && detailRun.status === 'suspended'" class="error-text">
            本章已挂起（fix 重写轮次用尽或语义核查发现事实矛盾），需到
            <RouterLink :to="`/books/${bookId}/suspensions`">挂起队列</RouterLink>
            裁决后才能提交；管线未完成期间正文编辑被冻结。
          </p>
          <p v-else-if="detailRun && detailRun.status !== 'done'" class="error-text">
            生成管线未完成（{{ PIPELINE_STATUS_LABELS[detailRun.status] }}，阶段：{{ PIPELINE_STAGE_LABELS[detailRun.stage] }}）{{ detailRun.error ? `：${detailRun.error}` : '' }}。再次点「生成」会从断点续跑。
          </p>
          <p v-else-if="detailRun?.extractError" class="error-text">
            {{ detailRun.extractError }}（章节已提交，事实面板缺本章数据时事实库可能滞后）
            <button class="btn btn-ghost small" type="button" @click="resyncFacts">重新回灌</button>
          </p>
          <div class="writing-editor-grid">
            <textarea ref="editorEl" v-model="editorContent" class="input writing-editor" rows="16" spellcheck="false"></textarea>
            <aside v-if="detailRun?.detectionReport" class="writing-metrics">
              <h3 class="small muted">本章指标（检测闭环）</h3>
              <p class="writing-metric-score">
                AI 痕迹 <strong>{{ Math.round(detailRun.detectionReport.adjustedScore * 10) / 10 }}</strong><span class="muted small">/100</span>
                <span class="muted small">置信 {{ Math.round(detailRun.detectionReport.confidence * 100) }}%</span>
              </p>
              <ul class="writing-metric-list">
                <li
                  v-for="metric in detailRun.detectionReport.metrics"
                  :key="metric.key"
                  :class="{ 'metric-pass': metric.pass, 'metric-fail': !metric.pass && !metric.skipped, 'metric-skip': metric.skipped }"
                >
                  {{ METRIC_KEY_LABELS[metric.key] }}
                  <span class="muted small">{{ metric.skipped ? '样本不足' : metric.pass ? '达标' : '未达标' }}</span>
                </li>
              </ul>
            </aside>
          </div>
          <div class="writing-editor-foot">
            <span class="muted small">
              {{ editorDirty ? '有未保存修改' : '与已保存版本一致' }} · 保存会生成「人工编辑」快照，滚动摘要同步重算
            </span>
            <button class="btn btn-primary" type="button" :disabled="!editorDirty || saving" @click="saveEdit">
              {{ saving ? '保存中……' : '保存正文' }}
            </button>
          </div>
          <p v-if="actionError" class="error-text">{{ actionError }}</p>

          <!-- 呼应旧章（T21）：语义检索全书相似旧段 -->
          <div class="echo-panel">
            <div class="echo-panel-head">
              <strong class="small">呼应旧章</strong>
              <button class="btn btn-ghost small" type="button" @click="useSelectionAsQuery">用选中段</button>
            </div>
            <div class="echo-input-row">
              <input
                v-model="echoQuery"
                class="input"
                type="text"
                placeholder="输入一句话或点「用选中段」，搜全书相似旧段……"
                @keydown.enter="searchEcho"
              />
              <button class="btn" type="button" :disabled="echoSearching || echoQuery.trim() === ''" @click="searchEcho">
                {{ echoSearching ? '检索中……' : '检索' }}
              </button>
            </div>
            <p v-if="echoError" class="error-text small">{{ echoError }}</p>
            <ul v-else-if="echoResults && echoResults.items.length > 0" class="echo-results">
              <li v-for="(item, index) in echoResults.items" :key="`${item.idx}-${item.chunk}-${index}`">
                <button class="btn btn-ghost small echo-result-link" type="button" @click="openChapter(item.idx)">
                  第{{ item.idx }}章·块{{ item.chunk }}
                </button>
                <span class="muted small">{{ (item.similarity * 100).toFixed(0) }}%</span>
                <span class="muted small echo-excerpt">「{{ item.excerpt }}{{ item.excerpt.length >= 40 ? '……' : '' }}」</span>
              </li>
            </ul>
            <p v-else-if="echoResults" class="muted small">没有找到相似旧段（全书向量已扫完）。</p>
          </div>

          <p v-if="actionError" class="error-text">{{ actionError }}</p>
        </section>

        <!-- 版本快照 -->
        <section class="panel">
          <div class="panel-head">
            <h2>版本快照（{{ detail.snapshots.length }}）</h2>
            <span class="muted small">最新在前 · 回退会把当前正文存为新快照</span>
          </div>
          <div v-if="detail.snapshots.length === 0" class="empty muted">还没有快照。</div>
          <div v-else class="writing-list">
            <div v-for="snapshot in detail.snapshots" :key="snapshot.id" class="writing-row writing-row-static">
              <span class="chip chip-static">{{ SNAPSHOT_SOURCE_LABELS[snapshot.source] }}</span>
              <span class="muted small">{{ formatTime(snapshot.createdAt) }} · {{ snapshot.content.length }} 字</span>
              <span class="muted small snapshot-summary">{{ snapshot.summary }}</span>
              <button class="btn btn-ghost small" type="button" @click="revert(snapshot.id)">回退到此版</button>
            </div>
          </div>
        </section>
      </template>

      <!-- 单章生成入口 -->
      <section class="panel">
        <div class="panel-head">
          <h2>生成新章</h2>
          <div class="panel-head-actions">
            <RouterLink :to="`/books/${bookId}/batch`" class="btn btn-ghost small">跑批仪表盘</RouterLink>
            <RouterLink :to="`/books/${bookId}/packing`" class="btn btn-ghost small">注入视图预览</RouterLink>
          </div>
        </div>
        <div class="writing-generate">
          <select v-model.number="newChapterIdx" class="input select-input" :disabled="generatableChapters.length === 0">
            <option v-if="generatableChapters.length === 0" :value="null">没有可生成的章（需先批准章纲）</option>
            <option v-for="option in generatableChapters" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
          <button
            class="btn btn-primary"
            type="button"
            :disabled="generatableChapters.length === 0 || generating || batchRunning || newChapterIdx === null"
            @click="generate"
          >
            {{ generating && batchRun ? `正在生成 · ${progressText(batchRun)}……` : `生成第 ${newChapterIdx ?? '-'} 章` }}
          </button>
          <span class="muted small">单章走五阶段管线（多次模型调用，通常 1-3 分钟）；页面关闭后生成后台继续。</span>
          <RouterLink :to="`/books/${bookId}/suspensions`" class="btn btn-ghost small">挂起队列</RouterLink>
          <RouterLink :to="`/books/${bookId}/metrics`" class="btn btn-ghost small">检测报告</RouterLink>
        </div>
        <p v-if="generatableChapters.length === 0" class="empty muted">
          没有已批准的章纲。先到两级大纲页规划并批准章纲，再回来生成。
        </p>
        <p v-if="generateError" class="error-text">{{ generateError }}</p>
      <p v-if="batchRunning" class="panel batch-notice">
        连跑进行中：{{ batchRun ? progressText(batchRun) : '' }}……
        <RouterLink :to="`/books/${bookId}/batch`" class="btn btn-ghost small">到跑批仪表盘查看 →</RouterLink>
      </p>
      </section>

      <!-- 章节列表 -->
      <section class="panel">
        <div class="panel-head">
          <h2>章节（{{ chapters.length }}）</h2>
        </div>
        <div v-if="chapters.length === 0" class="empty muted">还没有生成过章节。</div>
        <div v-else class="writing-list">
          <button
            v-for="item in chapters"
            :key="item.idx"
            type="button"
            class="writing-row"
            :class="{ 'writing-row-active': item.idx === selectedIdx }"
            @click="openChapter(item.idx)"
          >
            <span class="writing-row-title">第{{ item.idx }}章 {{ item.title }}</span>
            <span class="muted small">{{ item.charCount }} 字 · {{ formatTime(item.updatedAt) }}</span>
            <span v-if="item.run" class="chip chip-static" :class="{ 'writing-chip-failed': item.run.status === 'failed' }">
              {{ PIPELINE_STATUS_LABELS[item.run.status] }} · {{ PIPELINE_STAGE_LABELS[item.run.stage] }}
            </span>
          </button>
        </div>
      </section>

    </template>

    <!-- D2 丢稿守卫（#68）：dirty 时切章/离开的确认模态 -->
    <div v-if="dirtyModalVisible" class="modal-overlay" @click.self="settleDirtyGuard(false)">
      <div class="modal-panel">
        <div class="panel-head">
          <h3>未保存的修改</h3>
          <button class="btn btn-ghost" type="button" @click="settleDirtyGuard(false)">关闭</button>
        </div>
        <p>当前章有未保存修改，离开将丢失。仍要离开吗？</p>
        <div class="modal-actions">
          <button class="btn" type="button" @click="settleDirtyGuard(false)">留在编辑器</button>
          <button class="btn btn-danger-ghost" type="button" @click="settleDirtyGuard(true)">放弃修改并离开</button>
        </div>
      </div>
    </div>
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
  </div>
</template>

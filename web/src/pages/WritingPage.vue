<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import { useDirtyGuard } from '../composables/useDirtyGuard';
import type {
  BatchResult,
  Book,
  Chapter,
  ChapterDetail,
  ChapterListItem,
  ChapterListResponse,
  EchoSearchResponse,
  GenerateResult,
  OutlineTree,
  PipelineRun,
  PipelineSettings,
  QueueItem,
  QueueResponse,
} from '../types';
import type { BatchStopReason } from '../types';
import {
  BATCH_STOP_REASON_LABELS,
  INTERVENTION_MODE_LABELS,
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
const generating = ref(false);
const saving = ref(false);

// 批量连跑（T13）：预设、队列视图与连跑结果
const pipelineSettings = ref<PipelineSettings | null>(null);
const queueItems = ref<QueueItem[]>([]);
const batchRunning = ref(false);
/** 连跑停止信息（reason 标签 + 服务端 message）；null = 本次未跑或已过时 */
const batchNotice = ref<{ reason: BatchStopReason; message: string } | null>(null);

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

function formatTime(raw: string): string {
  return raw.replace('T', ' ').slice(0, 16);
}

async function refreshList() {
  chapters.value = (await api.get<ChapterListResponse>(`/api/books/${bookId.value}/chapters`)).items;
}

async function refreshQueue() {
  queueItems.value = (await api.get<QueueResponse>(`/api/books/${bookId.value}/pipeline-queue`)).items;
}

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

/** 全自动连跑：从第一个未完成章连续生成至上限（挂起/失败即停，断点已落盘） */
async function runBatch() {
  if (batchRunning.value) return;
  // 完成后会定位到最后一章；dirty 先确认丢弃，避免收尾覆盖丢稿
  if (!(await confirmLeave())) return;
  discardDirty();
  batchRunning.value = true;
  generateError.value = null;
  try {
    const result = await api.post<BatchResult>(`/api/books/${bookId.value}/chapters/batch-generate`, {});
    batchNotice.value = {
      reason: result.stopped.reason,
      message: `${BATCH_STOP_REASON_LABELS[result.stopped.reason]}：${result.stopped.message}`,
    };
    await refreshList();
    await refreshQueue();
    const last = result.completed[result.completed.length - 1];
    if (last) await select(last.idx);
  } catch (cause) {
    generateError.value = errorMessage(cause);
    await Promise.allSettled([refreshList(), refreshQueue()]);
  } finally {
    batchRunning.value = false;
  }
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

async function generate() {
  if (newChapterIdx.value === null || generating.value) return;
  // 完成后会定位到新章；dirty 先确认丢弃，避免收尾覆盖丢稿
  if (!(await confirmLeave())) return;
  discardDirty();
  generating.value = true;
  generateError.value = null;
  try {
    const result = await api.post<GenerateResult>(
      `/api/books/${bookId.value}/chapters/${newChapterIdx.value}/generate`,
      {}
    );
    await Promise.all([refreshList(), refreshQueue()]);
    if (result.chapter) {
      await select(result.chapter.idx);
    } else {
      // 闸门未过（重写轮次用尽 / 语义冲突）：管线挂起，去挂起队列裁决
      generateError.value =
        '闸门未过，本章已挂起等待人工裁决（fix 重写轮次用尽或语义核查发现事实矛盾）。到挂起队列处理后可自动提交。';
    }
  } catch (cause) {
    generateError.value = errorMessage(cause);
    // 失败也已落盘（断点续跑的起点），刷新列表与队列呈现运行状态
    await Promise.allSettled([refreshList(), refreshQueue()]);
  } finally {
    generating.value = false;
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
  if (!window.confirm(`回退到「${snapshot ? SNAPSHOT_SOURCE_LABELS[snapshot.source] : '快照'}」（${formatTime(snapshot?.createdAt ?? '')}）？当前正文会成为一条新快照。${dirtyNote}`)) return;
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
    await refreshQueue();
    pipelineSettings.value = await api.get<PipelineSettings>('/api/settings/pipeline').catch(() => null);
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
        单章生成走 prepare→draft→commit 管线：前置校验须有已批准章纲，每阶段落盘，中断后从断点续跑、不重复调用模型；
        commit 单事务落盘正文、版本快照与滚动摘要。verify/fix 检测闭环在后续工单接入。
      </p>
    </header>

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else>
      <!-- 单章生成入口 -->
      <section class="panel">
        <div class="panel-head">
          <h2>生成新章</h2>
          <RouterLink :to="`/books/${bookId}/packing`" class="btn btn-ghost small">注入视图预览</RouterLink>
        </div>
        <div class="writing-generate">
          <select v-model.number="newChapterIdx" class="input select-input" :disabled="generatableChapters.length === 0">
            <option v-if="generatableChapters.length === 0" :value="null">没有可生成的章（需先批准章纲）</option>
            <option v-for="option in generatableChapters" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
          <button
            class="btn btn-primary"
            type="button"
            :disabled="generatableChapters.length === 0 || generating || newChapterIdx === null"
            @click="generate"
          >
            {{ generating ? `正在生成第 ${newChapterIdx} 章（prepare→draft→verify→fix→commit）……` : `生成第 ${newChapterIdx ?? '-'} 章` }}
          </button>
          <RouterLink :to="`/books/${bookId}/suspensions`" class="btn btn-ghost small">挂起队列</RouterLink>
          <RouterLink :to="`/books/${bookId}/metrics`" class="btn btn-ghost small">检测报告</RouterLink>
        </div>
        <p v-if="generatableChapters.length === 0" class="empty muted">
          没有已批准的章纲。先到两级大纲页规划并批准章纲，再回来生成。
        </p>
        <p v-if="generateError" class="error-text">{{ generateError }}</p>
      </section>

      <!-- 批量连跑 + 队列视图（T13） -->
      <section class="panel">
        <div class="panel-head">
          <h2>批量连跑（队列视图）</h2>
          <span v-if="pipelineSettings" class="muted small">
            预设：{{ INTERVENTION_MODE_LABELS[pipelineSettings.mode] }} · 连跑上限 {{ pipelineSettings.autoRunLimit }} 章
          </span>
        </div>
        <div class="writing-generate">
          <button
            class="btn btn-primary"
            type="button"
            :disabled="batchRunning || (pipelineSettings !== null && pipelineSettings.mode !== 'auto')"
            @click="runBatch"
          >
            {{ batchRunning ? '连跑中（逐章 prepare→draft→verify→fix→commit）……' : `连跑至多 ${pipelineSettings?.autoRunLimit ?? 5} 章` }}
          </button>
          <span class="muted small">
            从第一个未完成章连续生成；到达上限自动暂停待审，任一章挂起即阻塞后续（到挂起队列处理后恢复）。
            {{ pipelineSettings && pipelineSettings.mode !== 'auto' ? '当前为协作预设，连跑不可用——可在设置中切换。' : '' }}
          </span>
        </div>
        <p v-if="batchNotice" class="batch-notice" :class="{ 'error-text': batchNotice.reason === 'suspended' || batchNotice.reason === 'error' }">
          【{{ BATCH_STOP_REASON_LABELS[batchNotice.reason] }}】{{ batchNotice.message }}
        </p>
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
          <textarea ref="editorEl" v-model="editorContent" class="input writing-editor" rows="16" spellcheck="false"></textarea>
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
  </div>
</template>

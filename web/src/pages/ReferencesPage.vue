<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { api, errorMessage } from '../api';
import type { ReferenceBook, ReferenceListResponse, SplitPreviewResponse } from '../types';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';
import { formatTime } from '../utils/format';

// D8 #74（F19）：原生 confirm/alert 换异步确认对话框
const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();
const actionError = ref<string | null>(null);

const fileInput = ref<HTMLInputElement | null>(null);
const fileName = ref('');
const bookTitle = ref('');
const uploading = ref(false);
const uploadError = ref<string | null>(null);
// 分章规则与预览（#116）：txt 上传前先预览拆分效果，确认后再落库
const splitMode = ref<'default' | 'custom'>('default');
const titlePattern = ref('');
const previewing = ref(false);
const preview = ref<SplitPreviewResponse | null>(null);

const format = computed(() => {
  const name = fileName.value.toLowerCase();
  if (name === '') return '';
  return name.endsWith('.epub') ? 'epub' : 'txt';
});

const books = ref<ReferenceBook[]>([]);
const total = ref(0);
const loading = ref(true);
const loadError = ref<string | null>(null);

async function load() {
  loading.value = true;
  loadError.value = null;
  try {
    const res = await api.get<ReferenceListResponse>('/api/references');
    books.value = res.items;
    total.value = res.total;
    syncPolling();
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

// ---------- 他处变更轮询（#120）：拆书循环在浏览器前端驱动，另一标签页的抽取/删除本页无感知 ----------

let pollTimer: number | null = null;

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 任一书在抽（extracting）或未拆完（extractedCount < chapterCount）时维持轮询；全部终态即停 */
function syncPolling() {
  const active = books.value.some((book) => book.extracting || book.extractedCount < book.chapterCount);
  if (active && pollTimer === null) {
    pollTimer = setInterval(() => void pollTick(), 3000);
  } else if (!active) {
    stopPolling();
  }
}

async function pollTick() {
  if (document.hidden) return; // 页面不可见跳过请求，间隔照走；切回后的下个 tick 自动对齐
  try {
    const res = await api.get<ReferenceListResponse>('/api/references');
    // 按 id 配对的浅比对：长度或任一书的状态字段有变才落，避免无谓重渲染（列表可能重排，不能按 index 配对）
    const previous = new Map(books.value.map((book) => [book.id, book]));
    const changed =
      res.items.length !== books.value.length ||
      res.items.some((book) => {
        const current = previous.get(book.id);
        return (
          current === undefined ||
          current.extracting !== book.extracting ||
          current.extractedCount !== book.extractedCount ||
          current.pendingItemCount !== book.pendingItemCount
        );
      });
    if (!changed) return;
    books.value = res.items;
    total.value = res.total;
    syncPolling();
  } catch {
    // 轮询失败静默：下个间隔重试
  }
}

function onFileChange() {
  fileName.value = fileInput.value?.files?.[0]?.name ?? '';
  preview.value = null;
  uploadError.value = null;
}

// 换文件或改规则后，既有预览即失效
watch([splitMode, titlePattern], () => {
  preview.value = null;
});

async function previewSplit() {
  const file = fileInput.value?.files?.[0];
  if (!file) {
    uploadError.value = '请选择 txt 或 epub 文件';
    return;
  }
  if (format.value !== 'txt') {
    uploadError.value = '分章预览仅支持 txt（epub 按 spine 结构分章，直接上传即可）';
    return;
  }
  const pattern = titlePattern.value.trim();
  if (splitMode.value === 'custom' && pattern === '') {
    uploadError.value = '请填写自定义正则';
    return;
  }
  const params = new URLSearchParams({ format: 'txt' });
  if (splitMode.value === 'custom') params.set('titlePattern', pattern);
  previewing.value = true;
  uploadError.value = null;
  try {
    preview.value = await api.postRaw<SplitPreviewResponse>(
      `/api/references/preview?${params.toString()}`,
      file,
      'text/plain; charset=utf-8'
    );
  } catch (cause) {
    preview.value = null;
    uploadError.value = errorMessage(cause);
  } finally {
    previewing.value = false;
  }
}

async function upload() {
  const file = fileInput.value?.files?.[0];
  if (!file) {
    uploadError.value = '请选择 txt 或 epub 文件';
    return;
  }
  const uploadFormat = format.value === '' ? 'txt' : format.value;
  const title = bookTitle.value.trim();
  if (uploadFormat === 'txt' && title === '') {
    uploadError.value = 'txt 上传需要填写书名（epub 会自动读取元数据书名）';
    return;
  }
  const params = new URLSearchParams({ format: uploadFormat });
  if (title !== '') params.set('title', title);
  if (uploadFormat === 'txt') {
    // 统一守卫口径：任何规则下都必须先预览（与按钮 disabled 一致），防止口径漂移产生不可达分支
    if (!preview.value) {
      uploadError.value = '请先预览分章结果，确认后再上传';
      return;
    }
    if (splitMode.value === 'custom') {
      const pattern = titlePattern.value.trim();
      if (pattern === '') {
        uploadError.value = '请填写自定义正则';
        return;
      }
      params.set('titlePattern', pattern);
    }
  }
  uploading.value = true;
  uploadError.value = null;
  try {
    await api.postRaw(
      `/api/references?${params.toString()}`,
      file,
      uploadFormat === 'epub' ? 'application/epub+zip' : 'text/plain; charset=utf-8'
    );
    bookTitle.value = '';
    if (fileInput.value) fileInput.value.value = '';
    fileName.value = '';
    splitMode.value = 'default';
    titlePattern.value = '';
    preview.value = null;
    await load();
  } catch (cause) {
    uploadError.value = errorMessage(cause);
  } finally {
    uploading.value = false;
  }
}

async function remove(book: ReferenceBook) {
  if (!(await confirmAction({ title: '删除参考书', message: `删除参考书「${book.title}」？章节与未处理的抽取条目一并删除，已入库素材不受影响。`, danger: true, confirmText: '删除' }))) return;
  try {
    await api.delete(`/api/references/${book.id}`);
    await load();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

onMounted(load);
onUnmounted(stopPolling);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <h1>拆书</h1>
      <p v-if="actionError" class="error-text">{{ actionError }}</p>
      <p class="page-sub">上传 txt/epub 参考小说，自动分章后由 AI 逐章抽取四类素材，逐条确认后带溯源入素材库。</p>
    </header>

    <section class="panel">
      <div class="panel-head">
        <h2>上传参考书</h2>
      </div>
      <div class="filter-bar">
        <input ref="fileInput" class="input upload-file" type="file" accept=".txt,.epub" aria-label="选择参考书文件" @change="onFileChange" />
        <input
          v-model="bookTitle"
          class="input filter-search"
          type="text"
          placeholder="书名（txt 必填，epub 可留空自动读取）"
        />
      </div>
      <div v-if="format === 'txt'" class="filter-bar split-rule-bar">
        <label class="muted small"><input v-model="splitMode" type="radio" value="default" /> 默认规则</label>
        <label class="muted small"><input v-model="splitMode" type="radio" value="custom" /> 自定义正则</label>
        <input
          v-if="splitMode === 'custom'"
          v-model="titlePattern"
          class="input filter-search"
          type="text"
          placeholder="自定义正则，如 ^【.+】$（整行匹配，命中行即章题，不区分大小写）"
          aria-label="自定义分章正则"
        />
        <span v-else class="muted small">默认识别「第 X 章/节/卷/回/集」「序章/楔子」等标题行</span>
      </div>
      <div class="filter-bar">
        <button v-if="format === 'txt'" class="btn" type="button" :disabled="previewing" @click="previewSplit">
          {{ previewing ? '解析中……' : '预览分章' }}
        </button>
        <button
          class="btn btn-primary"
          type="button"
          :disabled="uploading || (format === 'txt' && !preview)"
          @click="upload"
        >
          {{ uploading ? '上传解析中……' : format === 'txt' ? '确认上传' : '上传并分章' }}
        </button>
        <span v-if="format === 'txt' && !preview && !uploadError" class="muted small">上传前请先预览分章结果</span>
      </div>
      <p v-if="uploadError" class="error-text">{{ uploadError }}</p>
      <div v-if="preview" class="split-preview">
        <div class="split-preview-head">
          <template v-if="preview.mode === 'whole'">
            <span class="error-text">未识别到章节标记，整本将作为「全文」入库——可改用自定义正则后重新预览。</span>
          </template>
          <template v-else>
            <span>识别到 {{ preview.chapterCount }} 章，共 {{ preview.totalChars }} 字</span>
          </template>
          <span v-if="preview.truncated" class="muted small">章节过多，仅展示前 500 章</span>
        </div>
        <ul class="split-preview-list">
          <li v-for="(chapter, index) in preview.chapters" :key="index" class="split-preview-item">
            <span class="split-preview-title">{{ chapter.title }}</span>
            <span class="muted small">{{ chapter.chars }} 字</span>
            <span class="muted small split-preview-snippet">{{ chapter.preview }}</span>
          </li>
        </ul>
      </div>
    </section>

    <section class="panel">
      <div class="filter-bar">
        <span class="muted small">共 {{ total }} 本参考书</span>
      </div>
      <div v-if="loading && books.length === 0" class="muted">加载中……</div>
      <div v-else-if="loadError" class="error-text">{{ loadError }}</div>
      <div v-else-if="books.length === 0" class="empty muted">还没有参考书，上传一本 txt/epub 开始拆书。</div>
      <div v-else class="material-list">
        <article v-for="book in books" :key="book.id" class="material-card">
          <div class="material-head">
            <span class="badge badge-type">{{ book.format.toUpperCase() }}</span>
            <h3 class="material-title">{{ book.title }}</h3>
            <div class="material-actions">
              <RouterLink :to="`/references/${book.id}`" class="btn btn-ghost">打开</RouterLink>
              <button class="btn btn-danger-ghost" type="button" @click="remove(book)">删除</button>
            </div>
          </div>
          <div class="material-foot">
            <span class="muted small">共 {{ book.chapterCount }} 章</span>
            <span class="muted small">已抽取 {{ book.extractedCount }}/{{ book.chapterCount }} 章</span>
            <span v-if="book.extracting" class="badge badge-ok">抽取中</span>
            <span v-if="book.pendingItemCount > 0" class="chip chip-static accent-chip">{{ book.pendingItemCount }} 条待确认</span>
            <span class="muted small foot-time">上传于 {{ formatTime(book.createdAt) }}</span>
          </div>
        </article>
      </div>
    </section>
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

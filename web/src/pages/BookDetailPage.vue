<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import BookNav from '../components/BookNav.vue';
import type { Book, BookMaterialItem, BookMaterialListResponse, ChapterOutline, OutlineTree, Volume } from '../types';
import BookEditor from '../components/BookEditor.vue';
import MaterialPicker from '../components/MaterialPicker.vue';
import MaterialRecommendPicker from '../components/MaterialRecommendPicker.vue';
import OverrideEditor from '../components/OverrideEditor.vue';
import BookMaterialCard from '../components/BookMaterialCard.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';

// D8 #74（F19）：原生 confirm 换异步确认对话框
const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();

const route = useRoute();
const bookId = computed(() => Number(route.params.id));

const book = ref<Book | null>(null);
const items = ref<BookMaterialItem[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);

const editorVisible = ref(false);
const pickerVisible = ref(false);
const recommendVisible = ref(false);
const overriding = ref<BookMaterialItem | null>(null);

// 全书/分卷导出（T14）：格式 + 范围（全书或指定卷）
const outlineTreeData = ref<OutlineTree | null>(null);
const exportScope = ref<string>('all');
const exporting = ref(false);
const exportError = ref<string | null>(null);
const exportOk = ref<string | null>(null);

const volumes = computed<(Volume & { chapters: ChapterOutline[] })[]>(() => outlineTreeData.value?.volumes ?? []);
const volumeById = computed(() => new Map(volumes.value.map((volume) => [volume.id, volume])));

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
    items.value = (await api.get<BookMaterialListResponse>(`/api/books/${id}/materials`)).items;
    outlineTreeData.value = await api.get<OutlineTree>(`/api/books/${id}/outlines`);
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

async function addMaterial(id: number) {
  actionError.value = null;
  try {
    await api.post(`/api/books/${bookId.value}/materials`, { materialId: id });
    pickerVisible.value = false;
    await load();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

/** 导出为 txt/markdown 并触发浏览器下载（文件名含书名与范围） */
async function exportBook(format: 'txt' | 'markdown') {
  if (exporting.value) return;
  exporting.value = true;
  exportError.value = null;
  exportOk.value = null;
  try {
    const volumeId = exportScope.value === 'all' ? null : Number(exportScope.value);
    const scope = volumeId === null ? '' : `&volumeId=${volumeId}`;
    const body = await api.getText(`/api/books/${bookId.value}/export?format=${format}${scope}`);
    const suffix = volumeId === null ? '' : `·${volumeById.value.get(volumeId)?.title ?? volumeId}`;
    const filename = `${book.value?.title ?? '导出'}${suffix}.${format === 'txt' ? 'txt' : 'md'}`;
    const url = URL.createObjectURL(new Blob([body], { type: format === 'txt' ? 'text/plain' : 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    // 未落稿章不进导出文件：按大纲树位置数与已落稿章数差值提示缺章
    const totalPositions = volumes.value.reduce((sum, volume) => sum + volume.chapters.length, 0);
    const generated = (await api.get<BookMaterialListResponse & { items: unknown }>(`/api/books/${bookId.value}/chapters`)) as unknown as { items: unknown[] };
    const skipped = totalPositions - generated.items.length;
    exportOk.value = `已导出 ${filename}${skipped > 0 ? `（已跳过 ${skipped} 个未落稿章）` : ''}`;
  } catch (cause) {
    exportError.value = errorMessage(cause);
  } finally {
    exporting.value = false;
  }
}

async function removeReference(item: BookMaterialItem) {
  if (!(await confirmAction({ title: '移除书内引用', message: `移除「${item.effective.title}」的书内引用？全局素材库不受影响。`, confirmText: '移除' }))) return;
  actionError.value = null;
  try {
    await api.delete(`/api/books/${bookId.value}/materials/${item.materialId}`);
    await load();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  }
}

// 同组件路由复用（/books/1 → /books/2）时重载
watch(bookId, load);
onMounted(load);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <RouterLink to="/books" class="muted small">← 返回书架</RouterLink>
      <h1 v-if="book">{{ book.title }}</h1>
      <h1 v-else>书详情</h1>
      <p v-if="book" class="page-sub">书内素材是全局库的引用子集：可覆写字段（不回写全局库），移除引用不删除素材。</p>
    </header>

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else-if="book">
      <section class="panel">
        <div class="panel-head">
          <h2>书契约</h2>
          <div class="outline-actions">
            <BookNav :book-id="book.id" />
            <button class="btn" type="button" @click="editorVisible = true">编辑书契约</button>
          </div>
          <div class="export-bar">
            <select v-model="exportScope" class="select export-scope">
              <option value="all">全书</option>
              <option v-for="volume in volumes" :key="volume.id" :value="String(volume.id)">{{ volume.title }}</option>
            </select>
            <button class="btn" type="button" :disabled="exporting" @click="exportBook('txt')">导出 TXT</button>
            <button class="btn" type="button" :disabled="exporting" @click="exportBook('markdown')">导出 Markdown</button>
            <span v-if="exportOk" class="ok-text small">{{ exportOk }}</span>
            <span v-if="exportError" class="error-text small">{{ exportError }}</span>
          </div>
        </div>
        <div class="contract-grid">
          <div class="contract-item">
            <span class="contract-label muted small">题材</span>
            <span>{{ book.genre || '—' }}</span>
          </div>
          <div class="contract-item">
            <span class="contract-label muted small">基调</span>
            <span>{{ book.tone || '—' }}</span>
          </div>
          <div class="contract-item contract-wide">
            <span class="contract-label muted small">承诺</span>
            <span class="contract-promise">{{ book.promise || '—' }}</span>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>书内素材（{{ items.length }}）</h2>
          <div class="material-actions">
            <button class="btn btn-primary" type="button" @click="pickerVisible = true">从素材库引用</button>
            <button
              class="btn"
              type="button"
              title="按书契约从素材库语义检索相关素材，勾选批量引用"
              @click="recommendVisible = true"
            >
              AI 推荐素材
            </button>
          </div>
        </div>
        <p v-if="actionError" class="error-text">{{ actionError }}</p>
        <div v-if="items.length === 0" class="empty muted">
          还没有引用素材。从全局素材库挑选设定卡/桥段/文风样本/书骨骼，构成本书的素材子集。
        </div>
        <div v-else class="material-list">
          <BookMaterialCard
            v-for="item in items"
            :key="item.materialId"
            :item="item"
            @override="overriding = item"
            @remove="removeReference(item)"
          />
        </div>
      </section>
    </template>

    <BookEditor v-if="editorVisible && book" :book="book" @saved="editorVisible = false; load()" @cancel="editorVisible = false" />
    <MaterialPicker
      v-if="pickerVisible"
      :excluded-ids="items.map((item) => item.materialId)"
      @add="addMaterial($event.id)"
      @close="pickerVisible = false"
    />
    <MaterialRecommendPicker
      v-if="recommendVisible"
      :book-id="bookId"
      @adopted="recommendVisible = false; load()"
      @close="recommendVisible = false"
    />
    <OverrideEditor
      v-if="overriding"
      :book-id="bookId"
      :item="overriding"
      @saved="overriding = null; load()"
      @cancel="overriding = null"
    />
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

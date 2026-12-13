<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, errorMessage } from '../api';
import type { BatchReferenceResponse, MaterialRecommendation, MaterialRecommendResponse } from '../types';
import { useModal } from '../composables/useModal';

// D8 #74（F32）：Esc 关闭 + 初始焦点 + Tab 圈禁（组件由父级 v-if 控制，挂载即打开）
const panel = ref<HTMLElement | null>(null);
const { focusInitial } = useModal(ref(true), panel, () => emit('close'));
onMounted(focusInitial);

const props = defineProps<{ bookId: number }>();
const emit = defineEmits<{ adopted: []; close: [] }>();

const recommendations = ref<MaterialRecommendation[]>([]);
const vectorPathUsed = ref(true);
const selected = ref<Set<number>>(new Set());
const loading = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const adopting = ref(false);

const selectedCount = computed(() => selected.value.size);

function toggle(materialId: number) {
  const next = new Set(selected.value);
  if (next.has(materialId)) next.delete(materialId);
  else next.add(materialId);
  selected.value = next;
}

onMounted(async () => {
  try {
    const res = await api.get<MaterialRecommendResponse>(`/api/books/${props.bookId}/material-recommendations`);
    recommendations.value = res.recommendations;
    vectorPathUsed.value = res.vectorPathUsed;
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
});

/** 批量采纳：成功后逐条静默跳过已引用/缺失（响应计数仅在出错或全跳时提示） */
async function adopt() {
  if (selected.value.size === 0) return;
  adopting.value = true;
  actionError.value = null;
  try {
    const res = await api.post<BatchReferenceResponse>(`/api/books/${props.bookId}/materials/batch`, {
      materialIds: [...selected.value],
    });
    if (res.added.length === 0) {
      actionError.value = `没有新增引用（已引用 ${res.skippedExisting.length} 条，失效 ${res.missing.length} 条）`;
      return;
    }
    emit('adopted');
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    adopting.value = false;
  }
}
</script>

<template>
  <div class="modal-overlay" @click.self="emit('close')">
    <div ref="panel" class="modal-panel">
      <div class="panel-head">
        <h3>AI 推荐素材</h3>
        <button class="btn btn-ghost" type="button" @click="emit('close')">关闭</button>
      </div>
      <p class="muted small">按书契约从素材库检索的相关素材；勾选后一键引用进本书。已引用的素材不会出现。</p>
      <p v-if="!vectorPathUsed" class="muted small">未配置 embed 路由，当前仅按关键词匹配（配置后为语义+关键词双路融合）。</p>

      <p v-if="loading" class="muted">检索中……</p>
      <p v-else-if="loadError" class="error-text">{{ loadError }}</p>
      <p v-else-if="recommendations.length === 0" class="empty muted">
        没有找到相关素材。书契约（题材/基调/承诺）填得越具体，推荐越准；也可以先拆书或手动建素材。
      </p>
      <ul v-else class="recommend-list">
        <li v-for="item in recommendations" :key="item.materialId">
          <label class="checkbox-label">
            <input type="checkbox" :checked="selected.has(item.materialId)" @change="toggle(item.materialId)" />
            <span class="recommend-title">{{ item.rank }}. 【{{ item.typeLabel }}】{{ item.title }}</span>
          </label>
          <p class="muted small recommend-content">
            {{ item.content.slice(0, 120) }}{{ item.content.length > 120 ? '……' : '' }}
            <template v-if="item.source.book.trim() !== ''">（出处：{{ item.source.book }} {{ item.source.chapter }}）</template>
          </p>
        </li>
      </ul>

      <p v-if="actionError" class="error-text">{{ actionError }}</p>
      <div class="form-actions">
        <button
          class="btn btn-primary"
          type="button"
          :disabled="selectedCount === 0 || adopting"
          @click="adopt"
        >
          {{ adopting ? '采纳中……' : `采纳（${selectedCount}）` }}
        </button>
        <button class="btn btn-ghost" type="button" @click="emit('close')">取消</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.recommend-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 320px;
  overflow-y: auto;
}
.recommend-title {
  font-weight: 600;
}
.recommend-content {
  margin: 2px 0 10px 24px;
}
</style>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api, errorMessage } from '../api';
import type { VolumeProposal, VolumeProposalResult } from '../types';
import { useModal } from '../composables/useModal';

// D8 #74（F32）：Esc 关闭 + 初始焦点 + Tab 圈禁（组件由父级 v-if 控制，挂载即打开）
const panel = ref<HTMLElement | null>(null);
const { focusInitial } = useModal(ref(true), panel, () => emit('close'));
onMounted(focusInitial);

const props = defineProps<{ bookId: number; useRefSkeleton: boolean }>();
const emit = defineEmits<{ adopted: []; close: [] }>();

// 两段式（issue #143）：先填附加要求点「生成」，而非挂载即生成——hint 必须有机会影响产出
const phase = ref<'input' | 'loading' | 'result'>('input');
const hint = ref('');
// 卷定位（issue #147）：大结局卷收束主线回收伏笔，AI 按此调整叙事弧线
const isFinal = ref(false);
const options = ref<VolumeProposal[]>([]);
const selected = ref<number | null>(null);
const loadError = ref<string | null>(null);
const adopting = ref(false);

async function generate() {
  phase.value = 'loading';
  loadError.value = null;
  try {
    const res = await api.post<VolumeProposalResult>(`/api/books/${props.bookId}/outlines/volume-proposals`, {
      useRefSkeleton: props.useRefSkeleton,
      isFinal: isFinal.value,
      ...(hint.value.trim() !== '' ? { hint: hint.value.trim() } : {}),
    });
    options.value = res.options;
    selected.value = null;
    phase.value = 'result';
  } catch (cause) {
    loadError.value = errorMessage(cause);
    phase.value = 'input'; // 失败回输入段：改要求或换参照开关后可再试
  }
}

/** 重新生成：回输入段（hint 保留可改） */
function regenerate() {
  phase.value = 'input';
}

/** 采纳选定方案：走普通建卷接口（title+summary；建议章数仅展示不落库） */
async function adopt() {
  const proposal = options.value.find((option) => option.index === selected.value);
  if (!proposal) return;
  adopting.value = true;
  loadError.value = null;
  try {
    await api.post(`/api/books/${props.bookId}/outlines/volumes`, { title: proposal.title, summary: proposal.summary });
    emit('adopted');
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    adopting.value = false;
  }
}
</script>

<template>
  <div class="modal-overlay" @click.self="emit('close')">
    <div ref="panel" class="modal-panel">
      <div class="panel-head">
        <h3>AI 生成卷纲</h3>
        <button class="btn btn-ghost" type="button" @click="emit('close')">关闭</button>
      </div>

      <template v-if="phase !== 'result'">
        <p class="muted small">将{{ props.useRefSkeleton ? '参照本书引用的书骨骼' : '不参照书骨骼' }}，基于书契约提出 3 个新卷方案。</p>
        <label class="checkbox-label" title="收束主线冲突、回收核心伏笔、推向最高潮，卷末不留续读钩子">
          <input v-model="isFinal" type="checkbox" :disabled="phase === 'loading'" /> 这是大结局卷
        </label>
        <label class="editor-label">对卷方向的附加要求（可选）
          <textarea v-model="hint" class="input" rows="2" :disabled="phase === 'loading'" placeholder="如：这一卷要引入新的反派势力，卷末留大钩子"></textarea>
        </label>
        <p v-if="loadError" class="error-text">{{ loadError }}</p>
        <div class="form-actions">
          <button class="btn btn-primary" type="button" :disabled="phase === 'loading'" @click="generate">
            {{ phase === 'loading' ? '生成中……' : '生成方案' }}
          </button>
          <button class="btn btn-ghost" type="button" @click="emit('close')">取消</button>
        </div>
      </template>

      <template v-else>
        <ul class="proposal-list">
          <li v-for="proposal in options" :key="proposal.index">
            <label class="checkbox-label">
              <input v-model="selected" type="radio" :value="proposal.index" :name="`proposal-${proposal.index}`" />
              <span class="proposal-title">{{ proposal.title }}（建议约 {{ proposal.chapterCount }} 章）</span>
            </label>
            <p class="muted small proposal-summary">{{ proposal.summary }}</p>
          </li>
        </ul>

        <div class="form-actions">
          <button class="btn btn-primary" type="button" :disabled="selected === null || adopting" @click="adopt">
            {{ adopting ? '建卷中……' : '采纳建卷' }}
          </button>
          <button class="btn" type="button" @click="regenerate">重新生成</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.proposal-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 320px;
  overflow-y: auto;
}
.proposal-title {
  font-weight: 600;
}
.proposal-summary {
  margin: 2px 0 10px 24px;
}
</style>

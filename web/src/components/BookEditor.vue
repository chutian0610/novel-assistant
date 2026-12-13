<script setup lang="ts">
import { onMounted, computed, reactive, ref } from 'vue';
import { api, errorMessage } from '../api';
import type { Book, ContractDraftResponse } from '../types';
import { useModal } from '../composables/useModal';

// D8 #74（F32）：Esc 关闭 + 初始焦点 + Tab 圈禁（组件由父级 v-if 控制，挂载即打开）
const panel = ref<HTMLElement | null>(null);
const { focusInitial } = useModal(ref(true), panel, () => emit('cancel'));
onMounted(focusInitial);

const props = defineProps<{ book: Book | null }>();
const emit = defineEmits<{ saved: []; cancel: [] }>();

const isEdit = computed(() => props.book !== null);

const form = reactive({
  title: props.book?.title ?? '',
  genre: props.book?.genre ?? '',
  tone: props.book?.tone ?? '',
  promise: props.book?.promise ?? '',
  /** 全书卷规划（#153）：规划卷数（空 = 未规划）与主线弧文本 */
  plannedVolumes: props.book?.plannedVolumes != null ? String(props.book.plannedVolumes) : '',
  arcPlan: props.book?.arcPlan ?? '',
  /** 目标章长（#169）：单章篇幅约定（空 = 默认 3000） */
  targetChapterLength: props.book?.targetChapterLength != null ? String(props.book.targetChapterLength) : '',
});

const saving = ref(false);
const error = ref<string | null>(null);

// 契约 AI 起草（issue #135）：仅新建态；idea 不落库，草案填入表单可改可弃
const idea = ref('');
const drafting = ref(false);

async function draftContract() {
  if (idea.value.trim() === '') {
    error.value = '请先填写一句话核心想法';
    return;
  }
  drafting.value = true;
  error.value = null;
  try {
    const draft = await api.post<ContractDraftResponse>('/api/books/contract-draft', {
      idea: idea.value,
      title: form.title,
      genre: form.genre,
    });
    form.genre = draft.genre;
    form.tone = draft.tone;
    form.promise = draft.promise;
    form.targetChapterLength = draft.targetChapterLength != null ? String(draft.targetChapterLength) : '';
  } catch (cause) {
    error.value = errorMessage(cause);
  } finally {
    drafting.value = false;
  }
}

async function submit() {
  if (form.title.trim() === '') {
    error.value = '请填写书名';
    return;
  }
  saving.value = true;
  error.value = null;
  // 规划卷数输入框 type=number：v-model 赋值数字（用户触碰后）或字符串（初始化）——统一转字符串再判空
  const rawPlanned = typeof form.plannedVolumes === 'number' ? String(form.plannedVolumes) : form.plannedVolumes;
  const plannedVolumes = rawPlanned === null || rawPlanned.trim() === '' ? null : Number(rawPlanned);
  // 目标章长同口径：type=number 的 v-model 赋值数字或字符串，统一规范化（#155 前车之鉴）
  const rawTarget = typeof form.targetChapterLength === 'number' ? String(form.targetChapterLength) : form.targetChapterLength;
  const targetChapterLength = rawTarget === null || rawTarget.trim() === '' ? null : Number(rawTarget);
  const body = {
    title: form.title,
    genre: form.genre.trim(),
    tone: form.tone.trim(),
    promise: form.promise.trim(),
    plannedVolumes,
    arcPlan: form.arcPlan.trim(),
    targetChapterLength,
  };
  try {
    if (isEdit.value && props.book) {
      await api.patch(`/api/books/${props.book.id}`, body);
    } else {
      await api.post('/api/books', body);
    }
    emit('saved');
  } catch (cause) {
    error.value = errorMessage(cause);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="modal-overlay" @click.self="emit('cancel')">
    <div ref="panel" class="modal-panel">
      <div class="panel-head">
        <h3>{{ isEdit ? '编辑书契约' : '新建书' }}</h3>
        <button class="btn btn-ghost" type="button" @click="emit('cancel')">关闭</button>
      </div>

      <form class="editor-form" @submit.prevent="submit">
        <label class="editor-label">书名
          <input v-model="form.title" class="input" type="text" placeholder="书名" />
        </label>

        <template v-if="!isEdit">
          <label class="editor-label">一句话核心想法（AI 起草用，不落库）
            <textarea v-model="idea" class="input" rows="2" placeholder="如：重生回到被灭门前，靠前世记忆步步为营复仇"></textarea>
          </label>
          <div class="form-actions">
            <button
              class="btn"
              type="button"
              :disabled="drafting"
              title="按书名与核心想法起草题材/基调/承诺，填入下方表单可修改"
              @click="draftContract"
            >
              {{ drafting ? '起草中……' : 'AI 起草契约' }}
            </button>
          </div>
        </template>

        <div class="form-grid">
          <label class="editor-label">题材
            <input v-model="form.genre" class="input" type="text" placeholder="如：东方玄幻 / 都市异能" />
          </label>
          <label class="editor-label">基调
            <input v-model="form.tone" class="input" type="text" placeholder="如：热血爽文 / 冷峻写实" />
          </label>
        </div>

        <label class="editor-label">承诺
          <textarea v-model="form.promise" class="input" rows="3" placeholder="对读者的核心承诺，如：主角稳步升级，无虐主，伏笔必回收"></textarea>
        </label>

        <div class="form-grid">
          <label class="editor-label">规划卷数（可选）
            <input v-model="form.plannedVolumes" class="input" type="number" min="1" placeholder="如：5（留空 = 未规划）" />
          </label>
        </div>
        <label class="editor-label">目标章长（可选）
          <input v-model="form.targetChapterLength" class="input" type="number" min="300" max="20000" placeholder="如：3000（留空 = 默认 3000；超出的章节会先被自动压缩）" />
        </label>
        <label class="editor-label">主线弧（可选）
          <textarea v-model="form.arcPlan" class="input" rows="2" placeholder="贯穿全书的主线冲突与收束思路；生成卷纲/铺排章纲时会作为全书坐标注入"></textarea>
        </label>

        <p v-if="error" class="error-text">{{ error }}</p>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit" :disabled="saving">{{ saving ? '保存中……' : '保存' }}</button>
          <button class="btn btn-ghost" type="button" @click="emit('cancel')">取消</button>
        </div>
      </form>
    </div>
  </div>
</template>

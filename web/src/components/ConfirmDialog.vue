<script setup lang="ts">
import { ref, toRef, watch } from 'vue';
import { useModal } from '../composables/useModal';

const props = defineProps<{
  open: boolean;
  title: string;
  message: string;
  danger?: boolean;
  details?: string[];
  confirmText?: string;
}>();

const emit = defineEmits<{ confirm: []; cancel: [] }>();

const panel = ref<HTMLElement | null>(null);
const openRef = toRef(props, 'open');
const { focusInitial } = useModal(openRef, panel, () => emit('cancel'), { onEnter: () => emit('confirm') });

// open 翻转时同步焦点（v-if 卸载重挂；post 保证 DOM 已渲染再取焦点）
watch(
  () => props.open,
  (open) => {
    if (open) focusInitial();
  },
  { flush: 'post' }
);
</script>

<template>
  <div v-if="open" class="modal-overlay" @click.self="emit('cancel')">
    <div ref="panel" class="modal-panel">
      <div class="panel-head">
        <h3>{{ title }}</h3>
        <button class="btn btn-ghost" type="button" @click="emit('cancel')">关闭</button>
      </div>
      <p>{{ message }}</p>
      <ul v-if="details && details.length > 0" class="confirm-details">
        <li v-for="line in details" :key="line">{{ line }}</li>
      </ul>
      <div class="modal-actions">
        <button class="btn" type="button" @click="emit('cancel')">取消</button>
        <button class="btn" :class="danger ? 'btn-danger-ghost' : 'btn-primary'" type="button" @click="emit('confirm')">
          {{ confirmText ?? '确认' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.confirm-details {
  margin: 8px 0 0;
  padding-left: 18px;
}
.confirm-details li {
  margin: 2px 0;
}
</style>

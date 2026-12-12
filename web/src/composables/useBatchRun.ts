import { computed, onUnmounted, ref, type Ref } from 'vue';
import { api } from '../api';
import type { BatchRunResponse, BatchRunStatus } from '../types';
import { PIPELINE_STAGE_LABELS } from '../types';

/** 活跃判定：running/stopping（BatchPage 续跑提示与单测共用） */
export function isTaskActive(run: BatchRunStatus | null): boolean {
  return run !== null && (run.status === 'running' || run.status === 'stopping');
}

/** 进度文案「第 X 章 · draft（2/5）」；任务无当前章时退回准备中文案 */
function progressText(run: BatchRunStatus): string {
  const stageOrdinal: Record<string, number> = { prepare: 1, draft: 2, verify: 3, fix: 4, commit: 5, done: 5 };
  if (run.current && run.current.idx !== null) {
    return `第 ${run.current.idx} 章 · ${PIPELINE_STAGE_LABELS[run.current.stage]}（${stageOrdinal[run.current.stage]}/5）`;
  }
  return run.scope === 'batch' ? '准备中' : `第 ${run.targetIdx ?? '-'} 章 · 准备中`;
}

/**
 * 异步生成任务轮询（#67，D3 拆双页后两页共用）：
 * WritingPage 关心单章流（生成后定位/落错误），BatchPage 关心跑批仪表盘（进度/汇总卡），
 * 差异经 onSettled 钩子注入；轮询骨架（2s、隐藏页跳过、收尾即停）在此统一。
 */
export function useBatchRun(bookId: Ref<number>, onSettled?: (run: BatchRunStatus) => Promise<void> | void) {
  /** 当前/最近一次异步生成任务（轮询数据源）；null=本书尚无任务记录 */
  const batchRun = ref<BatchRunStatus | null>(null);
  let pollTimer: number | null = null;

  const batchRunning = computed(() => isTaskActive(batchRun.value) && batchRun.value?.scope === 'batch');
  const generating = computed(() => isTaskActive(batchRun.value) && batchRun.value?.scope === 'single');

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollOnce() {
    if (document.hidden) return; // 页面不可见跳过请求，间隔照走；收尾处理推迟到可见后的下个 tick
    try {
      const res = await api.get<BatchRunResponse>(`/api/books/${bookId.value}/batch-run`);
      batchRun.value = res.run;
      if (!res.run) {
        // 任务记录消失（换书/清库）：停轮询避免空转
        stopPolling();
      } else if (!isTaskActive(res.run)) {
        stopPolling();
        await onSettled?.(res.run);
      }
    } catch {
      // 轮询失败静默：下个间隔重试
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(pollOnce, 2000);
    void pollOnce();
  }

  /** 页面装载/重载时对齐任务状态：有活跃任务即恢复轮询（#67：连跑不因刷新而中断） */
  async function resume() {
    stopPolling();
    batchRun.value = await api
      .get<BatchRunResponse>(`/api/books/${bookId.value}/batch-run`)
      .then((res) => res.run)
      .catch(() => null);
    if (isTaskActive(batchRun.value)) startPolling();
  }

  onUnmounted(stopPolling);

  return { batchRun, batchRunning, generating, progressText, startPolling, stopPolling, pollOnce, resume };
}

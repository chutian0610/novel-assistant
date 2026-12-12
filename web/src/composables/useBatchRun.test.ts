import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock('../api', () => ({ api: { get: (...args: unknown[]) => apiGet(...args) } }));

import { isTaskActive, useBatchRun } from './useBatchRun';
import type { BatchRunStatus } from '../types';

function fakeRun(overrides: Partial<BatchRunStatus> = {}): BatchRunStatus {
  return {
    id: 1,
    scope: 'batch',
    status: 'running',
    targetIdx: null,
    currentIdx: 1,
    stopMessage: null,
    startedAt: '2026-12-12T00:00:00.000Z',
    finishedAt: null,
    summary: null,
    current: { idx: 1, stage: 'draft', status: 'running' },
    ...overrides,
  };
}

function doneSummary() {
  return {
    completedIdx: [1],
    stopped: { reason: 'limit' as const, idx: null, message: '' },
    nextIdx: 2,
    charCount: 100,
    suspensions: 0,
    autoResolved: 0,
    elapsedMs: 5,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { hidden: false });
  apiGet.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useBatchRun', () => {
  it('resume：活跃任务恢复轮询，收尾即停并回调一次', async () => {
    apiGet.mockResolvedValueOnce({ run: fakeRun() });
    const onSettled = vi.fn();
    const { resume, batchRun } = useBatchRun(ref(1), onSettled);
    await resume();
    expect(batchRun.value?.status).toBe('running');

    apiGet.mockResolvedValue({
      run: fakeRun({ status: 'done', current: null, finishedAt: 'x', summary: doneSummary() }),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(onSettled).toHaveBeenCalledTimes(1);

    const callsAfterSettle = apiGet.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(apiGet.mock.calls.length).toBe(callsAfterSettle); // 已停轮询
  });

  it('run=null（任务记录消失）停轮询', async () => {
    apiGet.mockResolvedValue({ run: null });
    const { resume } = useBatchRun(ref(1));
    await resume(); // 无活跃任务，不起轮询
    apiGet.mockResolvedValueOnce({ run: fakeRun() });
    const { startPolling } = useBatchRun(ref(1));
    startPolling();
    await vi.advanceTimersByTimeAsync(0);
    apiGet.mockResolvedValue({ run: null });
    await vi.advanceTimersByTimeAsync(2000);
    const calls = apiGet.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(apiGet.mock.calls.length).toBe(calls);
  });

  it('页面隐藏跳过请求，间隔照走', async () => {
    apiGet.mockResolvedValue({ run: fakeRun() });
    const { startPolling } = useBatchRun(ref(1));
    startPolling();
    await vi.advanceTimersByTimeAsync(0);
    const visible = apiGet.mock.calls.length;
    vi.stubGlobal('document', { hidden: true });
    await vi.advanceTimersByTimeAsync(6000);
    expect(apiGet.mock.calls.length).toBe(visible);
    vi.stubGlobal('document', { hidden: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(apiGet.mock.calls.length).toBeGreaterThan(visible);
  });

  it('progressText：带章号阶段序号；无当前章退回准备中', () => {
    const { progressText: text } = useBatchRun(ref(1));
    expect(text(fakeRun())).toBe('第 1 章 · 草稿（2/5）');
    expect(text(fakeRun({ scope: 'single', targetIdx: 3, current: null }))).toBe('第 3 章 · 准备中');
  });

  it('isTaskActive：仅 running/stopping 为活跃', () => {
    expect(isTaskActive(fakeRun())).toBe(true);
    expect(isTaskActive(fakeRun({ status: 'stopping' }))).toBe(true);
    expect(isTaskActive(fakeRun({ status: 'done' }))).toBe(false);
    expect(isTaskActive(null)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { useDirtyGuard } from './useDirtyGuard';

describe('useDirtyGuard', () => {
  it('clean：直接放行，不弹模态', async () => {
    const guard = useDirtyGuard(() => false);
    await expect(guard.confirmLeave()).resolves.toBe(true);
    expect(guard.visible.value).toBe(false);
  });

  it('dirty：弹模态并挂起，确认后放行', async () => {
    const guard = useDirtyGuard(() => true);
    let result: boolean | undefined;
    const pending = guard.confirmLeave().then((value) => {
      result = value;
    });
    expect(guard.visible.value).toBe(true);
    guard.settle(true);
    await pending;
    expect(result).toBe(true);
    expect(guard.visible.value).toBe(false);
  });

  it('dirty：取消则不放行并复位', async () => {
    const guard = useDirtyGuard(() => true);
    let result: boolean | undefined;
    const pending = guard.confirmLeave().then((value) => {
      result = value;
    });
    guard.settle(false);
    await pending;
    expect(result).toBe(false);
    expect(guard.visible.value).toBe(false);
  });

  it('dirty 状态变化：保存后不再拦截', async () => {
    let dirty = true;
    const guard = useDirtyGuard(() => dirty);
    const pending = guard.confirmLeave();
    guard.settle(false);
    await pending;
    dirty = false;
    await expect(guard.confirmLeave()).resolves.toBe(true);
    expect(guard.visible.value).toBe(false);
  });

  it('询问进行中重复调用复用同一 Promise，一次裁决全部放行', async () => {
    const guard = useDirtyGuard(() => true);
    const first = guard.confirmLeave();
    const second = guard.confirmLeave();
    expect(guard.visible.value).toBe(true);
    guard.settle(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(guard.visible.value).toBe(false);
  });
});

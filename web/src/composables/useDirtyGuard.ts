import { ref } from 'vue';

/**
 * dirty 离开守卫（D2 #68）：有未保存修改时弹确认模态，裁决后才放行。
 * confirmLeave() 返回是否放行；clean 时直接放行不弹窗。
 * 询问进行中重复调用复用同一 Promise（不会覆盖裁决槽）。
 * 模态可见性与裁决入口暴露给组件模板（overlay 点击/按钮）。
 */
export function useDirtyGuard(isDirty: () => boolean) {
  const visible = ref(false);
  let pending: Promise<boolean> | null = null;

  function confirmLeave(): Promise<boolean> {
    if (!isDirty()) return Promise.resolve(true);
    if (pending) return pending;
    visible.value = true;
    pending = new Promise<boolean>((resolve) => {
      pendingResolve = resolve;
    });
    return pending;
  }

  let pendingResolve: ((ok: boolean) => void) | null = null;

  /** 模态裁决：true=放弃修改离开，false=留在编辑器 */
  function settle(ok: boolean) {
    visible.value = false;
    pending = null;
    pendingResolve?.(ok);
    pendingResolve = null;
  }

  return { visible, confirmLeave, settle };
}

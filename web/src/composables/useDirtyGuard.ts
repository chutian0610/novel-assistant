import { ref } from 'vue';

/**
 * dirty 离开守卫（D2 #68）：有未保存修改时弹确认模态，裁决后才放行。
 * confirmLeave() 返回是否放行；clean 时直接放行不弹窗。
 * 模态可见性与裁决入口暴露给组件模板（overlay 点击/按钮）。
 */
export function useDirtyGuard(isDirty: () => boolean) {
  const visible = ref(false);
  let resolver: ((ok: boolean) => void) | null = null;

  function confirmLeave(): Promise<boolean> {
    if (!isDirty()) return Promise.resolve(true);
    visible.value = true;
    return new Promise<boolean>((resolve) => {
      resolver = resolve;
    });
  }

  /** 模态裁决：true=放弃修改离开，false=留在编辑器 */
  function settle(ok: boolean) {
    visible.value = false;
    resolver?.(ok);
    resolver = null;
  }

  return { visible, confirmLeave, settle };
}

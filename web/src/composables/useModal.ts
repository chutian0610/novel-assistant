import { onUnmounted, ref, type Ref } from 'vue';

/** 焦点圈禁容器选择器：模态面板内可聚焦元素 */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * 模态行为统一（D8 #74，F32）：Esc→onEscape、Tab 在面板内圈禁、初始焦点落面板内
 * 首个（或指定）可聚焦元素。visible 由调用方持有（v-if 控制 .modal-overlay）。
 */
export function useModal(
  visible: Ref<boolean>,
  panel: Ref<HTMLElement | null>,
  onEscape: () => void,
  options: { onEnter?: () => void } = {}
) {
  function onKeydown(event: KeyboardEvent) {
    if (!visible.value) return;
    if (event.key === 'Escape') {
      // 嵌套模态（如 picker 上叠确认框）：只有焦点在自家面板内（或尚未聚焦）时才响应，
      // 避免「想关上层确认框却连带关掉整个 picker」
      const focusInside = panel.value !== null && panel.value.contains(document.activeElement);
      if (!focusInside && document.activeElement !== document.body) return;
      event.preventDefault();
      onEscape();
      return;
    }
    if (event.key === 'Enter' && options.onEnter && panel.value?.contains(document.activeElement)) {
      // spec：Enter=确认（textarea 内不劫持换行）
      const target = document.activeElement;
      if (target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      options.onEnter();
      return;
    }
    if (event.key !== 'Tab' || !panel.value) return;
    const focusables = Array.from(panel.value.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (element) => !element.hasAttribute('disabled')
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  document.addEventListener('keydown', onKeydown);
  onUnmounted(() => document.removeEventListener('keydown', onKeydown));

  /** 面板打开后调用：初始焦点落首个可聚焦元素（默认安全钮） */
  function focusInitial() {
    const first = panel.value?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
  }

  return { focusInitial };
}

/**
 * 确认对话框状态机（D8 #74，F19）：替代 window.confirm 的异步问询。
 * confirm() 返回是否确认；settle() 由 ConfirmDialog 的按钮回调调用。
 */
export function useConfirm() {
  const state = ref<{ title: string; message: string; danger?: boolean; details?: string[]; confirmText?: string } | null>(null);
  let resolver: ((ok: boolean) => void) | null = null;

  function confirm(options: { title: string; message: string; danger?: boolean; details?: string[]; confirmText?: string }): Promise<boolean> {
    state.value = options;
    return new Promise<boolean>((resolve) => {
      resolver = resolve;
    });
  }

  function settle(ok: boolean) {
    state.value = null;
    resolver?.(ok);
    resolver = null;
  }

  return { state, confirm, settle };
}

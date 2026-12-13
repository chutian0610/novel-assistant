/**
 * 书内导航单源定名（D5 #71，F15）：入口名与页面标题同源，杜绝同功能多名。
 * 域词以 CONTEXT.md/GLOSSARY 为准；新增书内页时在此登记。
 */
export const BOOK_NAV_LABELS = {
  writing: '写作台',
  batch: '跑批',
  suspensions: '挂起队列',
  metrics: '检测报告',
  outline: '两级大纲',
  facts: '事实面板',
  packing: '注入视图',
} as const;

export type BookNavKey = keyof typeof BOOK_NAV_LABELS;

/** 书内页路径（bookId 注入） */
export function bookNavPath(key: BookNavKey, bookId: number): string {
  return `/books/${bookId}/${key}`;
}

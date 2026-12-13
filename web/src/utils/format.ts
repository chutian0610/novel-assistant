/** 时间展示统一格式：ISO → 「YYYY-MM-DD HH:mm」（D9 #75，F39 单源） */
export function formatTime(raw: string): string {
  return raw.replace('T', ' ').slice(0, 16);
}

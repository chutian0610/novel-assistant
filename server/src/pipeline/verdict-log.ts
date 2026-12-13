/**
 * 裁决留痕（V4 spec #58，D4 #70 接线共用）：每笔自动裁决落一份 JSON 日志
 * （data/batch-verdicts-book{N}.json），报告期据此审计自动化决策是否越权。
 * 独立成模块：verify.ts（闸门留痕）与 verdict.ts（批量引擎）双消费者，避免相互成环。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

/** 一笔自动裁决的记录 */
export interface VerdictLogEntry {
  /** 挂起项所在章 */
  idx: number;
  /** 挂起项 id */
  suspensionId: number;
  /** 命中的规则 */
  rule: 'detection-auto-ignore';
  /** 挂起原因摘要（供审计，不需重新查库） */
  reason: string;
  /** ISO 时间戳 */
  at: string;
}

/** 单书裁决日志文件的默认路径（实验目录约定，report 期审计用） */
export function verdictLogPath(bookId: number): string {
  return `data/batch-verdicts-book${bookId}.json`;
}

/** 追加一笔裁决到日志文件（存在则读入数组后追加；任何 fs 失败都不抛——留痕尽力而为，裁决本身已落库） */
export function appendVerdictLog(bookId: number, entry: VerdictLogEntry): void {
  try {
    const path = verdictLogPath(bookId);
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    let log: VerdictLogEntry[] = [];
    if (existsSync(path)) {
      try {
        log = JSON.parse(readFileSync(path, 'utf-8')) as VerdictLogEntry[];
      } catch {
        log = []; // 损坏的日志不阻塞实验，从头记
      }
    }
    log.push(entry);
    // 读入→追加→整体重写（appendFileSync 是追加模式，会把新数组缀在旧 JSON 尾部产生非法文件）
    writeFileSync(path, JSON.stringify(log, null, 2));
  } catch (err) {
    // 留痕失败不影响裁决链路：调用方（verify 闸门/批量引擎）裸调用本函数，这里必须兜底
    console.warn('[verdict-log] 留痕写入失败（已忽略，裁决已落库）:', err);
  }
}

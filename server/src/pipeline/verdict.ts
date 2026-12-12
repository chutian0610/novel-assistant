import type { DB } from '../db/open';
import type { LLMProvider } from '../llm/types';
import { listSuspensions, type SuspensionRecord, type SuspensionSource } from './store';
import { resolveFromSuspension } from './verify';
import { appendVerdictLog, verdictLogPath, type VerdictLogEntry } from './verdict-log';

export { appendVerdictLog, verdictLogPath, type VerdictLogEntry };

/**
 * 批量实验的预授权裁决引擎（V4 spec，issue #58）：
 * 连跑实验中挂起按来源分类处理——
 * - detection：预授权自动放行（ignore）。依据 e2e 验收：检测阈值误报为主（收敛文风撞下限），
 *   每次都打断作者反而训练「无脑点忽略」；自动放行 + 留痕，报告期统一审计。
 * - semantic：事实矛盾是真正的剧情分歧点，**绝不自动处理**，保持 pending 阻塞连跑，等作者裁决。
 *
 * 每笔自动裁决落一份 JSON 裁决日志（实验目录），报告期据此审计自动化决策是否越权。
 * 管线层零改动：引擎在 batch 停止后对挂起队列做一轮消费，然后由调用方续跑。
 */

export interface VerdictEngineResult {
  /** 自动放行的挂起数 */
  autoResolved: number;
  /** 留给作者的挂起数（semantic，阻塞连跑） */
  leftPending: number;
  /** 留给作者的挂起明细（章号 + id + 原因） */
  pendingItems: Array<{ idx: number; id: number; source: SuspensionSource; reason: string }>;
}

/** 对一批挂起项执行预授权裁决：detection → ignore（留痕），semantic → 保留待人。
 *  返回统计与待人清单。幂等：已 resolved 的项自动跳过。
 *  resolveFn 可注入（默认 resolveFromSuspension：落决议 + 该章无剩余 pending 时续跑闸门）；
 *  单测注入空实现以聚焦规则判定与日志，不搭完整闸门夹具。 */
export async function applyVerdictRules(
  db: DB,
  llm: LLMProvider,
  bookId: number,
  items: SuspensionRecord[],
  options: {
    log?: boolean;
    resolveFn?: (db: DB, llm: LLMProvider, bookId: number, idx: number, item: SuspensionRecord, resolution: 'ignore') => Promise<void>;
  } = { log: true }
): Promise<VerdictEngineResult> {
  const resolveFn = options.resolveFn ?? resolveFromSuspension;
  const result: VerdictEngineResult = { autoResolved: 0, leftPending: 0, pendingItems: [] };

  for (const item of items) {
    if (item.status !== 'pending') continue;

    if (item.source === 'detection') {
      result.autoResolved += 1;
      if (options.log !== false) {
        appendVerdictLog(bookId, {
          idx: item.idx,
          suspensionId: item.id,
          rule: 'detection-auto-ignore',
          reason: item.reason,
          at: new Date().toISOString(),
        });
      }
      await resolveFn(db, llm, bookId, item.idx, item, 'ignore');
    } else {
      result.leftPending += 1;
      result.pendingItems.push({ idx: item.idx, id: item.id, source: item.source, reason: item.reason });
    }
  }
  return result;
}

/** 便捷入口：取某书当前全部 pending 挂起并执行预授权裁决 */
export async function applyVerdictRulesToBook(db: DB, llm: LLMProvider, bookId: number): Promise<VerdictEngineResult> {
  const pending = listSuspensions(db, bookId, { pendingOnly: true });
  return applyVerdictRules(db, llm, bookId, pending);
}

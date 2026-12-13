import { openDatabase } from '../db/open';
import { collectBatchMetrics, renderBatchMetrics } from './batch-metrics';

/**
 * 批量实验指标汇总 CLI（T2）：`npx tsx server/src/pipeline/batch-metrics-cli.ts [bookId]`
 * 对指定书（默认 1）输出 markdown 指标表到 stdout。只读。
 * 注意：未跟进 NOVEL_ENV（#112）——默认读开发库；对生产库跑须显式 `DB_PATH=~/.novel-assistant/data.sqlite`。
 */
const bookId = Number(process.argv[2]) || 1;
const dbPath = process.env.DB_PATH ?? 'data/dev.sqlite';
const db = openDatabase(dbPath);
const report = collectBatchMetrics(db, bookId);
console.log(renderBatchMetrics(report));

import { openDatabase } from '../db/open';
import { collectBatchMetrics, renderBatchMetrics } from './batch-metrics';

/**
 * 批量实验指标汇总 CLI（T2）：`npx tsx server/src/pipeline/batch-metrics-cli.ts [bookId]`
 * 对指定书（默认 1）输出 markdown 指标表到 stdout。只读。
 */
const bookId = Number(process.argv[2]) || 1;
const dbPath = process.env.DB_PATH ?? 'data/novel-assistant.sqlite';
const db = openDatabase(dbPath);
const report = collectBatchMetrics(db, bookId);
console.log(renderBatchMetrics(report));

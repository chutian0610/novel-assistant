import type { DB } from '../db/open';

/**
 * 批量实验指标汇总（V4 spec T2，issue #59）：
 * 对指定书输出一份 markdown 指标表——按章生成耗时/修复轮次/attempts、aiScore 8 维趋势、
 * 挂起分类统计、伏笔账本（埋设/推进/回收/回收率）。只读：不写任何表。
 * 实验报告（batch-experiment-v4.md）直接引用本模块输出。
 */

export interface ChapterMetricRow {
  idx: number;
  status: string;
  fixRounds: number;
  attempts: number;
  /** created_at → updated_at 的分钟差（含全链生成+修复的挂钟时长） */
  minutes: number | null;
  wordCount: number | null;
  aiScore: number | null;
  suspensions: { pending: number; resolved: number; bySource: Record<string, number> };
}

export interface ForeshadowStats {
  planted: number;
  progressing: number;
  resolved: number;
  abandoned: number;
  /** 回收率 = resolved / (planted+progressing+resolved)，口径注明在输出中 */
  resolutionRate: string;
  overdue: number;
}

export interface BatchMetricsReport {
  chapters: ChapterMetricRow[];
  totals: {
    chaptersCommitted: number;
    totalMinutes: number;
    avgMinutes: number;
    avgFixRounds: number;
    suspensionsTotal: number;
    suspensionsPending: number;
  };
  foreshadows: ForeshadowStats;
}

/** 汇总指定书的实验指标。range 可选章号区间（含端点），缺省全书 */
export function collectBatchMetrics(db: DB, bookId: number, range?: { from: number; to: number }): BatchMetricsReport {
  const inRange = (idx: number) => (range ? idx >= range.from && idx <= range.to : true);

  const runs = db
    .prepare('SELECT idx, status, fix_rounds, attempts, created_at, updated_at FROM pipeline_runs WHERE book_id = ? ORDER BY idx')
    .all(bookId) as Array<{ idx: number; status: string; fix_rounds: number; attempts: number; created_at: string; updated_at: string }>;

  const chapters: ChapterMetricRow[] = [];
  for (const run of runs) {
    if (!inRange(run.idx)) continue;
    const minutes = elapsedMinutes(run.created_at, run.updated_at);
    const metricsRow = db
      .prepare('SELECT ai_score, word_count FROM chapter_metrics WHERE book_id = ? AND idx = ?')
      .get(bookId, run.idx) as { ai_score: number; word_count: number } | undefined;
    const susp = db
      .prepare("SELECT status, source, COUNT(*) AS n FROM pipeline_suspensions WHERE book_id = ? AND idx = ? GROUP BY status, source")
      .all(bookId, run.idx) as Array<{ status: string; source: string; n: number }>;

    const suspensions: ChapterMetricRow['suspensions'] = { pending: 0, resolved: 0, bySource: {} };
    for (const s of susp) {
      if (s.status === 'pending') suspensions.pending += s.n;
      else suspensions.resolved += s.n;
      suspensions.bySource[s.source] = (suspensions.bySource[s.source] ?? 0) + s.n;
    }

    chapters.push({
      idx: run.idx,
      status: run.status,
      fixRounds: run.fix_rounds,
      attempts: run.attempts,
      minutes,
      wordCount: metricsRow?.word_count ?? null,
      aiScore: metricsRow ? round2(metricsRow.ai_score) : null,
      suspensions,
    });
  }

  const committed = chapters.filter((c) => c.status === 'done');
  const totalMinutes = committed.reduce((sum, c) => sum + (c.minutes ?? 0), 0);
  const totals = {
    chaptersCommitted: committed.length,
    totalMinutes: round1(totalMinutes),
    avgMinutes: committed.length ? round1(totalMinutes / committed.length) : 0,
    avgFixRounds: committed.length ? round2(committed.reduce((s, c) => s + c.fixRounds, 0) / committed.length) : 0,
    suspensionsTotal: chapters.reduce((s, c) => s + c.suspensions.pending + c.suspensions.resolved, 0),
    suspensionsPending: chapters.reduce((s, c) => s + c.suspensions.pending, 0),
  };

  const fsRows = db
    .prepare('SELECT status, COUNT(*) AS n FROM foreshadows WHERE book_id = ? GROUP BY status')
    .all(bookId) as Array<{ status: string; n: number }>;
  const byStatus: Record<string, number> = {};
  for (const r of fsRows) byStatus[r.status] = r.n;
  const active = (byStatus.planted ?? 0) + (byStatus.progressing ?? 0) + (byStatus.resolved ?? 0);
  const resolved = byStatus.resolved ?? 0;
  const foreshadows: ForeshadowStats = {
    planted: byStatus.planted ?? 0,
    progressing: byStatus.progressing ?? 0,
    resolved,
    abandoned: byStatus.abandoned ?? 0,
    resolutionRate: `${resolved}/${active}（${active ? Math.round((resolved / active) * 100) : 0}%）——口径：回收数/（埋设+推进+回收）`,
    overdue: (
      db
        .prepare("SELECT COUNT(*) AS n FROM foreshadows WHERE book_id = ? AND status IN ('planted','progressing') AND target_chapter <= (SELECT COALESCE(MAX(idx), 0) FROM chapters WHERE book_id = ?)")
        .get(bookId, bookId) as { n: number }
    ).n,
  };

  return { chapters, totals, foreshadows };
}

/** 指标报告渲染为 markdown（实验报告直接引用） */
export function renderBatchMetrics(report: BatchMetricsReport): string {
  const lines: string[] = [];
  lines.push('## 批量实验指标');
  lines.push('');
  lines.push('| 章 | 状态 | 修复轮次 | attempts | 时长(分) | 字数 | AI 倾向 | 挂起(pending/resolved) |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const c of report.chapters) {
    lines.push(
      `| ch${c.idx} | ${c.status} | ${c.fixRounds} | ${c.attempts} | ${c.minutes ?? '—'} | ${c.wordCount ?? '—'} | ${c.aiScore ?? '—'} | ${c.suspensions.pending}/${c.suspensions.resolved} |`
    );
  }
  lines.push('');
  lines.push(
    `**汇总**：落稿 ${report.totals.chaptersCommitted} 章 · 总时长 ${report.totals.totalMinutes} 分（均 ${report.totals.avgMinutes} 分/章）· 均修复轮次 ${report.totals.avgFixRounds} · 挂起总计 ${report.totals.suspensionsTotal}（未决 ${report.totals.suspensionsPending}）`
  );
  lines.push('');
  const f = report.foreshadows;
  lines.push(
    `**伏笔账本**：埋设 ${f.planted} · 推进 ${f.progressing} · 回收 ${f.resolved} · 放弃 ${f.abandoned} · 超期未回收 ${f.overdue} · 回收率 ${f.resolutionRate}`
  );
  return lines.join('\n');
}

// ---------- 内部 ----------

/** ISO 时间戳差的分钟数（一轮挂钟时长，含修复；无法解析时 null） */
function elapsedMinutes(from: string, to: string): number | null {
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return round1((b - a) / 60000);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

import { describe, expect, it } from 'vitest';
import { collectBatchMetrics, renderBatchMetrics } from '../src/pipeline/batch-metrics';
import { createSuspension } from '../src/pipeline/store';
import { createTestApp } from './helpers';

/** 造一个最小实验库：书 + 卷 + 3 个锁定章纲 + 2 章 done 运行/指标 + 1 章挂起中 + 伏笔若干 */
function setupExperimentData() {
  const { db } = createTestApp();
  db.prepare("INSERT INTO books (title, genre, tone, promise) VALUES ('实验书', '仙侠', '苟', '活下来')").run();
  db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷一', '概述')").run();
  for (let idx = 1; idx <= 3; idx++) {
    db.prepare("INSERT INTO chapter_outlines (volume_id, title, summary, status) VALUES (1, ?, '概要', 'locked')").run(`第${idx}章`);
  }
  // ch1/ch2：done + 指标；created→updated 差 10 分钟 / 20 分钟
  for (const [idx, minutes] of [[1, 10], [2, 20]] as const) {
    db.prepare(
      "INSERT INTO pipeline_runs (book_id, idx, stage, status, fix_rounds, attempts, created_at, updated_at) VALUES (1, ?, 'commit', 'done', ?, ?, ?, ?)"
    ).run(idx, idx - 1, 2, `2026-12-06T00:00:00.000Z`, `2026-12-06T00:${String(minutes).padStart(2, '0')}:00.000Z`);
    db.prepare(
      "INSERT INTO chapters (book_id, idx, title, outline_id, content) VALUES (1, ?, ?, NULL, '正文')"
    ).run(idx, `第${idx}章`);
    db.prepare(
      "INSERT INTO chapter_metrics (book_id, idx, ai_score, confidence, adjusted_score, word_count, metrics) VALUES (1, ?, ?, 1, ?, ?, '{}')"
    ).run(idx, 3 + idx, 3 + idx, 2000 + idx * 100); // ai_score 与 adjusted_score 相同，word_count 递增供断言
  }
  // ch3：suspended + 一笔 detection 挂起
  db.prepare("INSERT INTO pipeline_runs (book_id, idx, stage, status, fix_rounds, attempts, created_at, updated_at) VALUES (1, 3, 'fix', 'running', 1, 4, '2026-12-06T01:00:00.000Z', '2026-12-06T01:30:00.000Z')").run();
  createSuspension(db, 1, 3, { source: 'detection', title: '检测未达标', reason: 'r', detail: {}, round: 2 });
  createSuspension(db, 1, 3, { source: 'semantic', title: '事实矛盾', reason: 'r', detail: {}, round: 2 });
  // 伏笔：2 埋设（其中 1 条超期：目标章 1 < 当前最大落稿章 2）+ 1 推进 + 1 回收 + 1 放弃
  const insertFs = db.prepare(
    "INSERT INTO foreshadows (book_id, title, content, status, planted_chapter, target_chapter, evidence) VALUES (1, ?, '', ?, ?, ?, '')"
  );
  insertFs.run('伏笔A', 'planted', 1, 1); // 超期（目标 1 ≤ 当前最大落稿章 2）
  insertFs.run('伏笔B', 'planted', 2, 9);
  insertFs.run('伏笔C', 'progressing', 1, 9);
  insertFs.run('伏笔D', 'resolved', 1, 3);
  insertFs.run('伏笔E', 'abandoned', 1, 9);
  console.log('SETUP DEBUG:', JSON.stringify({
    runs: db.prepare('SELECT idx, status FROM pipeline_runs').all().length,
    fsPlanted: db.prepare("SELECT count(*) n FROM foreshadows WHERE status='planted'").get().n,
  }));
  return { db };
}

describe('T2[V4] 批量实验指标汇总', () => {
  it('按章采集：耗时/修复轮次/attempts/aiScore/挂起分类齐全', () => {
    const { db } = setupExperimentData();
    const report = collectBatchMetrics(db, 1);
    expect(report.chapters.length).toBe(3);
    const ch1 = report.chapters[0];
    expect(ch1.minutes).toBe(10);
    expect(ch1.fixRounds).toBe(0);
    expect(ch1.aiScore).toBe(4);
    expect(ch1.wordCount).toBe(2100);
    const ch3 = report.chapters[2];
    expect(ch3.status).toBe('running');
    expect(ch3.suspensions.pending).toBe(2);
    expect(ch3.suspensions.bySource.detection).toBe(1);
    expect(ch3.suspensions.bySource.semantic).toBe(1);
  });

  it('汇总行与伏笔账本：回收率口径 + 超期计数', () => {
    const { db } = setupExperimentData();
    const report = collectBatchMetrics(db, 1);
    expect(report.totals.chaptersCommitted).toBe(2);
    expect(report.totals.totalMinutes).toBe(30);
    expect(report.totals.avgMinutes).toBe(15);
    expect(report.totals.suspensionsTotal).toBe(2);
    expect(report.totals.suspensionsPending).toBe(2);
    const f = report.foreshadows;
    expect(f.planted).toBe(2);
    expect(f.progressing).toBe(1);
    expect(f.resolved).toBe(1);
    expect(f.abandoned).toBe(1);
    // 回收率 1/(2+1+1)=25%
    expect(f.resolutionRate).toContain('1/4');
    expect(f.resolutionRate).toContain('25%');
    expect(f.overdue).toBe(1);
  });

  it('range 过滤：只统计区间内章节', () => {
    const { db } = setupExperimentData();
    const report = collectBatchMetrics(db, 1, { from: 2, to: 3 });
    expect(report.chapters.length).toBe(2);
    expect(report.chapters[0].idx).toBe(2);
    expect(report.totals.chaptersCommitted).toBe(1);
  });

  it('markdown 渲染：表头/汇总行/伏笔行齐全，只读（不写表）', () => {
    const { db } = setupExperimentData();
    const before = db.prepare('SELECT COUNT(*) AS n FROM chapter_metrics').get().n;
    const md = renderBatchMetrics(collectBatchMetrics(db, 1));
    expect(md).toContain('| 章 | 状态 |');
    expect(md).toContain('| ch1 | done |');
    expect(md).toContain('**汇总**');
    expect(md).toContain('**伏笔账本**');
    expect(md).toContain('回收率');
    const after = db.prepare('SELECT COUNT(*) AS n FROM chapter_metrics').get().n;
    expect(after).toBe(before); // 只读
  });
});

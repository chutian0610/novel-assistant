import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestApp } from './helpers';
import { FakeLLM } from '../src/llm/fake';
import { appendVerdictLog, verdictLogPath } from '../src/pipeline/verdict-log';
import {
  applyVerdictRules,
  applyVerdictRulesToBook,
} from '../src/pipeline/verdict';
import { createSuspension, listSuspensions } from '../src/pipeline/store';

// 裁决日志写到临时目录：verdictLogPath 约定 data/ 相对路径，测试里 chdir 到临时目录最干净
let tmpDir: string;
let originalCwd: string;

/** 直接插一条挂起（绕过闸门流程，聚焦引擎本身的规则判定），返回挂起 id */
function insertPendingSuspension(db: import('../src/db/open').DB, bookId: number, idx: number, source: 'detection' | 'semantic', reason: string): number {
  createSuspension(db, bookId, idx, {
    source,
    title: source === 'detection' ? '检测未达标' : '事实矛盾',
    reason,
    detail: {},
    round: 1,
  });
  return Number(db.prepare('SELECT id FROM pipeline_suspensions WHERE book_id=? AND idx=? ORDER BY id DESC').get(bookId, idx).id);
}

describe('T1[V4] 预授权裁决引擎', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'verdict-test-'));
    originalCwd = process.cwd();
    process.chdir(tmpDir);
  });
  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detection 挂起走裁决回调（ignore）并留痕：日志四要素齐全', async () => {
    const { db } = createTestApp();
    db.prepare("INSERT INTO books (title, genre, tone, promise) VALUES ('测书', 'x', 'y', 'z')").run();
    db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷一', '概述')").run();
    db.prepare("INSERT INTO chapter_outlines (volume_id, title, summary, status) VALUES (1, '第一章', '概要', 'locked')").run();
    const sid = insertPendingSuspension(db, 1, 1, 'detection', '情绪密度 当前 0.0014，阈值 0.001~0.06');
    const items = listSuspensions(db, 1, { pendingOnly: true });

    const resolveFn = vi.fn().mockResolvedValue(undefined);
    const result = await applyVerdictRules(db, new FakeLLM(), 1, items, { resolveFn });

    expect(result.autoResolved).toBe(1);
    expect(result.leftPending).toBe(0);
    // 裁决回调被正确调用（ignore + 定位到该挂起项）
    expect(resolveFn).toHaveBeenCalledWith(db, expect.anything(), 1, 1, expect.objectContaining({ id: sid }), 'ignore');
    // 日志存在且含四要素
    expect(existsSync(verdictLogPath(1))).toBe(true);
    const log = JSON.parse(readFileSync(verdictLogPath(1), 'utf-8')) as VerdictLogEntry[];
    expect(log.length).toBe(1);
    expect(log[0].idx).toBe(1);
    expect(log[0].suspensionId).toBe(sid);
    expect(log[0].rule).toBe('detection-auto-ignore');
    expect(log[0].reason).toContain('情绪密度');
    expect(log[0].at).toBeTruthy();
  });

  it('semantic 挂起绝不自动处理：保持 pending 留给作者，不写日志', async () => {
    const { db } = createTestApp();
    db.prepare("INSERT INTO books (title, genre, tone, promise) VALUES ('测书', 'x', 'y', 'z')").run();
    db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷一', '概述')").run();
    const sid = insertPendingSuspension(db, 1, 1, 'semantic', '正文与事实库矛盾：货物与目的地不一致');
    const items = listSuspensions(db, 1, { pendingOnly: true });

    const resolveFn = vi.fn().mockResolvedValue(undefined);
    const result = await applyVerdictRules(db, new FakeLLM(), 1, items, { resolveFn });

    expect(result.autoResolved).toBe(0);
    expect(result.leftPending).toBe(1);
    expect(result.pendingItems[0].id).toBe(sid);
    expect(result.pendingItems[0].source).toBe('semantic');
    expect(resolveFn).not.toHaveBeenCalled();
    expect(existsSync(verdictLogPath(1))).toBe(false);
  });

  it('混合批次分流：detection 放行、semantic 留人，互不干扰', async () => {
    const { db } = createTestApp();
    db.prepare("INSERT INTO books (title, genre, tone, promise) VALUES ('测书', 'x', 'y', 'z')").run();
    db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷一', '概述')").run();
    const detId = insertPendingSuspension(db, 1, 1, 'detection', '模板套话超限');
    const semId = insertPendingSuspension(db, 1, 2, 'semantic', '人物动机与事实库冲突');
    const detId2 = insertPendingSuspension(db, 1, 3, 'detection', '对白比例越界');
    const items = listSuspensions(db, 1, { pendingOnly: true });

    const resolveFn = vi.fn().mockResolvedValue(undefined);
    const result = await applyVerdictRules(db, new FakeLLM(), 1, items, { resolveFn });

    expect(result.autoResolved).toBe(2);
    expect(result.leftPending).toBe(1);
    expect(result.pendingItems[0].id).toBe(semId);
    // 回调恰好 2 次，均为 detection 项
    expect(resolveFn).toHaveBeenCalledTimes(2);
    const resolvedIds = resolveFn.mock.calls.map((call) => (call[4] as { id: number }).id);
    expect(resolvedIds.sort()).toEqual([detId, detId2].sort());
    // 日志恰好 2 笔
    const log = JSON.parse(readFileSync(verdictLogPath(1), 'utf-8')) as VerdictLogEntry[];
    expect(log.length).toBe(2);
  });

  it('appendVerdictLog：损坏的既有日志不阻塞，从头重记', () => {
    mkdirSync('data', { recursive: true });
    writeFileSync(verdictLogPath(1), '{broken json');
    appendVerdictLog(1, { idx: 1, suspensionId: 9, rule: 'detection-auto-ignore', reason: 'r', at: 'now' });
    const log = JSON.parse(readFileSync(verdictLogPath(1), 'utf-8')) as VerdictLogEntry[];
    expect(log.length).toBe(1);
    expect(log[0].suspensionId).toBe(9);
  });

  it('appendVerdictLog 写失败不抛：留痕尽力而为，不拖垮裁决链路（#160）', () => {
    mkdirSync('data', { recursive: true });
    // 目录置为不可写 → writeFileSync 必炸（EACCES）；契约承诺吞掉且告警
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chmodSync('data', 0o500);
    try {
      expect(() =>
        appendVerdictLog(1, { idx: 1, suspensionId: 9, rule: 'detection-auto-ignore', reason: 'r', at: 'now' })
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[verdict-log]'), expect.anything());
    } finally {
      warnSpy.mockRestore();
      chmodSync('data', 0o700); // 还原可写，保证 afterEach rmSync 清理成功
    }
  });

  it('applyVerdictRulesToBook：从书维度取全部 pending 并分流', async () => {
    const { db, app } = createTestApp();
    db.prepare("INSERT INTO books (title, genre, tone, promise) VALUES ('测书', 'x', 'y', 'z')").run();
    db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷一', '概述')").run();
    insertPendingSuspension(db, 1, 1, 'detection', '句长 CV 不达标');
    insertPendingSuspension(db, 1, 1, 'semantic', '时间线矛盾');
    const items = listSuspensions(db, 1, { pendingOnly: true });

    const resolveFn = vi.fn().mockResolvedValue(undefined);
    const result = await applyVerdictRules(db, new FakeLLM(), 1, items, { resolveFn });
    void app;
    expect(result.autoResolved).toBe(1);
    expect(result.leftPending).toBe(1);
  });
});

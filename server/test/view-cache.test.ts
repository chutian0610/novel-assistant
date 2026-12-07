import { describe, expect, it, beforeEach } from 'vitest';
import { cachedInjectionView, clearViewCache } from '../src/packing/view-cache';
import { openDatabase } from '../src/db/open';
import type { InjectionView } from '../src/packing/pack';
import type { LLMProvider } from '../src/llm/types';

/** 极简 db：fingerprint 只查各表 MAX(updated_at) 与 author_profile——openDatabase 自跑迁移 */
function makeDb() {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO books (title) VALUES ('缓存测试书')").run();
  return db;
}

const fakeLLM = {} as LLMProvider;

/** build 桩：返回带标记的假视图，记录调用次数 */
function makeBuild(db: ReturnType<typeof makeDb>, calls: { n: number }) {
  return async (bookId: number, chapter: number, budget: number): Promise<InjectionView> => {
    calls.n += 1;
    // 每次调用时 bump 一次 chapter_outlines updated_at 的「内容感知」不可行（同毫秒），改为返回章号做区分
    void db;
    return {
      bookId,
      chapter,
      budgetTokens: budget,
      usedTokens: 1,
      overBudget: false,
      layers: [],
    } as unknown as InjectionView;
  };
}

describe('注入视图预览缓存（issue #53）', () => {
  beforeEach(() => clearViewCache());

  it('同参数第二次调用命中缓存（build 只跑一次，cached=true）', async () => {
    const db = makeDb();
    const calls = { n: 0 };
    const build = makeBuild(db, calls);
    const first = await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    const second = await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    expect(calls.n).toBe(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.view.chapter).toBe(1);
  });

  it('章号不同视为不同键，各自构建', async () => {
    const db = makeDb();
    const calls = { n: 0 };
    const build = makeBuild(db, calls);
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    await cachedInjectionView(db, fakeLLM, 1, 2, 8000, build);
    expect(calls.n).toBe(2);
  });

  it('输入指纹变化（本章大纲 updated_at 变更）触发失效重算', async () => {
    const db = makeDb();
    db.prepare("INSERT INTO volumes (book_id, title, summary) VALUES (1, '卷', '述')").run();
    db.prepare("INSERT INTO chapter_outlines (volume_id, title, summary, status) VALUES (1, '第一章', '概要', 'locked')").run();
    const calls = { n: 0 };
    const build = makeBuild(db, calls);
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    // 模拟章纲被编辑：updated_at 往后拨
    db.prepare("UPDATE chapter_outlines SET updated_at = '2027-01-01T00:00:00.000Z' WHERE volume_id = 1").run();
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    expect(calls.n).toBe(2);
  });

  it('LRU 容量上限：超过 32 条淘汰最旧键', async () => {
    const db = makeDb();
    const calls = { n: 0 };
    const build = makeBuild(db, calls);
    // 填 32 条
    for (let ch = 1; ch <= 32; ch++) {
      await cachedInjectionView(db, fakeLLM, 1, ch, 8000, build);
    }
    expect(calls.n).toBe(32);
    // 命中现有键不淘汰（LRU 语义：只有新键插入超限才淘汰最旧）
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    expect(calls.n).toBe(32);
    // 插入第 33 个新键 → 淘汰 Map 头部。注意上一步 ch1 被查询触碰移到尾部，
    // 所以被淘汰的是 ch2（这正是 LRU 与 FIFO 的区别）
    await cachedInjectionView(db, fakeLLM, 1, 33, 8000, build);
    expect(calls.n).toBe(33);
    // ch1（已触碰）仍在缓存：命中不重算
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    expect(calls.n).toBe(33);
    // ch2（被淘汰）重查会重算
    await cachedInjectionView(db, fakeLLM, 1, 2, 8000, build);
    expect(calls.n).toBe(34);
  });

  it('clearViewCache 清空', async () => {
    const db = makeDb();
    const calls = { n: 0 };
    const build = makeBuild(db, calls);
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    clearViewCache();
    await cachedInjectionView(db, fakeLLM, 1, 1, 8000, build);
    expect(calls.n).toBe(2);
  });
});

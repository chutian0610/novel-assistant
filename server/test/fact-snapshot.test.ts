import { describe, expect, it } from 'vitest';
import {
  buildFactSnapshot,
  FACT_EVENT_LIMIT,
  renderEventLine,
  renderForeshadowLine,
  renderRelationLine,
  renderStateLine,
} from '../src/facts/snapshot';
import { createTestApp, seedBook, seedCharacterState, seedForeshadow, seedRelation, seedTimelineEvent } from './helpers';

/** 事实快照构建器（#162）：draft 注入与 verify 核查共用口径——latest-wins/未回收过滤/事件封顶 */
describe('#162 事实快照', () => {
  it('角色状态 latest-wins：同角色×类目仅留最新章，不同类目互不影响', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 1, category: 'injury', content: '左臂经脉尽断。' });
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 5, category: 'injury', content: '伤势痊愈。' });
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 2, category: 'possession', content: '持有残玉。' });
    // 同章双写：取 id 更大的后写入行（latest-wins 平局规则）
    await seedCharacterState(request, book, { name: '苏晚', chapter: 3, category: 'other', content: '旧其他。' });
    await seedCharacterState(request, book, { name: '苏晚', chapter: 3, category: 'other', content: '新其他。' });

    const snapshot = buildFactSnapshot(db, book);
    const injuries = snapshot.states.filter((state) => state.name === '陆沉舟' && state.category === 'injury');
    expect(injuries).toHaveLength(1);
    expect(injuries[0]).toMatchObject({ chapter: 5, content: '伤势痊愈。' });
    expect(snapshot.states.filter((state) => state.category === 'possession')).toHaveLength(1);
    const suWan = snapshot.states.filter((state) => state.name === '苏晚');
    expect(suWan).toHaveLength(1);
    expect(suWan[0]).toMatchObject({ content: '新其他。' });
  });

  it('人物关系 latest-wins：每对有向边仅留最新章；反向边独立保留', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    await seedRelation(request, book, { fromName: '陆沉舟', toName: '苏晚', relation: '初识', chapter: 1 });
    await seedRelation(request, book, { fromName: '陆沉舟', toName: '苏晚', relation: '道侣', chapter: 8 });
    await seedRelation(request, book, { fromName: '苏晚', toName: '陆沉舟', relation: '试探', chapter: 2 });

    const snapshot = buildFactSnapshot(db, book);
    const forward = snapshot.relations.filter((relation) => relation.fromName === '陆沉舟' && relation.toName === '苏晚');
    expect(forward).toHaveLength(1);
    expect(forward[0]).toMatchObject({ relation: '道侣', chapter: 8 });
    expect(snapshot.relations.filter((relation) => relation.fromName === '苏晚')).toHaveLength(1);
  });

  it('时间轴全量按章升序，超出上限取最近 N 条', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    for (let chapter = 1; chapter <= FACT_EVENT_LIMIT + 5; chapter++) {
      await seedTimelineEvent(request, book, { chapter, title: `事件${chapter}`, content: `第${chapter}章事件。` });
    }
    const snapshot = buildFactSnapshot(db, book);
    expect(snapshot.events).toHaveLength(FACT_EVENT_LIMIT);
    expect(snapshot.events[0]).toMatchObject({ title: '事件6' }); // 前 5 条被截，从第 6 条起
    expect(snapshot.events.at(-1)).toMatchObject({ title: `事件${FACT_EVENT_LIMIT + 5}` });
    for (let i = 1; i < snapshot.events.length; i++) {
      expect(snapshot.events[i]!.chapter).toBeGreaterThanOrEqual(snapshot.events[i - 1]!.chapter);
    }
  });

  it('伏笔账本仅未回收项：resolved/abandoned 不进快照', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    await seedForeshadow(request, book, { title: '残玉低语', plantedChapter: 1, targetChapter: 12 }); // 默认 planted
    await seedForeshadow(request, book, { title: '已回收伏笔', plantedChapter: 2, targetChapter: 3 });
    await seedForeshadow(request, book, { title: '已放弃伏笔', plantedChapter: 2, targetChapter: 4 });

    // 回收/放弃经状态迁移 API（planted→resolved / planted→abandoned）
    const list = await request.get(`/api/books/${book}/facts/foreshadows`);
    expect(list.status).toBe(200);
    const byTitle = new Map((list.body.items as { id: number; title: string }[]).map((item) => [item.title, item.id]));
    await request.post(`/api/books/${book}/facts/foreshadows/${byTitle.get('已回收伏笔')}/status`, { status: 'resolved' });
    await request.post(`/api/books/${book}/facts/foreshadows/${byTitle.get('已放弃伏笔')}/status`, { status: 'abandoned' });

    const snapshot = buildFactSnapshot(db, book);
    expect(snapshot.foreshadows.map((item) => item.title)).toEqual(['残玉低语']);
  });

  it('行渲染器带章号与时序标注（draft/verify 共用文本口径）', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 5, category: 'injury', content: '伤势痊愈。' });
    await seedRelation(request, book, { chapter: 8 });
    await seedTimelineEvent(request, book, { chapter: 3 });
    await seedForeshadow(request, book, { plantedChapter: 1, targetChapter: 12 });

    const snapshot = buildFactSnapshot(db, book);
    expect(renderStateLine(snapshot.states[0]!)).toBe('陆沉舟·伤势（第5章）：伤势痊愈。');
    expect(renderRelationLine(snapshot.relations[0]!)).toBe('陆沉舟 → 玄阳真人：师徒（第8章）');
    expect(renderEventLine(snapshot.events[0]!)).toBe('第3章 测灵大典：陆沉舟测出废灵根，当夜觉醒神秘功法。');
    expect(renderForeshadowLine(snapshot.foreshadows[0]!)).toBe(
      '残玉中的低语（已埋设，埋设第1章，目标第12章）：觉醒的神秘功法似乎与残玉中的低语同源。'
    );
  });

  it('章号上界：重新生成早期章时后文事实不倒灌（#163 review P1-1）', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 1, category: 'injury', content: '左臂负伤。' });
    await seedCharacterState(request, book, { name: '陆沉舟', chapter: 9, category: 'injury', content: '伤势痊愈。' });
    await seedRelation(request, book, { fromName: '陆沉舟', toName: '苏晚', relation: '道侣', chapter: 8 });
    await seedTimelineEvent(request, book, { chapter: 1, title: '第一章事件' });
    await seedTimelineEvent(request, book, { chapter: 7, title: '第七章事件' });
    await seedForeshadow(request, book, { title: '第1章埋设', plantedChapter: 1, targetChapter: 5 });
    await seedForeshadow(request, book, { title: '第6章埋设', plantedChapter: 6, targetChapter: 12 });

    // 以第 3 章为目标重生成：第 5/7/8/9 章的事实一律不可见
    const snapshot = buildFactSnapshot(db, book, 3);
    expect(snapshot.states.map((state) => state.content)).toEqual(['左臂负伤。']);
    expect(snapshot.relations).toHaveLength(0);
    expect(snapshot.events.map((event) => event.title)).toEqual(['第一章事件']);
    expect(snapshot.foreshadows.map((item) => item.title)).toEqual(['第1章埋设']);
  });
});

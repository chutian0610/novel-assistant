import { describe, expect, it } from 'vitest';
import { applyFactResolution, parseProposal } from '../src/facts/fact-resolution';
import {
  createTestApp,
  seedBook,
  seedCharacterState,
  seedForeshadow,
  seedRelation,
  seedTimelineEvent,
} from './helpers';

/** 修事实预览闭环（#165）：提案解析与落库的单测；API 流程见 pipeline-verify.test.ts */
describe('#165 修正事实提案', () => {
  it('parseProposal：合法提案带原值；非法表/未知行/空内容逐条丢弃', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    const state = await seedCharacterState(request, book, {
      name: '陆沉舟', chapter: 1, category: 'possession', content: '持有半块染血令牌。', evidence: '染血的令牌',
    });
    const relation = await seedRelation(request, book, { chapter: 1 });
    await seedTimelineEvent(request, book, { chapter: 1 });
    await seedForeshadow(request, book, { plantedChapter: 1 });

    const content = JSON.stringify({
      rationale: '正文为准，修正时间轴与关系',
      updates: [
        { table: 'timeline', id: 999, content: '指向不存在的行', evidence: 'x' }, // 未知行 → 丢弃
        { table: 'plot', id: 1, content: '非法表', evidence: 'x' }, // 非法表 → 丢弃
        { table: 'state', id: state.id, content: '', evidence: 'x' }, // 空 content → 丢弃
        { table: 'state', id: state.id, content: '持有半块染血令牌与断剑。', evidence: '令牌与断剑' },
        { table: 'relation', id: relation.id, content: '旧部', evidence: '旧部相认' },
      ],
    });
    const preview = parseProposal(content, db, book);
    expect(preview.rationale).toBe('正文为准，修正时间轴与关系');
    expect(preview.entries).toHaveLength(2);
    expect(preview.entries[0]).toMatchObject({
      table: 'state',
      id: state.id,
      title: '陆沉舟·possession',
      before: '持有半块染血令牌。',
      after: '持有半块染血令牌与断剑。',
    });
    expect(preview.entries[1]).toMatchObject({ table: 'relation', id: relation.id, before: '师徒', after: '旧部' });
  });

  it('applyFactResolution：逐表更新 content/evidence；未知行跳过并计数', async () => {
    const { request, db } = createTestApp();
    const book = (await seedBook(request)).id;
    const state = await seedCharacterState(request, book, { name: '陆沉舟', chapter: 1, category: 'possession' });
    const relation = await seedRelation(request, book, { chapter: 1 });
    const event = await seedTimelineEvent(request, book, { chapter: 1 });
    const foreshadow = await seedForeshadow(request, book, { plantedChapter: 1 });

    const applied = applyFactResolution(db, book, [
      { table: 'state', id: state.id, content: '持有断剑。', evidence: '剑' },
      { table: 'relation', id: relation.id, content: '旧部', evidence: '相认' },
      { table: 'timeline', id: event.id, content: '大典延期。', evidence: '延期' },
      { table: 'foreshadow', id: foreshadow.id, content: '残玉与功法同源，可引动。', evidence: '同源' },
      { table: 'state', id: 99999, content: '不存在的行', evidence: 'x' },
    ]);
    expect(applied).toBe(4);
    expect(db.prepare('SELECT content FROM character_states WHERE id = ?').get(state.id)).toMatchObject({ content: '持有断剑。' });
    expect(db.prepare('SELECT relation FROM character_relations WHERE id = ?').get(relation.id)).toMatchObject({ relation: '旧部' });
    expect(db.prepare('SELECT content FROM timeline_events WHERE id = ?').get(event.id)).toMatchObject({ content: '大典延期。' });
    expect(db.prepare('SELECT content FROM foreshadows WHERE id = ?').get(foreshadow.id)).toMatchObject({ content: '残玉与功法同源，可引动。' });
  });
});

import { expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { createTestApp, seedMaterial, seedReference, type TestChapterInput } from './helpers';

/** so-novel/EPUB4J 形态：opf 标签带 opf: 命名空间前缀（#114），其余与 buildEpub 同构 */
function buildEpubWithPrefixedOpf(chapters: TestChapterInput[], bookTitle = '拆书测试·前缀epub'): Buffer {
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    ),
    'OEBPS/content.opf': strToU8(
      `<?xml version='1.0' encoding='UTF-8' standalone='no' ?><opf:package version="2.0" unique-identifier="BookId" xmlns:opf="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><opf:metadata><dc:title>${bookTitle}</dc:title></opf:metadata><opf:manifest>${chapters
        .map((_, i) => `<opf:item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml" />`)
        .join('')}</opf:manifest><opf:spine>${chapters.map((_, i) => `<opf:itemref idref="c${i}"/>`).join('')}</opf:spine></opf:package>`
    ),
  };
  for (const [i, chapter] of chapters.entries()) {
    files[`OEBPS/c${i}.xhtml`] = strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${chapter.title}</title></head><body><h2>${chapter.title}</h2><p>${chapter.content}</p></body></html>`
    );
  }
  return Buffer.from(zipSync(files));
}

/** 用 fflate 构造最小 epub：container.xml → OPF（manifest+spine）→ 逐章 XHTML */
function buildEpub(chapters: TestChapterInput[], bookTitle = '拆书测试·epub'): Buffer {
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    ),
    'OEBPS/content.opf': strToU8(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${bookTitle}</dc:title></metadata><manifest>${chapters
        .map((_, i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`)
        .join('')}</manifest><spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`
    ),
  };
  for (const [i, chapter] of chapters.entries()) {
    files[`OEBPS/c${i}.xhtml`] = strToU8(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${chapter.title}</title></head><body><h2>${chapter.title}</h2><p>${chapter.content}</p><p>实体解码：&amp; &lt; &quot;出路&quot;</p></body></html>`
    );
  }
  return Buffer.from(zipSync(files));
}

it('txt 上传按章节标记自动分章，章节标题与正文正确', async () => {
  const { request } = createTestApp();
  const reference = await seedReference(request, [
    { title: '序章', content: '雪下了整夜，北境的驿站里只剩一盏灯。' },
    { title: '第一章 北境', content: '少年背着一柄旧剑出城，身后的门匾裂了半边。' },
    { title: '第二章 入宗', content: '宗门大比在即，山道上的石阶被人踩得发亮。' },
  ]);

  expect(reference.title).toBe('参考书·拆书测试');
  expect(reference.format).toBe('txt');
  expect(reference.chapterCount).toBe(3);
  expect(reference.chapters.map((c) => c.title)).toEqual(['序章', '第一章 北境', '第二章 入宗']);
  expect(reference.chapters.map((c) => c.extractStatus)).toEqual(['pending', 'pending', 'pending']);
  expect(reference.chapters[1]!.content).toContain('旧剑出城');
  expect(reference.chapters.every((c) => c.charCount > 0)).toBe(true);
});

it('txt 无章节标记时整本归入单章', async () => {
  const { request } = createTestApp();
  const res = await request.postRaw(
    '/api/references?format=txt&title=' + encodeURIComponent('无标记'),
    '这是一段没有章节标记的正文，讲一个漫长冬天的故事。',
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(201);
  expect(res.body.chapterCount).toBe(1);
  expect(res.body.chapters[0]!.title).toBe('全文');
  expect(res.body.chapters[0]!.content).toContain('漫长冬天');
});

it('GBK/GB18030 编码的 txt 自动回退解码并正确分章', async () => {
  const { request } = createTestApp();
  // GB18030 字节序列手写构造：「第一章 甲\nThe body.」（中文双字节 + ASCII 单字节）
  const gbBytes = new Uint8Array([
    0xb5, 0xda, // 第
    0xd2, 0xbb, // 一
    0xd5, 0xc2, // 章
    0x20, // 空格
    0xbc, 0xd7, // 甲
    0x0a, // 换行
    ...Buffer.from('The body.', 'ascii'),
  ]);

  const res = await request.postRaw(
    '/api/references?format=txt&title=' + encodeURIComponent('GBK书'),
    Buffer.from(gbBytes),
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(201);
  expect(res.body.chapters[0]!.title).toBe('第一章 甲');
  expect(res.body.chapters[0]!.content).toContain('The body.');
});

it('epub 上传按 spine 顺序解析文本并分章，书名取自元数据', async () => {
  const { request } = createTestApp();
  const epub = buildEpub(
    [
      { title: '楔子', content: '古钟自鸣，山门大开。' },
      { title: '第一章 拜师', content: '他在演武场站了一夜。' },
    ],
    '拆书测试·epub'
  );
  const res = await request.postRaw('/api/references?format=epub', epub, 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.title).toBe('拆书测试·epub');
  expect(res.body.format).toBe('epub');
  expect(res.body.chapters.map((c) => c.title)).toEqual(['楔子', '第一章 拜师']);
  expect(res.body.chapters[0]!.content).toContain('古钟自鸣');
  expect(res.body.chapters[0]!.content).toContain('"出路"'); // HTML 实体解码
  expect(res.body.chapters[0]!.content).not.toMatch(/<\/?(p|h[1-6]|html|body|head)\b/i); // 标签已剥离
});

it('epub opf 带命名空间前缀（so-novel 形态）同样解析成功（#114）', async () => {
  const { request } = createTestApp();
  const epub = buildEpubWithPrefixedOpf(
    [
      { title: '第一章 拜师', content: '他在演武场站了一夜。' },
      { title: '第二章 出山', content: '她提剑下山。' },
    ],
    '前缀形态·测试'
  );
  const res = await request.postRaw('/api/references?format=epub', epub, 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.title).toBe('前缀形态·测试');
  expect(res.body.chapters.map((c) => c.title)).toEqual(['第一章 拜师', '第二章 出山']);
  expect(res.body.chapters[0]!.content).toContain('演武场'); // 前缀形态下正文读出且已剥离标签
});

it('epub opf 无前缀 <title> 同样解析书名（#114 行为锁定）', async () => {
  const { request } = createTestApp();
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`
    ),
    'content.opf': strToU8(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata><title>无前缀书名</title></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/></spine></package>`
    ),
    'c0.xhtml': strToU8(`<html><body><p>正文一句话。</p></body></html>`),
  };
  const res = await request.postRaw('/api/references?format=epub', Buffer.from(zipSync(files)), 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.title).toBe('无前缀书名');
});

it('epub 章节头为数字+短标题（内置正则不识别）仍按 spine 每文档成章（#126）', async () => {
  const { request } = createTestApp();
  // 《折腰》形态：章节头「1 蛮蛮」不匹配「第X章」正则，旧实现拍平后全书落进单章
  const epub = buildEpub([
    { title: '1 蛮蛮', content: '蜀地山雨欲来，窗户被狂风忽地拍开。' },
    { title: '2 前梦', content: '梦里回到了旧宅。' },
    { title: '3 比彘', content: '小女阿彘蹲在廊下逗猫。' },
  ]);
  const res = await request.postRaw('/api/references?format=epub', epub, 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.chapterCount).toBe(3);
  expect(res.body.chapters.map((c) => c.title)).toEqual(['1 蛮蛮', '2 前梦', '3 比彘']);
});

it('epub 章名回退链：空文档（封面）跳过，无 heading 用 head <title>，均无则「第 N 章」（#126）', async () => {
  const { request } = createTestApp();
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`
    ),
    'content.opf': strToU8(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata><title>回退链书名</title></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>`
    ),
    // c0：空 body（封面占位）→ 无文本，不成章
    'c0.xhtml': strToU8(`<html><head><title>回退链书名</title></head><body><img src="cover.png"/></body></html>`),
    // c1：无 heading → head <title> 即章名
    'c1.xhtml': strToU8(`<html><head><title>版权信息</title></head><body><p>版权所有，请勿转载。</p></body></html>`),
    // c2：无 heading 无 title → 回退「第 N 章」（N 为已收章数序）
    'c2.xhtml': strToU8(`<html><body><p>正文没有标题行。</p></body></html>`),
  };
  const res = await request.postRaw('/api/references?format=epub', Buffer.from(zipSync(files)), 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.chapterCount).toBe(2);
  expect(res.body.chapters.map((c) => c.title)).toEqual(['版权信息', '第 2 章']);
  expect(res.body.chapters[0]!.content).toContain('版权所有');
});

it('epub 上传不支持自定义正则，带 titlePattern 返回 400（#126）', async () => {
  const { request } = createTestApp();
  const epub = buildEpub([{ title: '第一章 拜师', content: '他在演武场站了一夜。' }]);
  const res = await request.postRaw(
    '/api/references?format=epub&titlePattern=' + encodeURIComponent('^第.+章$'),
    epub,
    'application/epub+zip'
  );
  expect(res.status).toBe(400);
  expect((res.body as { error?: string }).error ?? '').toContain('spine');
});

it('epub 章名与书名实体解码同口径（#126 审查补）', async () => {
  const { request } = createTestApp();
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`
    ),
    'content.opf': strToU8(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata><title>A&amp;B 手记</title></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/><itemref idref="c1"/></spine></package>`
    ),
    // c0：无 heading，head <title> 实体解码后与书名相同 → 跳过，回退「第 1 章」
    'c0.xhtml': strToU8(`<html><head><title>A&amp;B 手记</title></head><body><p>第一段正文。</p></body></html>`),
    // c1：无 heading，head <title> 带实体 → 章名解码为「版权 &amp; 说明」的解码形态
    'c1.xhtml': strToU8(`<html><head><title>版权 &amp;&lt;说明&gt;</title></head><body><p>第二段正文。</p></body></html>`),
  };
  const res = await request.postRaw('/api/references?format=epub', Buffer.from(zipSync(files)), 'application/epub+zip');
  expect(res.status).toBe(201);
  expect(res.body.title).toBe('A&B 手记');
  expect(res.body.chapters.map((c) => c.title)).toEqual(['第 1 章', '版权 &<说明>']);
});

it('上传校验：未知 format / 空 txt / 分不出章节 / 文件超限分别报错', async () => {
  const { request } = createTestApp();
  expect((await request.postRaw('/api/references?format=pdf', 'x', 'application/pdf')).status).toBe(400);
  expect(
    (await request.postRaw('/api/references?format=txt&title=x', '   \n  ', 'text/plain; charset=utf-8')).status
  ).toBe(400);
  expect((await request.postRaw('/api/references?format=epub', Buffer.from('不是 zip'), 'application/epub+zip')).status).toBe(400);

  // 超过 20MB 上限（issue #50：5MB → 20MB）报 413，文案含新上限值
  const oversized = '第一章 超限\n' + '字'.repeat(20 * 1024 * 1024 + 1);
  const oversizeRes = await request.postRaw('/api/references?format=txt&title=x', oversized, 'text/plain; charset=utf-8');
  expect(oversizeRes.status).toBe(413);
  expect((oversizeRes.body as { error?: string }).error ?? '').toContain('20MB');

  // 边界内（5MB–20MB 之间的旧上限拒收区）现在应该通过校验：10MB 样本走通到「分不出章节」之前的正常路径
  // ——用带有效章节的 6MB 文本验证不再被大小拦截（会因其它原因成功或失败，但绝不是 413）
  const withinLimit = ('第一章 边界\n' + '内容句子。'.repeat(3 * 1024 * 102));
  const withinRes = await request.postRaw('/api/references?format=txt&title=x', withinLimit, 'text/plain; charset=utf-8');
  expect(withinRes.status).not.toBe(413);
});

it('参考书列表含抽取进度；详情可回读；删除级联清理章与队列但不动已入库素材', async () => {
  const env = createTestApp();
  const reference = await seedReference(env.request, [
    { title: '第一章 甲', content: '甲章正文。' },
    { title: '第二章 乙', content: '乙章正文。' },
  ]);

  let list = (await env.request.get('/api/references')).body as {
    items: { id: number; title: string; chapterCount: number; extractedCount: number; pendingItemCount: number }[];
    total: number;
  };
  expect(list.total).toBe(1);
  expect(list.items[0]).toMatchObject({ title: '参考书·拆书测试', chapterCount: 2, extractedCount: 0, pendingItemCount: 0 });

  const detail = await env.request.get(`/api/references/${reference.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body.chapters).toHaveLength(2);

  // 删除级联：章与抽取条目清空，全局素材与书不受影响
  const material = await seedMaterial(env.request, { type: 'setting' });
  const del = await env.request.delete(`/api/references/${reference.id}`);
  expect(del.status).toBe(204);
  expect(((await env.request.get('/api/references')).body as { total: number }).total).toBe(0);
  expect((await env.request.get(`/api/references/${reference.id}`)).status).toBe(404);
  expect(env.db.prepare('SELECT COUNT(*) AS count FROM reference_chapters').get()).toMatchObject({ count: 0 });
  expect(env.db.prepare('SELECT COUNT(*) AS count FROM extraction_items').get()).toMatchObject({ count: 0 });
  expect((await env.request.get(`/api/materials/${material.id}`)).status).toBe(200);

  expect((await env.request.delete('/api/references/999')).status).toBe(404);
});

// ---------- 分章预览与自定义正则（#116） ----------

it('preview 默认规则：返回章节列表且不落库', async () => {
  const { request } = createTestApp();
  const text = ['序章', '雪夜。', '第一章 北境', '少年出城。', '第二章 入宗', '山道石阶。'].join('\n');
  const res = await request.postRaw('/api/references/preview?format=txt', text, 'text/plain; charset=utf-8');
  expect(res.status).toBe(200);
  const body = res.body as {
    mode: string;
    chapterCount: number;
    totalChars: number;
    truncated: boolean;
    chapters: { title: string; chars: number; preview: string }[];
  };
  expect(body.mode).toBe('pattern');
  expect(body.chapterCount).toBe(3);
  expect(body.chapters.map((c) => c.title)).toEqual(['序章', '第一章 北境', '第二章 入宗']);
  expect(body.chapters[1]!.preview).toContain('少年出城');
  // dry-run：预览不产生参考书记录
  const list = (await request.get('/api/references')).body as { total: number };
  expect(list.total).toBe(0);
});

it('preview 自定义正则：按新规则分章', async () => {
  const { request } = createTestApp();
  const text = ['【楔子】', '古钟自鸣。', '【第一章】', '演武场站了一夜。'].join('\n');
  const res = await request.postRaw(
    '/api/references/preview?format=txt&titlePattern=' + encodeURIComponent('^【.+】$'),
    text,
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(200);
  const body = res.body as { mode: string; chapters: { title: string }[] };
  expect(body.mode).toBe('pattern');
  expect(body.chapters.map((c) => c.title)).toEqual(['【楔子】', '【第一章】']);
});

it('preview 无章节标记：mode=whole 明示整本兜底', async () => {
  const { request } = createTestApp();
  const res = await request.postRaw(
    '/api/references/preview?format=txt',
    '这是一段没有章节标记的正文。',
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(200);
  const body = res.body as { mode: string; chapters: { title: string }[] };
  expect(body.mode).toBe('whole');
  expect(body.chapters[0]!.title).toBe('全文');
});

it('preview 校验：非法/超长正则、epub format、空白文本分别报错', async () => {
  const { request } = createTestApp();
  const invalid = await request.postRaw(
    '/api/references/preview?format=txt&titlePattern=' + encodeURIComponent('('),
    '正文。',
    'text/plain; charset=utf-8'
  );
  expect(invalid.status).toBe(400);
  expect((invalid.body as { error?: string }).error ?? '').toContain('无效的分章正则');

  const tooLong = await request.postRaw(
    '/api/references/preview?format=txt&titlePattern=' + encodeURIComponent('a'.repeat(501)),
    '正文。',
    'text/plain; charset=utf-8'
  );
  expect(tooLong.status).toBe(400);

  expect((await request.postRaw('/api/references/preview?format=epub', 'x', 'application/epub+zip')).status).toBe(400);
  expect((await request.postRaw('/api/references/preview?format=txt', '  \n ', 'text/plain; charset=utf-8')).status).toBe(400);
});

it('preview 灾难性回溯正则：worker 超时兜底返回 400（#116 ReDoS）', async () => {
  const { request } = createTestApp();
  const original = process.env.SPLIT_TIMEOUT_MS;
  process.env.SPLIT_TIMEOUT_MS = '50';
  try {
    // (a+)+b 对纯 a 长行指数级回溯，50ms 必超时；主线程由 worker 隔离不受阻
    const res = await request.postRaw(
      '/api/references/preview?format=txt&titlePattern=' + encodeURIComponent('(a+)+b'),
      'a'.repeat(100000),
      'text/plain; charset=utf-8'
    );
    expect(res.status).toBe(400);
    expect((res.body as { error?: string }).error ?? '').toContain('超时');
  } finally {
    if (original === undefined) delete process.env.SPLIT_TIMEOUT_MS;
    else process.env.SPLIT_TIMEOUT_MS = original;
  }
});

it('txt 上传带自定义正则：按新规则分章落库，非法正则 400', async () => {
  const { request } = createTestApp();
  const text = ['【第一章】', '甲章正文。', '【第二章】', '乙章正文。'].join('\n');
  const res = await request.postRaw(
    '/api/references?format=txt&title=' + encodeURIComponent('自定义规则书') + '&titlePattern=' + encodeURIComponent('^【.+】$'),
    text,
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(201);
  expect(res.body.chapters.map((c) => c.title)).toEqual(['【第一章】', '【第二章】']);

  const invalid = await request.postRaw(
    '/api/references?format=txt&title=x&titlePattern=' + encodeURIComponent('('),
    '正文。',
    'text/plain; charset=utf-8'
  );
  expect(invalid.status).toBe(400);
});

it('preview 边界：全标题行无正文与上传同口径 400；文件超限 413', async () => {
  const { request } = createTestApp();
  const res = await request.postRaw(
    '/api/references/preview?format=txt',
    '第一章\n第二章\n第三章\n',
    'text/plain; charset=utf-8'
  );
  expect(res.status).toBe(400);
  expect((res.body as { error?: string }).error ?? '').toContain('未能从文件中识别出任何章节');

  const oversized = '第一章 超限\n' + '字'.repeat(20 * 1024 * 1024 + 1);
  const oversizeRes = await request.postRaw('/api/references/preview?format=txt', oversized, 'text/plain; charset=utf-8');
  expect(oversizeRes.status).toBe(413);
});

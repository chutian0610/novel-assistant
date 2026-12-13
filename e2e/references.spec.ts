import { Buffer } from 'node:buffer';
import { test, expect } from '@playwright/test';
import { api, markAllChaptersDone, seedExtractedChapter } from './helpers';

/** 拆书上传：txt 预览分章 → 规则切换预览失效 → 全文兜底提示 → 确认上传（#116） */
test('txt 上传：预览分章 → 确认上传 → 列表可见', async ({ page }) => {
  await page.goto('/#/references');

  // 未选文件：直传形态（无预览入口）
  await expect(page.getByRole('button', { name: '上传并分章' })).toBeVisible();
  await expect(page.getByRole('button', { name: '预览分章' })).toHaveCount(0);

  // 选 txt 后进入预览流程：未预览前「确认上传」保持禁用
  const txt = ['序章', '雪夜。', '第一章 北境', '少年出城。', '第二章 入宗', '山道石阶。'].join('\n');
  await page.setInputFiles('input[type=file]', { name: 'e2e拆书.txt', mimeType: 'text/plain', buffer: Buffer.from(txt, 'utf-8') });
  await expect(page.getByRole('button', { name: '确认上传' })).toBeDisabled();
  await page.getByPlaceholder('书名（txt 必填，epub 可留空自动读取）').fill('e2e拆书预览');

  // 默认规则预览：识别到 3 章
  await page.getByRole('button', { name: '预览分章' }).click();
  await expect(page.locator('.split-preview-head')).toContainText('识别到 3 章');
  await expect(page.locator('.split-preview-item')).toHaveCount(3);

  // 换文件 → 预览立即失效，上传重新禁用
  await page.setInputFiles('input[type=file]', { name: 'e2e拆书2.txt', mimeType: 'text/plain', buffer: Buffer.from(txt, 'utf-8') });
  await expect(page.locator('.split-preview')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '确认上传' })).toBeDisabled();

  // 改规则 → 预览立即失效，上传重新禁用
  await page.locator('label', { hasText: '自定义正则' }).click();
  await expect(page.getByRole('button', { name: '确认上传' })).toBeDisabled();
  await expect(page.locator('.split-preview')).toHaveCount(0);

  // 自定义正则不命中 → 「全文」兜底警示
  await page.getByPlaceholder('自定义正则，如 ^【.+】$（整行匹配，命中行即章题，不区分大小写）').fill('^【.+】$');
  await page.getByRole('button', { name: '预览分章' }).click();
  await expect(page.locator('.split-preview-head')).toContainText('未识别到章节标记');

  // 切回默认规则重预览 → 确认上传 → 列表出现新书
  await page.locator('label', { hasText: '默认规则' }).click();
  await page.getByRole('button', { name: '预览分章' }).click();
  await expect(page.locator('.split-preview-head')).toContainText('识别到 3 章');
  await page.getByRole('button', { name: '确认上传' }).click();
  const newCard = page.locator('.material-card').filter({ hasText: 'e2e拆书预览' });
  await expect(newCard).toBeVisible();
  // 空闲态无「抽取中」徽章（extracting 字段的渲染路径，#120）
  await expect(newCard.locator('.badge-ok')).toHaveCount(0);

  // 清理测试书
  const ctx = await api();
  const list = await (await ctx.get('/api/references')).json();
  for (const book of list.items as { id: number; title: string }[]) {
    if (book.title === 'e2e拆书预览') await ctx.delete(`/api/references/${book.id}`);
  }
  await ctx.dispose();
});

/** epub 走原有直传路径（无预览），锁定双格式入口（#116） */
test('epub 上传：无预览直接「上传并分章」', async ({ page }) => {
  await page.goto('/#/references');
  // 最小 zip（epub）在浏览器侧不易构造，改用服务端校验路径：非 zip 内容报错即可锁定交互入口
  await page.setInputFiles('input[type=file]', { name: 'e2e拆书.epub', mimeType: 'application/epub+zip', buffer: Buffer.from('不是 zip', 'utf-8') });
  await page.getByRole('button', { name: '上传并分章' }).click();
  await expect(page.locator('.error-text').first()).toContainText('无法解析 epub');
});

/** 详情页自动刷新（#118）：他处（另一标签页）拆完一章落库后，本页 3s 轮询探测到计数变化自动对齐，
 * 全部抽完后轮询自动停（无持续请求）。LLM 未配置走不了真实抽取，直库标记 done + 插队列条目模拟落库效果。 */
test('拆书详情页：他处变更自动刷新，抽完停轮（#118）', async ({ page }) => {
  const ctx = await api();
  const txt = ['序章', '雪夜。', '第一章 北境', '少年出城。'].join('\n');
  const book = await (await ctx.post('/api/references?format=txt&title=e2e轮询书', { data: Buffer.from(txt, 'utf-8') })).json();

  try {
    await page.goto(`/#/references/${book.id}`);
    await expect(page.getByText('已抽取 0 章')).toBeVisible();
    // 空闲态无「抽取中」徽章（extracting 字段的渲染路径，#120）
    await expect(page.getByText('抽取中')).toHaveCount(0);

    // 模拟另一标签拆完「序章」落库：章节标 done + 一条 pending 队列条目
    seedExtractedChapter(book.id, 1, 'e2e轮询条目');

    // 轮询自动对齐：进度 + 确认队列都更新（3s 间隔 + 余量）
    await expect(page.getByText('已抽取 1 章')).toBeVisible({ timeout: 8_000 });
    await expect(page.getByRole('heading', { name: '确认队列（1）' })).toBeVisible();

    // 拆完最后一章 → 页面对齐到 2/2，轮询收尾停止
    markAllChaptersDone(book.id);
    await expect(page.getByText('已抽取 2 章')).toBeVisible({ timeout: 8_000 });

    let pollRequests = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/references')) pollRequests += 1;
    });
    await page.waitForTimeout(8_000); // 覆盖至少两个轮询间隔，断言静默
    expect(pollRequests).toBe(0);
  } finally {
    await ctx.delete(`/api/references/${book.id}`);
    await ctx.dispose();
  }
});

/** 拆书后台化（#124）：发起走 202 + 服务端 worker,e2e 实例无 LLM → 任务 failed 收尾,错误信息数秒内可见;
 * 收尾后「开始抽取」按钮恢复(不残留抽取中),可直接重试 */
test('拆书发起后台任务：无 LLM 时任务失败可见、按钮恢复可重试（#124）', async ({ page }) => {
  const ctx = await api();
  const txt = ['序章', '雪夜。'].join('\n');
  const book = await (await ctx.post('/api/references?format=txt&title=e2e后台任务书', { data: Buffer.from(txt, 'utf-8') })).json();

  try {
    await page.goto(`/#/references/${book.id}`);
    await expect(page.getByText('已抽取 0 章')).toBeVisible();

    await page.getByRole('button', { name: '开始逐章抽取' }).click();
    // worker failed 收尾(路由未配置) → 汇总文案可见
    await expect(page.getByText(/抽取任务失败/)).toBeVisible({ timeout: 10_000 });
    // 收尾后发起按钮恢复
    await expect(page.getByRole('button', { name: '开始逐章抽取' })).toBeVisible();
    // 详情/列表不残留「抽取中」
    await expect(page.getByText('抽取中')).toHaveCount(0);
  } finally {
    await ctx.delete(`/api/references/${book.id}`);
    await ctx.dispose();
  }
});

/** 确认队列批量通过（#128）：直库 seed 两条 pending 条目 → 「全部通过」→ ConfirmDialog 模态确认（D8 体系，
 * 语义锚断言）→ 队列清空 + 结果消息 */
test('确认队列批量通过：一键入库全部条目（#128）', async ({ page }) => {
  const ctx = await api();
  const txt = ['序章', '雪夜。', '第一章 北境', '少年出城。'].join('\n');
  const book = await (await ctx.post('/api/references?format=txt&title=e2e批量入库书', { data: Buffer.from(txt, 'utf-8') })).json();

  try {
    seedExtractedChapter(book.id, 1, 'e2e批量条目甲');
    seedExtractedChapter(book.id, 2, 'e2e批量条目乙');

    await page.goto(`/#/references/${book.id}`);
    await expect(page.getByRole('heading', { name: '确认队列（2）' })).toBeVisible({ timeout: 8_000 });

    await page.getByRole('button', { name: /全部通过（2）/ }).click();
    // ConfirmDialog 模态（D8）：语义锚 = modal-panel 内可见文本 + 确认按钮，不用原生 dialog 钩子
    await expect(page.locator('.modal-panel').getByText('将一次性入库 2 条待确认素材')).toBeVisible();
    await page.locator('.modal-panel').getByRole('button', { name: '全部通过' }).click();
    await expect(page.getByRole('heading', { name: '确认队列（0）' })).toBeVisible();
    await expect(page.getByText('批量入库 2 条。')).toBeVisible();
  } finally {
    await ctx.delete(`/api/references/${book.id}`);
    await ctx.dispose();
  }
});

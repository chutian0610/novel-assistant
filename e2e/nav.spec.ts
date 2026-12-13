import { test, expect } from '@playwright/test';
import { createBook, deleteBook, seedSuspension } from './helpers';

test('书内二级导航：active 态 + 侧栏挂起徽标 + 近 5 本快切（#71）', async ({ page }) => {
  const bookA = await createBook('e2e导航书甲');
  const bookB = await createBook('e2e导航书乙');
  seedSuspension(bookA, 1, 2);

  await page.goto(`/#/books/${bookA}/writing`);
  // 二级 tab 挂 7 个书内页，当前页高亮
  await expect(page.locator('.book-nav-item')).toHaveCount(7);
  await expect(page.locator('.book-nav-item.active')).toHaveText('写作台');
  // 侧栏书内上下文：本书名 + 红色挂起徽标（计数来自 pending total）
  await expect(page.locator('.sidebar-book-title')).toHaveText('e2e导航书甲');
  await expect(page.locator('.nav-badge-alert')).toHaveText('挂起 2');
  // 无占位导航与开发脚注（F4/F5）
  await expect(page.locator('.nav-item.disabled')).toHaveCount(0);
  await expect(page.getByText('V1 · 骨架')).toHaveCount(0);

  // 近 5 本快切：切到乙书 → 回写作台、徽标归零非警示态（F29）
  await page.locator('.sidebar-book-switch').selectOption({ label: 'e2e导航书乙' });
  await expect(page).toHaveURL(new RegExp(`/books/${bookB}/writing`));
  await expect(page.locator('.book-nav-item.active')).toHaveText('写作台');
  const badge = page.locator('.nav-badge');
  await expect(badge).toHaveText('挂起 0');
  await expect(badge).not.toHaveClass(/nav-badge-alert/);

  await deleteBook(bookA);
  await deleteBook(bookB);
});

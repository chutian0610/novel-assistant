import { test, expect } from '@playwright/test';

test('测试连通：有未保存修改时前端拦截提示，不发 /test 请求（#102）', async ({ page }) => {
  // 不预置数据：库里 outline 未指派供应商，若拦截失效将收到 409「尚未配置」文案，与前端指引文案互斥
  // 依赖种子 outline enabled=1（schema.ts 种子行走列默认），否则 setChecked(false) 成 no-op
  await page.goto('/#/settings');
  const outlineRow = page.locator('.route-row').filter({ hasText: '大纲' });

  // 制造未保存改动：切换启用勾选
  const enable = outlineRow.getByRole('checkbox');
  await enable.setChecked(false);
  await expect(outlineRow.getByText('未保存', { exact: true })).toBeVisible();

  // 点测试：应显示前端指引而非 409 文案
  await outlineRow.getByRole('button', { name: '测试连通' }).click();
  await expect(outlineRow.locator('.error-text')).toContainText('有未保存的修改');

  // 保存全部后提示消失，再点测试会真实发请求（此处只验证提示被清）
  await page.getByRole('button', { name: '保存全部' }).click();
  await expect(outlineRow.locator('.error-text')).toHaveCount(0);
  // 还原启用态，不影响其他用例
  await enable.setChecked(true);
  await page.getByRole('button', { name: '保存全部' }).click();
  await expect(outlineRow.getByText('未保存', { exact: true })).toHaveCount(0);
});

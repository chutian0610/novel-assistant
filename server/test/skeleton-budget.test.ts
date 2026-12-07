import { describe, expect, it } from 'vitest';
import { resolvePreviewChars } from '../src/references/extract';

describe('骨骼提取 prompt 预算（issue #52）', () => {
  it('章数少时给足额预览字数（400）', () => {
    // 10 章 × (400+20) = 4200 << 24000 预算
    expect(resolvePreviewChars(10)).toBe(400);
  });

  it('60 章满编时仍在预算内（60×420=25200 略超→按比例略缩）', () => {
    const chars = resolvePreviewChars(60);
    expect(chars).toBeLessThanOrEqual(400);
    expect(chars).toBeGreaterThanOrEqual(120);
    // 缩减后总 digest 不超预算
    expect(60 * (chars + 20)).toBeLessThanOrEqual(24_000);
  });

  it('极端章数按比例缩减但不低于下限 120', () => {
    // 1000 章时即使缩到下限也超预算——函数保底 120
    expect(resolvePreviewChars(1000)).toBe(120);
  });
});

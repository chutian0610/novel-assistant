import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ESM 卫生检查（#160）：生产 tsx 以纯 ESM 运行（package.json type: module），
// 源码里的 require( 调用在运行时才炸（require is not defined），而 vitest 的
// CJS 互操作让它在测试里能用——CI 无法经由行为测试锁死，只能扫源码。
// 唯一合法形态是 createRequire（显式 ESM 兼容桥）。
describe('ESM 卫生：server/src 无裸 require 调用（#160）', () => {
  it('src 下所有 .ts 文件不含 require( 调用', () => {
    const srcRoot = join(__dirname, '..', 'src');
    const offenders: string[] = [];

    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p);
        } else if (name.endsWith('.ts')) {
          const lines = readFileSync(p, 'utf-8').split('\n');
          lines.forEach((line, i) => {
            if (/\brequire\s*\(/.test(line) && !/createRequire/.test(line)) {
              offenders.push(`${p}:${i + 1}: ${line.trim()}`);
            }
          });
        }
      }
    };
    walk(srcRoot);

    expect(offenders).toEqual([]);
  });
});

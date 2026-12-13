import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ESM 卫生检查（#160）：生产 tsx 以纯 ESM 运行（package.json type: module），
// 源码里的 require( 调用在运行时才炸（require is not defined），而 vitest 的
// CJS 互操作让它在测试里能用——CI 无法经由行为测试锁死，只能扫源码。
// 唯一合法形态是 createRequire（显式 ESM 兼容桥）。
describe('ESM 卫生：server/src 无裸 require 调用（#160）', () => {
  it('src 下所有 .ts 文件不含 require( 调用', () => {
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    const offenders: string[] = [];

    const walk = (dir: string): void => {
      // withFileTypes：不跟随符号链接，与 architecture.test.ts 的目录遍历口径一致
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(p);
        } else if (dirent.name.endsWith('.ts')) {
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

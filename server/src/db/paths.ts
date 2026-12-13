import os from 'node:os';
import path from 'node:path';

/**
 * 生产库路径单点真相（#110/#112）：index.ts 的默认值与 reset-cli 的 prod scope 共用，
 * 改目录名只动这里。
 */
export const PRODUCTION_DB_PATH = path.join(os.homedir(), '.novel-assistant', 'data.sqlite');

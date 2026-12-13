'use strict';

// issue #116：用户自定义分章正则可能灾难性回溯（ReDoS），放独立线程执行，
// 主线程超时 terminate 兜底。入参 { raw, pattern }，出参命中行号数组。
// 纯 CJS 文件而非 eval worker：不依赖 tsx/vitest 的模块加载器注册。
const { parentPort, workerData } = require('node:worker_threads');

const re = new RegExp(workerData.pattern, 'i');
const matched = [];
const lines = String(workerData.raw).split(/\r?\n/);
for (let i = 0; i < lines.length; i += 1) {
  if (re.test(lines[i])) matched.push(i);
}
parentPort.postMessage(matched);

#!/usr/bin/env node
// 复盘守卫（chore/retro-guardrails）：并行 e2e / 残留 server 抢 8811/5176 会造成
// 挂起与成片假失败。npm pre 钩子在 test:e2e 前自动执行；占用即报可读错误退出，
// 不自动杀进程（误伤真实 dev 实例的代价大于手动清理）。
import net from 'node:net';

const ports = [8811, 5176];

async function isOccupied(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error) => resolve(error.code === 'EADDRINUSE'));
    server.once('listening', () => server.close(() => resolve(false)));
    server.listen(port);
  });
}

for (const port of ports) {
  if (await isOccupied(port)) {
    console.error(
      `端口 ${port} 已被占用——多半是残留的 e2e server / vite。先清理再跑：\n` +
        `  ss -tlnp | grep -E '8811|5176'   # 找占用进程\n` +
        `  kill <pid>                       # 手动结束\n` +
        `（npm run dev:isolated 用的 8801/5175 不受影响）`
    );
    process.exit(1);
  }
}
console.log('端口检查通过：8811 / 5176 空闲。');

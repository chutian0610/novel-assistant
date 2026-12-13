#!/usr/bin/env bash
# 生产实例启停管理（#108）：遵循 docs/dev-guide.md「长跑实验纪律」——
# setsid 脱离会话（nohup 挂会话下会随会话中断死）、日志写 data/、启动后健康检查轮询。
# 用法：npm run serve:start | serve:stop | serve:status（PORT 可用环境变量覆盖，默认 8788）
set -euo pipefail

# 一律以包根为工作目录（日志/锁文件/构建产物的相对路径不随调用位置漂移）
cd "$(dirname "$0")/.."

command -v curl >/dev/null 2>&1 || { echo "需要 curl（健康检查用），请先安装"; exit 1; }

LOG_FILE="data/serve.log"
LOCK_DIR="data/serve.lock"
PORT="${PORT:-8788}"
# 唯一锚点（#109 审查 P1-1）：生产入口带 --from-serve 参数，与 e2e:server / dev 的
# tsx server/src/index.ts / tsx watch server/src/index.ts 命令行区分开——三者同串，裸特征会误杀 e2e 后端
PROCESS_PATTERN='tsx server/src/index\.ts --from-serve'

health() { curl -sf --max-time 2 "http://localhost:${PORT}/health" >/dev/null 2>&1; }

server_pids() { pgrep -f "$PROCESS_PATTERN" || true; }

start() {
  local pids
  pids=$(server_pids)
  if [[ -n "$pids" ]]; then
    if health; then
      echo "已在运行：http://localhost:${PORT}（PID ${pids//$'\n'/ }），如需重启先 serve:stop"
      return 0
    fi
    echo "发现进程（PID ${pids//$'\n'/ }）但健康检查未通过——若刚执行 start 属仍在启动（等待即可）；若长期无响应则为僵死，serve:stop 清理后再试"
    return 1
  fi

  # start 互斥（#109 审查 P2-2）：build 阶段进程链不含特征，裸 pgrep 挡不住并发 start
  mkdir "$LOCK_DIR" 2>/dev/null || { echo "已有 serve:start 进行中（data/serve.lock 存在）；若确认无并发 start，手动 rmdir data/serve.lock"; exit 1; }
  trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

  echo "构建前端并启动生产实例（端口 ${PORT}）……"
  npm run build
  mkdir -p "$(dirname "$LOG_FILE")"
  # setsid 完全脱离会话；日志落 data/（/tmp 会被系统清理且进程死后无从诊断）。
  # 直接起 tsx 入口（带锚点参数），不走 npm start——避免第二次重复构建（#109 审查 P3-1）
  setsid env PORT="$PORT" NOVEL_ENV=production npx tsx server/src/index.ts --from-serve > "$LOG_FILE" 2>&1 < /dev/null &

  # 最坏耗时约 90s（30 轮 × 单轮最坏 2s curl 超时 + 1s sleep）
  for _ in $(seq 1 30); do
    if health; then
      pids=$(server_pids)
      echo "已启动：http://localhost:${PORT}（PID ${pids//$'\n'/ }，日志 data/serve.log）"
      return 0
    fi
    sleep 1
  done
  echo "启动失败（健康检查最多约 90s 未通过），查看 data/serve.log 排障"
  return 1
}

stop() {
  local pids
  pids=$(server_pids)
  if [[ -z "$pids" ]]; then
    echo "未在运行"
    return 0
  fi
  echo "停止生产实例（PID ${pids//$'\n'/ }）……"
  pkill -f "$PROCESS_PATTERN" || true
  for _ in $(seq 1 10); do
    [[ -z "$(server_pids)" ]] && break
    sleep 1
  done
  if [[ -n "$(server_pids)" ]]; then
    echo "警告：进程 10s 内未退出（PID $(server_pids | tr '\n' ' ')），强制清理"
    pkill -9 -f "$PROCESS_PATTERN" || true
    sleep 1
  fi
  if health; then
    echo "警告：端口 ${PORT} 仍有服务响应，请手动检查"
    return 1
  fi
  echo "已停止（端口 ${PORT} 已释放）"
}

status() {
  local pids
  pids=$(server_pids)
  if [[ -z "$pids" ]]; then
    echo "未运行"
    return 0
  fi
  if health; then
    echo "运行中：http://localhost:${PORT}（PID ${pids//$'\n'/ }，健康检查通过）"
  else
    echo "进程存活（PID ${pids//$'\n'/ }）但健康检查未通过——可能仍在启动或端口不一致"
    return 1
  fi
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *) echo "用法：bash scripts/serve.sh {start|stop|status}"; exit 1 ;;
esac

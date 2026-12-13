# novel-assistant

网文创作辅助工具（写作台 + 拆书 + 事实库 + 生成管线）的单上下文。本表只收项目特有的环境与数据术语；通用编程概念不收。环境细节见 [docs/dev-guide.md](docs/dev-guide.md)「环境与启动」。

## Language

**开发库**：
`npm run dev` 的默认 SQLite 库（`data/dev.sqlite`）——干净起点（演示/截图/排障基准），日常不装真实数据。
_Avoid_: 主库、默认库

**生产库**：
`npm start` / `npm run serve:start`（生产启动，`NOVEL_ENV=production`）的默认 SQLite 库（`~/.novel-assistant/data.sqlite`，#110）——正式使用的数据资产，与项目 checkout 分离；显式 `DB_PATH` 可覆盖。`npm run db:reset prod` 显式清理（不在 `all` 范围内）。
_Avoid_: 主库、用户库

**隔离实例**：
`npm run dev:isolated` 起的手动环境（后端 :8801 + 前端 :5175），使用**隔离库**——验收、试验、长跑实验的事实上的主力开发环境。
_Avoid_: 本地环境、测试环境、联调环境

**隔离库**：
**隔离实例**使用的持久 SQLite 库（`data/local.sqlite`），装真实数据（真书、真拆书、真实验产物）。
_Avoid_: 测试库

**临时库**：
单元测试（`server/test`）在系统临时目录创建、跑完即删的 SQLite 库——真隔离且短命，不落盘。
_Avoid_: mock 库、内存库

**e2e 库**：
Playwright 冒烟（`npm run test:e2e`）使用的持久 SQLite 库（`data/e2e.sqlite`）——每轮清空重建，用例经 API 自建数据、互不依赖。
_Avoid_: 冒烟库、UI 库

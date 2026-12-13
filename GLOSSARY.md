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

**书契约**：
一本书的四字段描述（title/genre/tone/promise，books 表）——生成管线与章纲展开的「这本书是什么」锚点。
_Avoid_: 书信息、书籍设定

**卷纲**：
挂卷的叙事弧线（title+summary，outlines 卷级），章纲挂其下。
_Avoid_: 卷大纲

**章纲**：
单章的一句话纲（title+summary，章级），状态机 draft→approved→locked；locked 后生成管线锁定输入。
_Avoid_: 章节大纲

**书级素材引用**：
素材库（全局 materials）与书的多对多引用（book_materials）——装填检索的书内素材范围由此圈定；引用挑选与拆书入库是两回事。
_Avoid_: 素材绑定、素材导入

**事实库**：
一本书的四张结构化事实表（角色状态/人物关系/时间轴/伏笔账本）——正文一致性的对照基准；本章新事实在该章 commit 后回灌，库中事实恒截至上一章。
_Avoid_: 设定库、知识库

**挂起**：
生成闸门暂停该章、向作者提交的审批请求（检测类/语义类）——是提请裁决而非错误；全部裁决后该章自动提交，此前正文编辑被冻结。
_Avoid_: 阻塞、报错、卡住

**检测闸门**：
8 维统计指标（词汇多样性/情绪密度/对白比例等）的达标闸门；不达标先内部修复轮，轮次用尽按当前轮建检测挂起。
_Avoid_: 质量检查、评分

**语义闸门**：
正文对照事实库的矛盾闸门；冲突逐条建语义挂起待作者裁决，绝不自动放行。
_Avoid_: 事实检查、AI 审稿

**注入视图**：
起草时装配的分层上下文——必带层（契约/偏好/大纲/近章摘要/角色运行时/事实快照）永不截断，相关层（书内素材检索）在预算内裁剪。
_Avoid_: prompt 模板、上下文拼装

**定向重写**：
按挂起项 quote 定位段落、携带矛盾说明与事实提示的定点重写修复路径；结果回闸门复检。
_Avoid_: 局部重生成、改写

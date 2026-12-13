# CODING_STANDARDS

两轴 review 的 Standards 轴读这里。机械类错误走自动检查（`npm run lint` / `typecheck` / CI），不在此重复；本文件只收**自动检查替代不了的判断题**。每条带实际案例（源自 #66 审查九票的十轮复盘，2026-12-13）。

## 1. mirror 副本双侧同 PR

`web/src/types.ts` 标注「镜像副本」的接口与 server 侧对应结构是手工双写，字段增删必须同一 PR 内两侧完成、镜像注释保留。判断点：注释消失、只改一侧、字段语义漂移。

- 案例：D1 加 `BatchRunSummary` 时漏镜像注释（Standards 轴抓出）；`autoResolved` 字段曾只在单侧声明导致 vue-tsc 报错。

## 2. 脚本批量改码后立即 typecheck

用脚本（python/python3 heredoc）批量编辑代码时，**每一批结束立即 `npm run typecheck`**，再发起下一批编辑。判断点：批量插入引入的新符号被同一脚本里更早写下的存在性断言/锚点打回（本会话三次），以及跨批次的模板结构破坏叠加（F23 两轮 details 编辑叠加出未闭合标签，vue-tsc 不报、e2e 挂起四十分钟——结构类断层由 ESLint essential 兜底，语义断层只有 typecheck 能兜）。

## 3. 比对逻辑与写入路径同口径

「草稿 vs 快照」「镜像 vs 源」之类的比对，其字段口径（trim、序列化、时区格式）必须与**写入路径**一致。判断点：比较两个由不同代码路径写出的值。

- 案例：RouteSection `isDirty` 比对原始 `draft.model` 而保存时发送 `model.trim()`——带空白保存后 dirty 圆点永真（Spec 轴抓出）。

## 4. spec 落 issue 正文，不建 spec 文件

功能的规格直接写进 GitHub issue 正文（Problem/Solution/Implementation/Testing/Out of Scope），随 PR 关闭；`docs/specs/` 只收**长跑实验方法论**的沉淀（如 V4），普通功能票不放。判断点：新增文档文件前先问是不是实验方法论。

## 5. e2e 交互断言随交互体系走

原生 `window.confirm` 换 ConfirmDialog（或任何弹窗体系替换）时，e2e 的 `page.once('dialog')` 钩子必须同 PR 改为模态交互断言（可见文本 + 按钮点击）；断言定位避免依赖「模板末尾的 DOM 顺序」——用语义锚（`.modal-panel` 内文本、按钮文案）。

- 案例：D8 后 outline/providers/foreshadow 三个 spec 的 dialog 钩子全部失效（预期内破坏，同 PR 更新）。

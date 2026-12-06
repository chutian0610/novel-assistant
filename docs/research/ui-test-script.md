# UI 交互测试剧本

> 手工/agent 执行的交互验收动线。2026-12-06 首次完整执行（e2e 验收轮，全部通过）。
> 适用：前端改版后回归、发布前验收。执行环境：`npm run dev:isolated`（后端 :8801 / 前端 :5175）。
> 工具：`agent-browser`（open / snapshot -i / click / fill / eval）+ `curl`（DB/API 双验证）。
> 全跑一遍约 20 分钟；每节独立，可按页单独执行。

## 通用纪律

1. **双验证**：每个操作要 UI 验证（页面文本/状态变化）+ API/DB 验证（curl/SQLite），防止"看起来动了没落库"。
2. **删除类操作必经确认框**：点击删除后页面会被原生 `confirm` 阻塞，用 `agent-browser dialog accept`（确认）或 `dialog dismiss`（反悔）。**accept 前务必核对确认框文案里的对象名**——snapshot 的元素 ref 在列表刷新后会漂移，按旧 ref 点击可能删错行。
3. **精确定位按钮**：不要依赖 snapshot ref 做批量操作，用 eval 按行文本定位：

```js
// agent-browser eval，定位"某名字"所在卡片的第 N 个按钮
(() => {
  const cards = Array.from(document.querySelectorAll('[class*=card],[class*=item],[class*=row]'))
    .filter(c => c.textContent.includes('<目标名>') && c.querySelector('button'));
  const btns = cards[0].querySelectorAll('button');
  btns[0].click();          // 注意：不同状态下按钮顺序不同，先打出 textContent 确认
  return Array.from(btns).map(b => b.textContent.trim()).join('|');
})()
```

4. 测试产生的数据（测试供应商、测试书）测完即删，保持隔离库干净。

---

## 1. 设置页：供应商 CRUD + 路由响应（约 8 分钟）

**入口**：`/#/settings`

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1.1 空提交校验 | 点「新增供应商」→ 不填任何字段 → 点保存 | 表单不关闭，出现「不能为空」类校验文案 |
| 1.2 新建保存 | 填 名称=`ui-test-供应商` / Base URL=`http://localhost:11434/v1` / 默认模型=`test-model` → 保存 | 列表出现新条目；`curl /api/settings/providers` 能查到 |
| 1.3 路由下拉响应 | 展开任一任务的供应商下拉 | `ui-test-供应商` 出现在选项中（Vue 响应性） |
| 1.4 删除确认 | 定位 ui-test 行的删除按钮（按纪律 3 精确定位）→ 点删除 → **核对确认框文案是 ui-test** → accept | 列表移除；再 curl 确认 API 侧已删 |
| 1.5 路由联动 | （1.4 的附加验证）删除被路由引用的供应商时，确认框文案应提示「引用它的任务路由将取消指派」 | 文案含此提示 |

## 2. 书架：新建书表单（约 3 分钟）

**入口**：`/#/books`

| 步骤 | 操作 | 预期 |
|---|---|---|
| 2.1 部分填写 | 点「新建书」→ 只填书名=`UI交互测试之书` → 保存 | 创建成功（契约字段可选是设计行为）。书架出现新书卡片 |
| 2.2 API 验证 | `curl /api/books` | 新书在列，genre/tone/promise 为空串 |
| 2.3 清场 | `curl -X DELETE /api/books/<id>` → 204 | 书架刷新后消失 |

## 3. 事实面板：伏笔状态机按钮（约 6 分钟）

**入口**：`/#/books/1/facts`（需先有含伏笔的书；隔离库验收数据自带 17 条）

| 步骤 | 操作 | 预期 |
|---|---|---|
| 3.1 推进 | 找一条 `planted` 伏笔 → 按纪律 3 点其第一个按钮（planted 态按钮序：推进/回收/放弃/编辑/删除） | UI 出现 progressing 徽标；DB `status='progressing'` |
| 3.2 回收 | 同一条伏笔，progressing 态按钮序变为：回收/放弃/编辑/删除 → 点回收 → 确认框文案「将进入终态『已回收』，不可再流转」→ accept | 徽标变 resolved；DB `status='resolved'` |
| 3.3 误操作防护 | 点「放弃」→ 确认框出现 → **dismiss** | 状态不变（终态操作可反悔） |

**注意**：状态机每态按钮集合不同，操作前先打出按钮顺序确认，勿按记忆索引。

## 4. 写作台：生成按钮组（约 5 分钟，可选）

**入口**：`/#/books/1/writing`

| 步骤 | 操作 | 预期 |
|---|---|---|
| 4.1 生成入口 | 选已锁定章纲的章 → 点「生成第 N 章」 | 按钮变进行中状态；管线跑起来（server 日志出现 generate） |
| 4.2 注入视图预览 | 点「注入视图预览」 | 跳 PackingPage；注意加载可能慢（#53 已知，同步打分无缓存） |
| 4.3 批量连跑按钮 | 观察协作预设下按钮禁用态 | 与设置页管线预设联动正确 |

## 5. 拆书页：上传 + 队列（约 5 分钟，可选）

**入口**：`/#/references`

| 步骤 | 操作 | 预期 |
|---|---|---|
| 5.1 上传边界 | 上传 >5MB txt | 前端/后端报 413 且有可读提示（上限见 issue #50） |
| 5.2 正常上传 | 上传 <5MB txt（带 title） | 跳详情页，分章标签云渲染 |
| 5.3 确认队列 | 点「开始逐章抽取」（需 LLM 路由可用）→ 队列出现 pending 条目 | 抽取条目逐条入库 |

---

## 已知非缺陷观察

- 新建书契约字段可选（不做强制必填）——设计宽容度
- 删除确认用原生 `confirm`（阻塞式，agent 测试需 dialog handle）——工具适配成本，非产品问题
- PackingPage 加载慢无进度提示——已知 issue #53

## 历史执行记录

| 日期 | 执行者 | 结果 | 备注 |
|---|---|---|---|
| 2026-12-06 | agent（e2e 验收轮） | 全过 | 首次完整执行；抓到 refs 漂移两次误点，被确认框拦截 |

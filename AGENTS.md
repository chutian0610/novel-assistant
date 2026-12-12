# novel-assistant

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Database

写 SQL（测试夹具/查询/迁移）前先查 [`docs/db-schema.md`](docs/db-schema.md)（列名/NOT NULL/CHECK 枚举的单点真相，`npm run db:snapshot` 重新生成）。

### Checks

`npm test`（vitest，~3s）+ `npm run typecheck`（tsc + vue-tsc）。改动后先跑这两条；改前端交互后另跑 `npm run test:e2e`（Playwright，~12s）。CI（`.github/workflows/ci.yml`）对 PR 与 main 强制执行。dev 服务器环境变量、隔离实例与长跑实验纪律见 `docs/dev-guide.md`「环境与启动」。

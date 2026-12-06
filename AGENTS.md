# novel-assistant

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Checks

`npm test`（vitest，~3s）+ `npm run typecheck`（tsc + vue-tsc）。改动后先跑这两条；CI（`.github/workflows/ci.yml`）对 PR 与 main 强制执行。dev 服务器环境变量与隔离实例见 `docs/dev-guide.md`「环境与启动」。

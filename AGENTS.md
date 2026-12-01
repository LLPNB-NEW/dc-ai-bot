# 给 agent 的工作约定 · DC AI BOT

## 这是什么
Discord 多模型 AI 助手：Slash 命令 + 后台管理台。同一套代码跑两个运行时——
Cloudflare Workers（Hono + D1）和自己托管的 Node + SQLite。

## 动手前先读
1. `docs/architecture.md` —— 契约与模块归属。第 6 节的签名逐字实现，不可单方面改。
2. `README.md` —— 能力清单、六个环境变量、常用命令。
3. 涉及部署再看：`docs/operations.md`（回滚/轮换/已知限制）、`docs/hosting.md`。

## 最容易踩的坑
- 双运行时共用 `src/core/` 与 `src/workers/` 的装配。改对话、路由、记忆逻辑时，
  确认 `src/workers/index.ts` 与 `src/node/main.ts` 行为一致。
- 后台 API 契约是 `docs/architecture.md` 第 11 节，`web/` 按它调；改字段两边一起改。
- 收工前跑 `npm run typecheck && npm run test:all`；动了 `web/` 再加 `npm run typecheck:web`。

## 隐私红线（硬性）
- **不要读** `data/`、`keys/`、`.env`、`.dev.vars`、任何 `*.token`。它们只在本机，从不入库。
- 需要隐私检查时只用 `npm run privacy:scan`，它只输出 `文件:行号` 与类别。
- 不要用 `grep -RIn` 扫上述目录，也不要把匹配原文贴进对话。2026-12-02 正是这样
  把整条会话烧掉的：上游 400 Content Exists Risk，不可重试。
- 推送前确认工作区干净且 `npm run privacy:scan` 无命中。

## 当前状态
- 分支 `master`，工作区干净。远端是公开仓库，动手前 `git fetch && git log --oneline -3` 核对。
- 提交信息用英文类型前缀：`feat:` / `fix:` / `docs:` / `chore:`，一行说清做了什么。

## 不要擅自做的事
- 部署上线、改 DNS、操作远端服务器——需要用户明确指令。
- 删除 `migrations/` 里已有迁移；新增一律追加。
- 改 `.env.example` 里 `/data/...` 这类容器内路径：它与 Dockerfile 挂载、
  `src/node/env.ts:53` 的 `DEFAULT_DB_PATH` 绑定。

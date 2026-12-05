# DC AI BOT

Discord 上的多模型 AI 助手：Slash 命令 + 后台管理台，可跑在 Cloudflare Workers（Hono + D1）
或自托管 Node + SQLite 上。

> 作者：项目作者

## 能力

- **Discord**：`/chat` `/model` `/help` 加 `/xiaoxue` 成就面板；@ 与 `/chat` 都是边生成边编辑同一条消息。
- **成就与雪花**：`/xiaoxue` 一个面板里完成签到、看资料/成就、抽奖、商店购买与领取身份组（可自助退还，退还释放名额，还能给每个身份组各发一条常驻领取消息，每条各自可编标题/正文/页脚与两个按钮文案，再点发布就是更新同一条；成员点领取/退还只回给本人，不会改动那条公共消息）；成就按发言、签到、消费等条件解锁并授予身份组，未解锁成就不会提前展示名称与条件，解锁后可显示后台自定义的条件说明；后台可按服务器增删成就、条件、奖池与商品，还能改面板标题、简介、页脚、按钮文字与顺序，限时身份组到期自动摘除。
- **后台管理**：分层提示词（global / guild / channel，可多段、可排序）、分层路由（primary + fallbacks）、
  厂商密钥（AES-256-GCM 入库，界面只见末 4 位）、长期记忆与历史、语音、表情模板、世界书、备份、执行器。
- **多供应商**：OpenAI 兼容（含自建网关）、Anthropic、Gemini，按路由切换、失败自动降级。
- **长期记忆**：频道内消息永久保留，按条数注入最近原文，每 N 条自动追加一段摘要，可手动连续总结。
- **上下文工具模式**（按频道开关）：只发一条固定 user 消息，把预设、世界书、记忆与历史塞进 `context` 工具描述体，
  正文由 `story_reply` 交付——实测能避开把用户原话当顶层消息触发的拒答。
- **画图**：预设里写 `draw_image` 就让模型自己画，图以附件直接发出；图好了主模型再写这一轮的正文，写不出来就只发图（历史存正文，纯图存 `[图片]`）。
- **语音**：四种方言——OpenAI 兼容（`/audio/speech`，mp3）、小米 MiMo（`chat/completions`）、Gemini（`gemini-3.8-flash-tts`，24kHz WAV）、ElevenLabs（音乐 / 音效 / 变声）；地址、Key、音色与四个模型都在后台「语音」页配，判断情绪的提示词也可三层覆盖。
- **语音房点歌**：后台列出 bot 加入的所有服务器，逐台启用并各选默认频道，每台独立语音连接、队列与随机/循环，可多服同时放歌；聊天或后台点歌，支持 QQ/收藏歌单、随机/单曲循环/列表循环、插队到下一首与切歌；插队时当前歌继续播完，插队歌只播一次后恢复原来的循环。
- **表情库**：聊天里回复一张图、贴图、自定义表情或图片链接，对机器人说「抓表情」就收进这个服务器自己的库（管理员才能加，单图 ≤ 512KB、每服最多 1000 张、同一张图不重复入库）；说「贴 名字」把库里那张当附件发出来；后台「表情」页多了「表情库」分区，能看缩略图、改名、加备注、删除，也能一次粘一批图片链接批量导入（每批 20 条），或者一键把这个服务器已有的自定义表情全部导入（数量可填，默认 200、上限 1000，名字交给识图模型起、没配模型才用表情名）；库里已有的表情也能点「重新识图」整批重认一遍名字（只改名字，备注与来源不动）；每条表情还能标成「所有服务器可用」（后台每条一个「全局 / 仅本服」徽标与切换按钮，两张导入卡片也能勾选整批共享，默认仍只本服），标了的那张在任何服务器都能贴、能改名、能删除；后台还能多选（含全选）批量改共享范围或批量删除，选中里含全局表情时删除前会提醒其它服务器也会失去它们；聊天里情绪明显时它也会自己从库里挑一张语义相符的贴出来（一轮最多一张，没合适的名字就随机挑）。
- **超时**：后台新增「超时」页，对话、生图、两种 TTS、语气评审三档、报错查询、退出等待逐项可改毫秒，另有一个 0.1–10 的全局倍率；保存即生效，`.env` 里的值只作兜底。

## 快速开始

```bash
npm ci                        # Node >= 22.13
npm run db:migrate:local      # 建本地 D1 表
cp .dev.vars.example .dev.vars
npm run build:web             # 产出 dist/web
npm run dev                   # http://127.0.0.1:8787
```

`.dev.vars` 六个变量：

```dotenv
DISCORD_BOT_TOKEN=...
DISCORD_PUBLIC_KEY=...       # 64 位十六进制，验签用
DISCORD_APPLICATION_ID=...
ADMIN_PASSWORD=...           # 后台登录口令
SESSION_SECRET=...           # >= 32 字符随机串
KEY_ENCRYPTION_SECRET=...    # 32 字节随机数的 base64，换掉后已存密钥全部失效
```

启动后在后台依次配好：**路由**（例如 primary = `openai-compat / deepseek-chat`）→ **密钥**（provider 与路由对上，
自建网关把 baseUrl 填成 `https://your-gateway/v1`）→ 可选 **提示词**（global 放通用设定，guild / channel 整组覆盖）。

## 接到 Discord

Discord 只回调公网 HTTPS，先开隧道：

```bash
cloudflared tunnel --url http://127.0.0.1:8787   # 或 ngrok http 8787
```

1. 开发者后台 **Interactions Endpoint URL** 填 `https://<公网地址>/interactions`，保存时的 PING 会自动通过。
2. 注册命令：`DISCORD_APPLICATION_ID=<id> DISCORD_BOT_TOKEN=<token> npm run register`（加 `-- --dry-run` 只看不发）。
3. **OAuth2 → URL Generator** 勾 `bot` + `applications.commands`，把 bot 拉进服务器，频道里发 `/chat prompt:你好`。

## 部署

```bash
npx wrangler d1 create dc-ai-bot        # database_id 填进 wrangler.toml
npx wrangler secret put DISCORD_BOT_TOKEN   # 六个变量逐个
npm run db:migrate:remote
npm run build:web && npx wrangler deploy
```

部署完把 `https://<worker>.workers.dev/interactions` 填进 Interactions Endpoint URL。
自托管（Ubuntu + Node + Docker + Caddy）见 `docs/hosting.md`。

## 反代（relay）

`out/relay/` 是另一个可单独部署的服务：把 AI Studio 这条链包成 OpenAI 兼容接口，一个进程、两个入口。

- `/v1*`、`/v1beta*` —— WAA 直连（签名器 + Cookie 池，不经浏览器）。
- `/page/v1*`、`/page/v1beta*` —— 转发给浏览器执行器，用户脚本连 `ws://<host>/api/playground/ws`。

两条腿按路径分开、互不兜底；后台在 `/admin`，用户面板在 `/panel`。`server.js` 只用 Node 内置模块，没有依赖要装。

```bash
RELAY_HOST=user@your-host bash out/relay/deploy.sh   # 上传 → 备份 → 重建镜像 → 重启 → 自检
```

`RELAY_DIR` 默认 `/srv/pg-relay`，`--reset-password` 会重置后台口令；目标机器要有 Docker 与 docker compose。
运行时数据都在容器的 `/data`（Cookie 池、`api-keys.json`、`admin-auth.json`、`alerts.json`、`keepalive.json`，0600）。
接口与运维细节见 `out/relay/admin-console.md`。

## 脚本

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 本地 wrangler dev（含 D1 与静态资源） |
| `npm test` / `npm run test:node` | Worker 侧 / Node 侧测试 |
| `npm run typecheck` / `typecheck:web` | Worker 与后台前端类型检查 |
| `npm run build:web` | 构建后台前端到 `dist/web` |
| `npm run db:migrate:local` / `:remote` | 应用 `migrations/` |
| `npm run register` | 全量覆盖注册 `src/workers/discord/commands.ts` 里的命令 |

## 代码结构

```
src/workers/index.ts   Worker 入口：/interactions、/api/**、静态资源
src/node/main.ts       Node 入口（自托管，同一套装配）
src/workers/           http（后台 API）/ discord / db / crypto / gateway
src/core/              提示词与路由解析、记忆窗口、供应商适配、对话服务
web/                   后台前端（React + Vite）
migrations/            D1 迁移
test/                  单测与 e2e 冒烟
out/relay/             反向代理：server.js / admin.html / panel.html / deploy.sh
```

## 文档

- `docs/architecture.md` —— 契约与模块归属（改代码前先看）
- `docs/operations.md` —— 部署 / 回滚 / 轮换 / 排障 / 已知限制
- `docs/hosting.md` —— 自托管运行手册
- `out/relay/admin-console.md` —— 反代的接口、页面、保活与上线记录

常见故障：Discord 401（公钥或路径不对）、`NO_ROUTE_CONFIGURED`（没配路由）、`NO_KEY_FOR_PROVIDER`（路由里的 provider 没有可用密钥）。

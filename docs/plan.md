# 计划 · DC AI BOT

> 本文只回答两件事：**现在还有哪些真没做的**、**按什么顺序做**。
> 契约与实现细节在 `docs/architecture.md`，运维在 `docs/operations.md` / `docs/hosting.md`。
> 上一版是 M0–M6 的 W1–W3 波次，已全部交付，原样留在附录 B。

## 1 待办（按建议优先级）

每条都带一句现状证据；没有证据的不进这张表。

| 优先 | 事项 | 现状证据 | 改动面 | 风险 / 前置 |
|---|---|---|---|---|
| P1 | **语音气泡**：原生语音消息 + 波形 | `docs/architecture.md:3304` 自己写着「留待下一步」。发附件只塞了文件：`src/workers/discord/rest.ts:140-167` 的 `payload_json` 里只有 `allowed_mentions`，没有 `flags` / `duration_secs` / `waveform`；音频固定 mp3（`rest.ts:125-126`） | `src/workers/discord/rest.ts`、`src/core/voice/tts.ts`（三处 `:198/:260/:404`）、`src/workers/gateway/engine.ts:916`、Node 侧共用同一 rest | **先做 30 分钟可行性验证再排期**：Discord 原生语音消息要 OGG/Opus 容器，TTS 给的是 mp3，而 Workers/Node 侧都没有转码器。拿一个真 ogg 手动打一次 `flags=8192`，确认气泡能出来、再谈波形与时长 |
| ~~P2~~ | ~~收藏歌单从 JSON 迁到 D1~~ **已完成**（`music-store-1`）：迁移 `0051_music_playlists.sql` 两张表、`playlists.ts` 改走 `SqlDatabase`、旧 JSON 一次性导入后改名 `.imported` | `docs/architecture.md` §98；`test/node.music-playlists.test.ts` 11 例 | — | — |
| P3 | **图片附件落库**（「以后让它回看那张图」） | `docs/architecture.md:1195`：「图片不落库…要的话得先加附件表」；网关现在用完即弃（同形状的窄化在 `src/workers/gateway/audio.ts:78-99`） | 迁移 + 消息写入 + 历史注入 + 上下文工具 | 本轮最大的一块；要决定留存策略（大小上限、清理、隐私）后才能动 |
| P4 | **QQ 媒体上行** | `docs/architecture.md:5844`；`src/node/qq/index.ts:55` 的 `QQ_IMAGE_NOTE`、`:166` 只往回复里塞一句提示 | `src/node/qq/protocol.ts`（发消息入口 `:318`）+ `index.ts` + 测试 | 先确认开放平台（`api.sgroup.qq.com`）在当前 appid 下给了富媒体上行权限；没权限就整项搁置 |
| P5 | **摘要模型分层**（频道 / 服务器各用各的） | `docs/architecture.md:6122`：「只有一份全局配置…本版做不到」 | 迁移 + 读侧解析 + 后台摘要页 | 与提示词三层同构，参照 §1604 一带的分层做法，别另造一套 |
| P6 | **SillyTavern 预设的 `placement`**（after / 深度注入） | `docs/architecture.md:3841`；`src/core/prompt/sillytavern.ts:226` 恒为 `'before'` | 导入器 + 提示词拼装 | 影响注入顺序，得先定「多个 after 段谁在前」 |
| P7 | **剥离模型抄进正文的 `<recall>` / `<recent>`** | `docs/architecture.md:4932`：`stripWrapperTags` 只剥已知包裹标签，这两个不在名单；线上还没出现过 | `src/core/chat/wrapper-tags.ts` + 测试 | 触发式：真在日志里见到再加，别提前加 |
| ~~P8~~ | ~~EC2 安全组 22 端口收敛来源 IP~~ **已作废**（2026-12-02）：那台 EC2 早退役，现役部署在家里那台机器（`docs/hosting.md` §14.0 已按现状重写） | 无代码改动 | — | — |
| ~~P9~~ | ~~文档门牌梳理~~ **已完成**（纯文档，不换门牌）：`docs/architecture.md` 新 §99 收录 28 条带门牌的节、16 条没有独立节的门牌、发版必须一起动的 8 处位置，以及已知漂移（§76 缺号、§75 节头缺门牌、多处历史段仍写 `engine.ts:133`、`voice-music-1` 全仓零记录） | `docs/architecture.md` §99；`docs/hosting.md:262` 与 `docs/operations.md` 版本链各加一行指向它 | — | — |
| ~~P10~~ | ~~语音房音乐改多服务器~~ **已完成**（`music-rooms-1`）：后台先列 bot 已加入的服务器，再逐台启用、选默认频道、停用；每服独立语音连接、队列与随机/循环，可同时多服放歌；`DISCORD_VOICE_*` 降为首次播种，`music-settings.json` 升到 v2，无新迁移 | `docs/architecture.md` §100；`test/node.music-rooms.test.ts` 5 例 | — | — |
| ~~P12~~ | ~~领取身份组~~ **已完成**（`role-claims-1`，第二轮 `role-claims-2` 让常驻消息可反复编辑，见 §103）：后台可配「可领取的身份组」（门槛/名额/期限/排序/上下架），`/xiaoxue` 面板加「领身份组」分区并支持把常驻领取消息发到频道；每人每配置一条有效领取，自助退还会释放名额，名额用 `INSERT ... SELECT` 兜底不超卖；迁移 `0052` 重建 `role_grants` 加入 `claim` 来源并新建 `role_claims` | `docs/architecture.md` §102 / §103；`test/node.role-claims.test.ts` 21 例 | — | — |
| ~~P13~~ | ~~常驻领取消息可编辑~~ **已完成**（`role-claims-2`）：后台「成就 → 领取」顶部新增卡片，可编标题/正文/页脚并记住频道与消息 id；再点发布是 PATCH 原消息，消息被删（404）才重发；迁移 `0053_role_claim_panel.sql` 新建 `role_claim_panels`，总数 53（已被 P14 取代） | `docs/architecture.md` §103；`test/node.role-claims.test.ts` 21 例、`test/achievements.panel.test.ts` 14 例 | — | — |
| ~~P15~~ | ~~领取按钮文案可编辑~~ **已完成**（`role-claims-4`）：每条领取配置多两列 `panel_claim_label` / `panel_drop_label`，留空回落「领取」「退还」；常驻消息与 `/xiaoxue` 详情卡共用这条配置上的文案；后台编辑区多两个输入框；迁移 `0055_role_claim_buttons.sql`，总数 55 | `docs/architecture.md` §104；`test/achievements.panel.test.ts` 14 例、`test/node.role-claims.test.ts` 21 例 | — | — |
| ~~P16~~ | ~~点击常驻消息不再改写它~~ **已完成**（`role-claims-5`）：常驻领取消息上的领取/退还改按「只回点击者」ack（`type:5` + `flags:64`），结果走一条 ephemeral 补充消息，公共消息一个字不改（此前 `type:6` + `PATCH …/messages/@original` 会把公共消息换成最后点击者的结果）；`/xiaoxue` 面板内其它动作仍编辑那张 ephemeral 面板；无新迁移，总数 55 | `docs/architecture.md` §104；`test/discord.handler.test.ts` 25 例 | — | — |
| ~~P17~~ | ~~表情库（抓图 / 贴图）~~ **已完成**（`sticker-library-1`）：聊天里回复一张图、贴图、自定义表情或图片链接，说「抓表情」就收进这个服务器自己的表情库，说「贴 名字」把库里那张当附件发出来；写入限管理员（ADMINISTRATOR / MANAGE_GUILD），单图 ≤ 512KB、每服 ≤ 300 张、按 sha256 去重，下载只放行公网 http(s)；存储是 SQLite 里 base64 TEXT（双运行时同一张表），命名复用表情认图链路、失败按来源名兜底；后台「表情」页多「表情库」分区（缩略图、改名、备注、删除）；迁移 `0056_sticker_library.sql`，总数 56 | `docs/architecture.md` §105；`test/stickers.core.test.ts` 6 例、`test/node.stickers.test.ts` 5 例、`test/chat.service.test.ts` 3 例 | — |
| ~~P18~~ | ~~语音房掉线自愈~~ **已完成**（`music-health-1`）：放歌时每 5 秒巡检一次连接与音频，掉出 `Ready` 或 20 秒没有音频数据就按原频道重连并接着放（同一首最多重放一次；10 分钟内最多重连 3 次，超了先退出频道、队列保留），ffmpeg 加 15 秒读超时不再无限挂；日志会留下 `[music] 语音连接 … → Disconnected code=…` 与重连记录；无新迁移，总数 56 | `docs/architecture.md` §106；`test/music.health.test.ts` 7 例 | — |
| ~~P19~~ | ~~表情库批量导入~~ **已完成**（`sticker-library-2`）：后台「表情」页粘一批图片链接一次入库（一行一条或粘一段文字，路由也能从 `text` 里抽链接），每批最多 20 条、前端按 20 分批并显示「导入中：sent / N」，识图按 6 张分批命名、失败回落链接文件名，单服上限从 300 提到 1000，库满提前收尾并报没试的条数；同批重复靠插入前维护的 `acceptedDigests` 拦住；无新迁移，总数仍 56 | `docs/architecture.md` §107；`test/node.stickers.test.ts` 8 例、`test/admin.crud.test.ts` 39 例 | — |
| ~~P20~~ | ~~一键导入本服自定义表情~~ **已完成**（`sticker-library-3`）：后台「表情」页多一张「导入本服表情」卡片，填数量（默认 200、上限 1000）点一下就把该服务器已有的自定义表情搬进库；名字当时的做法是直接用表情名、不花识图（`sticker-library-4` 起改为识图命名，见 P21），下载/判重/容量与链接导入共用 `importCandidates` 一条路径，动图存 `.gif`；无新迁移，总数仍 56 | `docs/architecture.md` §108；`test/node.stickers.test.ts` 11 例、`test/admin.crud.test.ts` 39 例 | — |
| ~~P21~~ | ~~导入本服表情改用识图命名~~ **已完成**（`sticker-library-4`）：用户懒得事后改名，一键导入改成和链接导入同一条识图路径（每 6 张一批交给表情模型，没配模型或认不出来就回落表情名），后台卡片说明同步改；无新迁移，总数仍 56 | `docs/architecture.md` §108.8；`test/node.stickers.test.ts` 12 例 | — | — |
| ~~P23~~ | ~~重新识图切成游标分页~~ **已完成**（`sticker-library-6`）：`sticker-library-5` 上线后实测点「重新识图」两分钟内回 HTTP 524（那个服 85 张，一批 6 张要十几批识图，整库塞在一个 HTTP 请求里超过反代 100 秒上限）。这一版把 `POST /api/stickers/recognize` 改成游标分页：服务端一次只认 6 张（收 `cursor`/`limit`，上限 24，缺省或 0 按默认）并回 `nextCursor`，后台页面 `for(;;)` 循环调用、显示「已处理 x/y 张」，每个请求都在几秒内返回；取页按 id 升序（改名会动 name 排序）；无新迁移，总数仍 56 | `docs/architecture.md` §109.8；`test/node.stickers.test.ts` 17 例 | — | — |
| ~~P24~~ | ~~表情可全服共享~~ **已完成**（`sticker-library-7`）：每条表情自带「所有服务器可用」开关，默认只本服；标成全局的那张在任何服务器都能贴、能改名、能删除，收回后别的服立刻看不到；额度与重新识图只算本服名下的行，判重也按可见范围（隔壁服已有全局同图就不再存一份）；新增 `POST /api/stickers/:id/scope` 与两条导入路由的可选 `global`；迁移 `0057_sticker_scope.sql`，总数 57 | `docs/architecture.md` §110；`test/node.stickers.test.ts` 20 例 | — | — |
| ~~P25~~ | ~~表情库多选与批量~~ **已完成**（`sticker-library-8`）：后台表情库每张一个复选框，工具条可全选、一次改共享范围、一次删除；服务端逐张落库并回执 `done / missing / failed`，含全局表情的删除会先提醒其它服务器也会失去它们；新增 `POST /api/stickers/bulk` | `docs/architecture.md` §111；`test/node.stickers.test.ts` 22 例 | — | — |
| ~~P26~~ | ~~按场景自己贴表情~~ **已完成**（`sticker-library-9`）：聊天里模型可以自己决定贴一张库里的表情（不用点名），名字留空就随机挑一张；只给 `query` 不给 `action` 的调用也按贴图处理；没有新迁移 | `docs/architecture.md` §112；`test/node.stickers.test.ts` 23 例 | — |
| ~~P27~~ | ~~正文点名贴表情~~ **已完成**（`sticker-library-10`）：不再为了挑图额外调一次模型——表情库清单（最多 120 个名字）直接进提示词，模型想贴就在正文里单独写一行 `[[sticker:名字]]`，core 剥掉这行、按名字取图当附件发，一轮最多一张；名字不在库里就不贴、正文照常；流式进度也一并剥掉，指令语法用户看不到；没有新迁移、总数仍 57 | `docs/architecture.md` §113；`test/stickers.core.test.ts` 11 例、`test/chat.service.test.ts` 3 例 | — |
| ~~P22~~ | ~~已有表情重新识图~~ **已完成**（`sticker-library-5`）：后台「表情库」多一张「重新识图命名」卡片，把当前服务器库里已有的表情整批重认一遍名字，补上早期按表情原名入库的那批；只改名字（备注、来源、使用次数不动），每 6 张一批，模型没给名字就不改名并回 `usedModel: false`，改名时把自己排除在撞名判断外；新增 `POST /api/stickers/recognize`；无新迁移，总数仍 56 | `docs/architecture.md` §109；`test/node.stickers.test.ts` 16 例 | — | — |
| ~~P14~~ | ~~一个身份组一条常驻消息~~ **已完成**（`role-claims-3`）：频道、消息 id 与标题/正文/页脚从「整服一份」下沉到每条领取配置；后台每条配置各自「发布」，再点就是 PATCH 同一条，消息被删（404）才重发，换频道自动清空消息 id；`/xiaoxue` 面板仍是一张清单加下拉；迁移 `0054_role_claim_messages.sql` 给 `role_claims` 加五列并把旧整服文案铺给每条配置，删除 `role_claim_panels`，总数 54 | `docs/architecture.md` §104；`test/node.role-claims.test.ts` 21 例、`test/achievements.panel.test.ts` 14 例 | — | — |
| ~~P11~~ | ~~清空待播队列~~ **已完成**（`music-clear-1`）：聊天工具补 `clear` 动作与 `replace` 参数（「清空队列再放这个歌单」一次调用完成），后台「音乐」页加「清空队列」按钮与 `/api/music/clear`；只清待播，当前这首、连接与模式都不动，无迁移；同批把线上预设「点歌」段补上 `clear`/`replace`/`priority`（两层，见 §101.6）；第二轮 `music-clear-2` 发现预设在这套上下文工具模式下不进 `system`，改成聊天层按原话纠正 `stop`/`play`/无调用（§101.7） | `docs/architecture.md` §101；`test/node.music-rooms.test.ts` 5 例、`test/chat.context-tool.test.ts` 30 例、`test/chat.service.test.ts` 兜底 4 例 | — | — |

## 2 建议顺序

1. **P1 先验证**（半小时、不改代码）：验证不过就把它从 P1 降级，避免为一颗不亮的灯泡铺线。
2. **P3 / P4 两块大的**：P2 已在 `music-store-1` 交付（§98），下一步要么先定图片留存策略（P3），要么先确认 QQ 开放平台的富媒体上行权限（P4）。
3. **音乐多服务器**已在 `music-rooms-1` 交付（§100），**清空待播队列**随后在 `music-clear-1` 补上（§101），第二轮在 `music-clear-2` 加了按原话纠正的兜底（§101.7）：后台先选服务器再管房间，`music-settings.json` 自动从 v1 升 v2，没有新迁移；部署后到「音乐」页把要放歌的服务器逐台启用并选默认频道，队列要换血就点「清空队列」或在聊天里说「清空队列再放这个歌单」。放歌中途没声或掉线由 `music-health-1`（§106）兜底：5 秒巡检，掉线按原频道重连、音频停滞重放这首，超限先退频道留队列。
4. **领取身份组**已在 `role-claims-1` 交付（§102），常驻消息先做成整服一条可编辑（`role-claims-2`，§103），再改成**一个身份组一条**（`role-claims-3`，§104），按钮文案也按条可改（`role-claims-4`，仍见 §104）：后台「成就」页新「领取」分区，面板与常驻消息两处入口；部署后到后台把身份组逐条上架，给每条填频道 ID 与文案，先保存再「发布常驻消息」，两个按钮的文案也在这里改（留空 = 领取 / 退还），之后改文案再点发布应编辑同一条，最后用普通账号各点一次领取与退还。成员点击的结果只回给本人，公共消息不会被改（`role-claims-5`）。旧的整服清单消息不再由代码维护，自己删掉即可。
5. **表情库**已在 `sticker-library-1` 交付（§105）：部署后到后台「表情」页确认「表情库」分区能打开，然后在聊天里回复一张图对机器人说「抓表情」、再说「贴 名字」，最后用普通账号试一次（应提示只有管理员能加）。预设的「表情库」段已于 2026-12-03 写入 `global` 与频道层（抓图 / 贴图 / 列表 / 仅管理员可加），备份与退回见 `docs/architecture.md` §105.9。批量导入在 `sticker-library-2` 补上（§107），一键导入本服表情在 `sticker-library-3`（§108）、导入改为识图命名在 `sticker-library-4`（§108.8）、已有表情可重新识图在 `sticker-library-5`（§109）：后台粘一批链接一次入库，每批 ≤ 20 条，单服上限提到 1000 张。一键导入本服表情在 `sticker-library-3` 补上（§108）：后台填数量点一下即可，清单只能读 bot 已在的服务器，不在的服还得把 bot 拉进去或继续粘链接。`sticker-library-4` 起导入的名字交给识图模型（§108.8）：验收时看一眼后台缩略图旁边的名字是不是描述性的，若全是表情原名，多半是表情模型没配或 key 不可用。已有表情的整批重认在 `sticker-library-5`（§109）补上，`sticker-library-6` 把它切成游标分页（§109.8）：后台点「重新识图命名」后摘要会一批批往上跳「已处理 x/y 张」，上百张要等一会儿；以前整库一次跑完会回 HTTP 524，现在每个请求都短，中途失败再点一次会从头上继续（已改过的名字重认只会得到同名）。全服共享在 `sticker-library-7`（§110）补上：后台表情库每条多一个「全局 / 仅本服」徽标与切换按钮，两张导入卡片也能勾「所有服务器可用」；默认仍只本服，标成全局的那张换个服务器 ID 打开表情库应能看见、能贴，切回仅本服应立刻消失。多选与批量在 `sticker-library-8`（§111）补上：表情库每张卡片带复选框，工具条可全选、一次把选中的改成全服可用或仅本服、一次删除；删除含全局表情时会先提醒其它服务器也会失去它们。`sticker-library-10`（§113）起贴图改成模型在正文里点名：清单最多 120 个名字直接进提示词，想贴就写一行 `[[sticker:名字]]`，core 剥掉后按名字取图当附件发——验收时看机器人是否在你没点名时也偶尔配一张图，且正文里绝不出现 `[[sticker:` 字样；不再为挑图额外调一次模型。
6. **告一段落**：P9 已交付（§99），文档、门牌、测试三处对齐；剩余 P5–P7 都是「有前置条件才动」的类型，没前置就摆着；P8 已作废（EC2 退役，现役形态见 `docs/hosting.md` §14.0）。

## 3 核实过、不是待办的

- `src/` 下 **没有** `TODO` / `FIXME` / `XXX` / `HACK`（全仓 grep 0 命中）。
- 门牌：`GATEWAY_BUILD = 'sticker-library-10'`（`src/workers/gateway/engine.ts:155`）与 `docs/hosting.md:12` 记录一致，无漂移。
- 测试：`npm run test:all` 两条流水线全绿（Workers 114 文件 / 2067 例；Node 19 文件 / 237 例 + 2 skipped），`typecheck`、`typecheck:web`、`privacy:scan` 均通过；迁移总数 57。

## 附录 A 决策记录（2026-10-22 访谈，已落成）

| 议题 | 结论 | 理由 |
|---|---|---|
| 技术栈 | TypeScript；workerd 运行时；本地 Node 22 开发 | 本机 node 22.13.0/npm 10.9.2 已就绪，docker 不可用 |
| Discord 接入 | HTTP Interactions（Ed25519 验签），斜杠命令 | Workers 无法承载 Gateway 长连接；官方 serverless 形态 |
| 部署形态 | 单个 Cloudflare Worker：Interactions + D1 + 同 Worker 静态托管 SPA | 单份部署物 |
| 供应商 | openai-compat（baseURL 可配）+ anthropic + gemini | 一个兼容层覆盖 OpenAI/DeepSeek/Kimi/Qwen/Ollama 等 |
| 配置入口 | 分层 global/guild/channel；Web 后台 + 斜杠命令双入口 | 开发者改库、运营改命令 |
| 密钥 | 厂商 key 加密入 D1（AES-256-GCM），后台可增删多把、回显脱敏 | 运营可自助轮换 |
| 持久化 | D1（SQLite 方言） | 无 docker；D1 为 Workers 原生 |
| 可移植性 | core 层零平台依赖；HTTP 用 Hono（Node 亦可跑） | 预留后续迁移到 AWS 的可能 |

**已排除**：better-sqlite3（原生模块不可用）、discord.js v14（依赖 Node ws/zlib + Gateway）、Durable Object 持 Gateway（社区非官方方案）、分体部署（与 CF 意图不符）。

## 附录 B W1–W3 波次（已全部交付，留档）

| 波次 | 任务 | 交付 | 依赖 |
|---|---|---|---|
| W1 | M0 基座 | 脚手架 + `core/types.ts` + `core/ports.ts` + `prompt/template.ts` + D1 仓储 + SecretBox + 迁移 + 基座测试 | 无 |
| W2（并行） | M1 供应商 | 三适配器 + SSE + 契约测试 | M0 |
| W2（并行） | M2 对话核心 | prompt resolver + routing + memory + chat service + 测试 | M0 |
| W2（并行） | M3 Discord | 验签 + interactions + REST 客户端 + 渐进编辑 + 命令 + 测试 | M0、M2 契约 |
| W2（并行） | M4 后台 API | Hono 路由 + Cookie 鉴权 + CRUD + 测试 | M0 |
| W2（并行） | M5 SPA | 登录/提示词/路由/密钥四页 + 构建产物 `dist/web` | API 契约 |
| W3 | M6 集成与文档 | `workers/index.ts` 装配 + E2E + README + operations + .env.example + 命令注册脚本 | W2 全部 |

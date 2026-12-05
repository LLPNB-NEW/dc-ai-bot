# pg 反代后台（/admin）

给 out/relay/server.js 加的一个运维控制台：只看运行状态，不改配置、不重启。页面与接口都在同一个进程里，不需要额外服务。

## 页面从哪来

页面是独立的 admin.html，**不打进 server.js**，运行时按路径读盘：

```
ADMIN_PAGE_PATH   默认 <server.js 所在目录>/admin.html
```

- 改了版式直接替换文件即可，按 mtime 缓存，刷新浏览器就生效，不用重启进程、不用重做镜像。
- 读不到文件时 GET /admin 回 503 `admin_page_missing`，接口不受影响。
- 部署时除了 server.js 还要把 admin.html 放进镜像的 /app（见「部署」）。

## 接口

鉴权两种，任一即可：后台口令换来的会话 Cookie（`pg_admin`，HttpOnly、12 小时），或原来的 API Key（`Authorization: Bearer <key>`、`x-api-key`、`?key=`）。都不对回 401。API Key 这条路留着是给 bot 轮询用的，口令只管人。

| 方法 | 路径 | 内容 |
| --- | --- | --- |
| GET | /admin | 控制台页面（HTML，本身不需要鉴权，内容要） |
| GET | /admin/api/session | 当前标签页是否已登录（Cookie 对 JS 不可见，只能问服务端） |
| POST | /admin/api/login | `{password}` → 会话 Cookie；同一 IP 连错 8 次锁 5 分钟 |
| POST | /admin/api/logout | 销毁会话、清 Cookie |
| POST | /admin/api/password | `{current,next}` → 改口令，其余会话一并失效 |

`/admin/errors`、`/admin/usage`、`/admin/models`、`/admin/models/refresh` 这几个老接口同样两种鉴权都收：面板用会话 Cookie 取，bot 继续用 API Key 轮询。
| GET | /admin/api/overview | 进程 / 上游 / 流量 / 执行器 / 模型 / 账号池汇总 |
| GET | /admin/api/requests?limit= | 最近请求元信息，新 → 旧，上限 200 |
| GET | /admin/api/logs?after=<seq>&limit= | 日志环形缓冲；after 省略给最后 limit 条，上限 400 |
| GET | /admin/api/config | 生效配置（Key 与代理只回掩码 / 布尔） |
| GET | /admin/errors?limit= | 既有：报错环形缓冲，上限 200 |
| GET | /admin/usage | 既有：按 Key 的累计用量 |
| GET | /admin/models | 既有：模型清单与上报来源 |
| POST | /admin/models/refresh | 既有：让在线执行器重扫页面 |
| GET | /admin/api/accounts | 上游账号清单（含 `owner/ownerMask/shared/poolLabel`）+ 冷却 / 统计 + 汇总（`pools.shared`、`pools.keys`）+ `keys`（可分配的私有池） |
| POST | /admin/api/accounts/add | `{label,email,cookies,owner}` 新增；cookies 可给 Cookie-Editor JSON 或整条 Cookie 头；owner 空=公共池，也可给 Key 的 hash 或掩码（不认识回 400 `owner_unknown`）；同一份登录态已存在时就地更新（`merged:true`）且**不搬池** |
| POST | /admin/api/accounts/update | `{id,label,email,disabled,owner}`；owner 是换池的唯一显式入口；停用某池当前号会自动把该池当前号挪给下一个 |
| POST | /admin/api/accounts/remove | `{id}` 删除，并把各池指向它的「当前号」补位 |
| POST | /admin/api/accounts/activate | `{id}` 设为**它所属那个池**的当前号，顺手清它的冷却 |
| GET | /admin/api/accounts/inbox | 宿主同步文件的概况（时间、条数、是否含登录态） |
| POST | /admin/api/accounts/import | `{label,owner}` 把 inbox 里的 Cookie 复制成一个账号 |
| GET | /admin/api/alerts | 掉号告警的配置（Webhook 只回掩码 + 来源 panel/env）、提醒间隔、当前空的池 |
| POST | /admin/api/alerts | `{webhook,repeatMinutes}` 存到 `alerts.json`（0600）；webhook 给空串=清除面板那份（环境变量那份仍生效） |
| POST | /admin/api/alerts/test | 用当前 Webhook 发一条测试消息，回 `{ok}` |
| GET | /admin/api/keepalive | 续期节奏的生效值（检查间隔 / 同一个号最少间隔）、来源 panel/env、`keepalive.json`、环境变量那份的默认值 |
| POST | /admin/api/keepalive | `{rotateMinutes,minAgeMinutes}` 存到 `keepalive.json`（0600）并当场换挡（重排定时器）；rotate 1–1440、minAge 0–1440，minAge 给 0 = 每次检查都续 |
| GET | /admin/api/features | 失败调用救援三档的生效值 / 来源 panel/env/默认 / 面板值 / `features.json` / 环境变量那份 |
| POST | /admin/api/features | `{salvage:{reply,notools,malformed}}`，值可 true / false / null（null=跟随环境变量），存 `features.json`（0600）并当场生效；其他值 400 `features_invalid` |
| GET | /admin/api/keys | 后台新建的 Key 清单（掩码 / 归属哈希 / 状态）+ 环境变量那批（只读）+ 是否处于免校验 |
| POST | /admin/api/keys/add | `{label}` 生成一把新 Key，**明文只在这条响应里回一次**，之后只有掩码 |
| POST | /admin/api/keys/update | `{id,label,disabled}` 改名 / 停用 / 启用 |
| POST | /admin/api/keys/remove | `{id}` 删除 |
| GET | /panel | 用户面板页面（HTML，见「用户面板」） |
| GET | /me/api/accounts | **只认 API Key**：自己这个 Key 的私有池 + 公共池概况 |
| POST | /me/api/accounts/add | `{label,email,cookies}` → 进自己的私有池 |
| POST | /me/api/accounts/update | `{id,label,email,disabled}`，只能动自己池里的号 |
| POST | /me/api/accounts/remove | `{id}` 从自己池里删 |
| POST | /me/api/accounts/activate | `{id}` 把自己池里的号设为当前 |
| POST | /me/api/accounts/share | `{id}` 把自己的号交进公共池（清掉 owner，之后人人可用） |

## 口令

独立于 API Key 的一套密码，只给人在面板里用。

- 存法：`{salt, hash, updatedAt}` 的 scrypt 摘要，0600，落在 `ADMIN_AUTH_PATH`（默认容器里的 `/data/admin-auth.json`，盘上没有就用 server.js 同目录）。
- 明文镜像：同一目录下的 `admin-password.txt`（0600），内容就是当前口令 + 换行。生成口令和每次改口令都会覆盖它，所以**忘了口令时先看这个文件**：
  `ssh <用户>@<主机> cat /srv/pg-relay/data/admin-password.txt`。
  它是明文，和 `waa-accounts.json` 里的 Cookie、`api-keys.json` 里的 Key 同处 `/data`，别复制出机器；不想要可以在服务器上删掉，下次改口令会再写一份。
- 首次启动：没有文件就随机生成一个 12 位初始口令，在容器日志里打一行 `后台口令已生成 初始口令=... 文件=... 明文=...`，登录后在面板里改掉。文件存在后这条日志不再出现；摘要文件在但没有明文镜像时会打一行提示，说明口令只剩摘要、忘了得重置。
- 会话：进程内 Map，重启即失效（Cookie 还在也没用）。12 小时过期。
- 试错：同一 IP 连错 8 次锁 300 秒；锁定期间连正确口令也拒。
- 改口令：`POST /admin/api/password`，要当前口令；写盘失败回 500 `password_not_saved`，不会把内存里的口令改掉却存不下来。
- 盘不可写时服务照样起：日志说明，面板退回只认 API Key。

## API Key

环境变量里的 `API_KEYS` 是只读的基本盘，改了要重启；后台「API Key」页管的是另一批，存盘、随时可停可删。

- 存法：明文，0600，落在 `API_KEYS_PATH`（默认容器里的 `/data/api-keys.json`，盘上没有就 server.js 同目录），结构 `{savedAt, keys:[{id,key,label,createdAt,disabled}]}`。存明文而不是摘要，是因为封禁表按 Key 原文建标识（`poolBlockKey`），摘要会让重启后对不上。
- 生效方式：加载时把**启用**的 Key 并进运行时那份名单，于是鉴权、私有账号池归属、封禁、概览统计都不用另写一套；停用就是当场摘掉。
- 生成格式：`pg_` + 24 字节 base64url，35 个字符。明文只在「生成」那一次的响应和页面里出现，刷新就没了；要留下就当场复制。
- 归属：每个 Key 都有自己的私有池（归属哈希），和 API_KEYS 里的 Key 完全等价。
- 停用 / 删除：停用即时生效（下一次请求就 401），删除只是把这个 Key 摘掉，它名下已经上传的私有账号还留在盘上，但归属哈希对不上，接不回来。
- **全部停用时反代一律拒**，不会退回「不校验 Key」：只有「一个 Key 都没有」才是免校验模式。
- 删除的 Key 无法恢复（盘上是明文，但接口只给掩码，不回读）。

## 上游账号

WAA 模式下 Cookie 可以有多个，按号轮着用；后台「上游账号」页就是它的管理面。

- 存法：`WAA_ACCOUNTS_PATH`（默认与 Cookie 同一目录的 `waa-accounts.json`，容器里就是 `/data/waa-accounts.json`），0600，结构 `{savedAt, activeId, activeByOwner:{<keyHash>:<账号id>}, accounts:[{id,label,email,owner,ownerMask,cookies:[{name,value}],disabled,createdAt,updatedAt}]}`。`activeId` 是公共池的当前号，`activeByOwner` 是每个 Key 私有池的当前号。
- 老部署自动迁移：盘上只有单个 `waa-cookies.json` 时，启动会把它变成一个叫「账号 1」的号并写进新文件，日志打一行「WAA 账号由旧 Cookie 文件迁移」。
- 两个池：`owner` 是空的账号算**公共池**，谁都能用；非空的只服务那把 API Key（存的是 Key 的 sha256 前 16 位，盘上不落明文 Key；`ownerMask` 只是给人看的掩码）。旧版本留下的账号没有 owner，一律算公共池。
- 选号顺序：先在本 Key 的私有池里按「当前号 → 列表顺序」挑，全都不行（没有 / 停用 / 冷却 / Cookie 空）才去公共池挑同样的顺序。日志里每条都带 `池=私有 <掩码>` 或 `池=公共`，能直接看出这次是哪个池出的号。
- 换号规则：一次请求先在池内试「当前号」，再按列表顺序挑第一个可用号（没停用、有 Cookie、没在冷却），最多试 `WAA_MAX_ACCOUNT_TRIES`（默认 3）个号，私有池 → 公共池共用这个预算。上游 429 / `[8,` / usage limit → 按**模型**冷却（默认 60 分钟，能从「resets in N hours, M minutes」抠出更长时间就按它）；401 / 403 / `[7,` → **整号**冷却 10 分钟；其它错误不换号，直接回原样。
- 全都没有可用号：回 429 `upstream_quota`（上次是额度失败）或 503「没有可用账号（都在冷却或已停用）」。冷却是内存里的，重启清空。
- Cookie 过期的号：签名器会报「隔离登录态失效」（Google 跳登录页）。这不算服务端故障，按**整号**冷却 10 分钟并换下一号；日志打「WAA 账号登录态失效」。
- Cookie 续期：每 10 分钟（`WAA_COOKIE_ROTATE_MS`，默认 600000）拿每个没停用的号打一次 `https://accounts.google.com/RotateCookies`，把回包里的 `set-cookie` 写回账号并落盘；进程启动后 15 秒先续一次，不再干等第一个间隔。**续期成功不代表号还活着**——实测三个已经失效的号照样能续出新 Cookie，所以还需要下面这个探针。
- 登录态探针：每 10 分钟（`WAA_PROBE_MS`，默认 600000）对每个没停用的号 GET 一次 `https://aistudio.google.com/`（只读到响应头就断开），2xx 判活、3xx 判掉登录、其它记 unknown。连续两次判死才自动停用并整号冷却 10 分钟，日志打「WAA 账号登录态失效（探针）…已自动停用」；第一次只记「WAA 账号探针判定掉登录 … 连续=1」。判活的号会清掉失效标记并打「WAA 账号登录态恢复」。实测（2026-12-04 线上四把号）：活号 GET 直接 200，三个失效号一律 302 到 `aistudio.google.com/welcome`。
- 判定痕迹存在账号上：`sessionInvalidAt`（首次判死的时间）、`probeAt`、`probeStatus`（alive/dead/error/unknown）、`probeCode`、`probeError`、`probeDeadStreak`。后台「上游账号」与用户面板据此显示红块「登录态失效」和「N 分钟前」，摘要行给「失效 N 个」、「续期 X 分钟 · 探针 Y 分钟」；网络失败时最后错误列写「探针：probe_timeout」这类原因。签名器自己报「隔离登录态失效」时也会写 `sessionInvalidAt`，不必等探针那一轮。重新上传同一份登录态（PSID 相同）算复活：`disabled`、`sessionInvalidAt`、`probeDeadStreak` 一起清掉。
- 探针的取舍：一次 3xx 只记一次（可能是 consent/locale 的临时跳转），要连续两轮 10 分钟都判死才停用；停用只是把号从调度里拿掉，账号和 Cookie 都还在，重新上传或手动「启用」就回来了。
- 续期节奏在面板里配（「配置 → 续期」）：检查间隔与「同一个号最少间隔」都存 `WAA_KEEPALIVE_PATH`（默认与账号文件同目录的 `keepalive.json`，0600），面板值优先、环境变量（`WAA_COOKIE_ROTATE_MS` / `WAA_ROTATE_MIN_AGE_MS`）兜底；保存即换挡，不用重启（日志「WAA 续期节奏已更新 检查间隔=… 最少间隔=…（面板）」）。最少间隔给 0 就是每次检查都续，等于关掉自适应。
- 最少间隔按「上一次真正碰过 Google 的时间」算（`cookieRotatedAt` 与 `rotateLastAt` 取大者）：续期回了 200 但一条 Cookie 都没换到也算一次，否则坏号会每一轮检查都被碰一次，正好是自适应想避免的那种频繁触碰。
- 被限流就退避：RotateCookies 回 429 时这个号记 `rotateBackoffUntil = now + WAA_ROTATE_BACKOFF_MS`（默认 120000），在那之前所有轮次都跳过它，日志打「WAA 续期被限流，先停 120 秒」；连续猛打只会让 Google 更认死这个会话。
- 续期结果和代际对齐：每个号有 `cookieGen`，重传/导入同一把号时 +1。续期请求在飞的时候若有人重传了这份登录态，回来的结果按旧一代算，直接丢弃并打「WAA 续期结果已过期，丢弃」——不写回，否则新 Cookie 会被上一代的结果顶掉。
- 同源账号一起更新：一个 `__Secure-1PSID` 可能对应多个账号行（同一个人传了两次、或公共池与私有池各一份）。续期成功后会把这批 set-cookie 同步给所有同 PSID 的号，日志打「WAA 同源账号一起更新 账号=… 兄弟=N 个」；同一轮里同一个 PSID 也只续一次，免得同一个会话在两处同时刷 Cookie。
- 续期记账（面板上每行「续期 N · 改 M 条 · PSIDTS K」）：`rotateAttempts` 打了几次、`rotateChanged` 累计写回多少条 Cookie、`psidtsHits` 其中几次真换到了 `__Secure-1PSIDTS`（那张会话票）。这三个数每轮都落盘（`续期记账`），重启不丢——目的就是让「续得勤有没有用」能用数字回答，而不是靠猜。
- 续期要先有账号级 seed（2026-12-05 实测）：RotateCookies 只对带 **LSID / `__Host-1PLSID` / `__Host-3PLSID`** 的导出回新的 `__Secure-1PSIDTS`；只从 `aistudio.google.com` 导出的那 24 条里没有这几张，Google 只回 `SIDCC` / `__Secure-1PSIDCC` / `__Secure-3PSIDCC`，会话票一个字节都不动。所以续期前先查这三个名字（`waaHasRotateSeed`），缺了就直接跳过并记 `rotateNoSeedAt`，日志「WAA 续期未做=N 个（导出里没有 LSID …）」，不再无意义地打 Google；后台账号行标「Cookie 不全 缺 LSID，续期换不到会话票」，概览写「Cookie 不全 N 个」，用户面板行上标「Cookie 不全」。
- 正确的导出姿势：浏览器登录那个号 → 打开 **accounts.google.com**（不是 aistudio 页面）→ Cookie-Editor → Export as JSON → 整段贴进面板。aistudio 页面导出的登录态能出号，但续期拿不到会话票，号会短命。
- 续期结果可疑会顺手探站：续期回 401，或回 200 但 `__Secure-1PSIDTS` 前后一模一样（活号每次都会滚动一条新的），就立刻调一次登录态探针，日志打「WAA 续期结果可疑，已探站 账号=… status=… 判定=…」。判死仍按探针那套（连续两次才停用）。
- 订阅等级巡检：每 `WAA_TIER_MS`（默认 12 小时）对没停用、且 `tierCheckedAt` 过期的号查一次 `MakerSuiteService/GetAiStudioBenefitTier`（先让签名器 mint 一次拿会话头，再 POST `[]`），结果写进 `tier`（Free / Pro / Ultra / Plus）并记 `tierCheckedAt`；等级变化时日志打「WAA 账号订阅等级 账号=… 旧 → 新」。后台「上游账号」每行状态后面显示等级，「概览 → 续期 / 探针」写「N 小时查一次订阅等级」，「配置 → 上限」有「WAA 订阅等级巡检」。等级只影响观感和限流判断，查不到只写一行失败日志，不影响出号。
- 续期/探针用的 UA 可以改（`WAA_USER_AGENT`），默认 `Firefox/152`：签名器是 SpiderMonkey + Firefox 152 宿主，外层请求头与 Proof 里声明的客户端环境不一致，比「Cookie 是从哪个浏览器导出的」更容易被判异常会话（对照 aistudio-api，它全程报 Firefox 152，理由相同）。2026-12-04 23:09 那版曾默认 Chrome 140，2026-12-05 改回 Firefox。
- 添加需要的 Cookie：`__Secure-1PSID`、`__Secure-3PSID` 这类 HttpOnly 的必须有（缺了回 400 `cookies_no_session`），页面上 `document.cookie` 拿不到，要从扩展导出。SAPISID 有就顺手标出来，签名器用的是同一份 Cookie 头。
- 从浏览器同步（默认自动，不用点按钮）：宿主侧每 5 分钟用 `waa-import-cookies.mjs` 从执行器的 CDP 抓 Cookie 写成 `WAA_INBOX_PATH`（容器里 `/data/waa-inbox.json`），relay 每 `WAA_INBOX_SYNC_MS`（默认 5 分钟）读一次，**看到 `savedAt` 比上次新就自动并进公共池**，日志「WAA 自动同步浏览器 Cookie 已更新/新增账号 条数=N（定时）」。同一份登录态走 `waaAddAccount` 的就地更新分支：Cookie 换成新的、停用与探针连败一起清掉，等于把掉登录的号直接复活。手动入口还在：面板「从浏览器导入 → 导入为账号」可以另起一个带标签的号，`cookies_no_session` 的拦截照旧。
- 自动同步的两道闸：`savedAt` 没变就整轮跳过（不重复写盘）；快照超过 `WAA_INBOX_MAX_AGE_MS`（默认 30 分钟）没更新就跳过并打「WAA 自动同步跳过：这份快照已经 N 分钟没更新（浏览器还开着吗）」——陈旧快照塞进池子只会得到一个很快掉登录的号。
- 谁写 Cookie：开了自动同步，浏览器就是唯一的写者。relay 的续期请保持关闭或很稀疏（面板「配置 → 续期」把检查间隔调到 1440 分钟），两边同时滚 `__Secure-1PSIDTS` 会互相判旧。
- 上传文件：添加表单下面是「选择文件…」，一个文件一个账号（.json 或 .txt），文件名去掉扩展名当标签，可以多选一次全加；浏览器读出文本后照样走 POST /admin/api/accounts/add，没有新增上传端点。坏文件（比如没有 __Secure-1PSID）会在下面那行逐个列出原因，好的照样进。
- 删除是两次点击：第一次按钮变「再点一次」，第二次才真删（等自动刷新几轮也不会丢，armed 状态存在页面 state 里）。
- 改标签：每行第一个按钮「改名」会在摘要行下面展开一条表单（输入框预填当前标签，Enter 或「保存」提交，「取消」收起），走 POST /admin/api/accounts/update 的 `label`，最长 64 字符；成功后摘要行下面显示「已改名」，页面 5 秒轮询重画也不会丢掉正在填的内容（输入值存在 state 里）。
- 归属与共享：后台「添加账号」里有「归属」下拉（公共账号池 / 某个 Key 的私有池），列表里「归属」这一格本身也是下拉（2026-12-06 起）：选中即改，走 `POST /admin/api/accounts/update` 的 `owner`，空串＝公共池、Key 的归属哈希＝它的私有池；原来行内那颗「并入公共池」按钮已删掉（下拉能表达同一件事，且能反向搬回私有池）。换池时服务端会收拾当前号：被搬走的号若原池的当前号，原池换下一个可用号，目标池没当前号就把它设成当前号。重复上传同登录态不会搬池（`keepOwner`），所以浏览器自动同步不会把私有号拉回公共池。脚本面板还有一个「共享账号」开关：不勾（默认）就把上传的号记在当前 Key 的私有池，勾上才进公共池。
- 脚本里一键上传（2026-12-04）：执行器面板「连接/断开/重启/换号」那行多了「上传账号」，点一下就用 Tampermonkey 的 `GM_cookie` 读当前登录账号的 14 条 Cookie（含 HttpOnly 的 `__Secure-1PSID`），经现有 WS 发 `{type:"account-upload", id, label, cookies:[{name,value}]}`，消息里还带 `shared`（面板「共享账号」开关），反代回 `{type:"account-upload-result", id, ok, accountId, label, cookieCount, shared, merged}` 或 `{ok:false, code, message}`（缺登录态就是 `cookies_no_session`）。服务端走的是同一个 `waaAddAccount`，标签默认「浏览器 /u/N」。**脚本从 0.2.0 起 `@grant` 由 `none` 改成 `GM_cookie`**，所以第一次点会在浏览器里弹一次 Cookie 权限确认。脚本 0.2.5 起面板多一行「账号标签」（`#pg-upload-label`）：填了就把它当标签上传，留空仍用「浏览器 /u/N」（粘贴退路是「浏览器 /u/N 粘贴」）。这一行在 0.2.6 之前压住了按钮：它被 grid 自动排到第 2 行第 2 列，输入框正盖在「上传账号 / 粘贴 Cookie」上并溢出面板。0.2.6 把标签行移到「反代 API Key」下面并令其独占一行（`grid-column:1 / -1`、限宽 360px），按钮行与展开后的粘贴框也明确跨满整行；同时删掉窄容器（≤520px）里两条强制行号 `grid-row`，否则窄面板里「反代 API Key / 账号标签」会被排到按钮行下面。脚本 0.2.7 起「粘贴 Cookie」支持一次贴多份：按「数组的数组 / `{accounts:[…]}` / 空行分段 / 每行一条 JSON」拆成若干份，每份发一条 `account-upload`（`id` 加 `-0`、`-1` 后缀，间隔 120ms），面板提示写成「上传中 2/3…」再收尾成「已把 3 个账号加进反代」；单份时行为与以前一样。
- 这条链路的两个硬前提（2026-12-04 查证）：一是脚本更新后**必须刷新 AI Studio 页面**，脚本只在页面加载时注入，旧页面里没有新的 `GM_cookie`；二是 Tampermonkey 官方文档写明「HttpOnly Cookie 目前只有 Beta 版支持」，正式版 `GM_cookie` 拿不到 `__Secure-1PSID`，会报「读到的 Cookie 里没有登录态」。换 Beta（Chrome 商店 id `gcalenpjmijncebpfijmoaglllgpjagf`）后记得在旧版里禁用脚本，避免两个管理器各注入一份面板。不想换 Beta 就走后台「从浏览器导入」（宿主 cron 每 5 分钟从容器 Chrome 的 CDP 取 14 条含 HttpOnly 的 Cookie）或 Cookie-Editor 导出后粘贴/上传文件。

## 掉号告警

某个池一个可用号都不剩时（全部冷却 / 停用 / 掉登录），relay 会推一条 Webhook，没恢复就按间隔重复提醒。检查时机跟着登录态探针走（每 10 分钟一轮），所以最迟一轮探针后就会报。

- Webhook 存法：面板「配置 → 掉号告警」里填，落盘 `WAA_ALERT_PATH`（默认与账号文件同目录的 `alerts.json`，容器里就是 `/data/alerts.json`，0600），结构 `{webhook, repeatMinutes, updatedAt}`。生效值 = 面板那份 **优先**，没有再取环境变量 `WAA_ALERT_WEBHOOK`；两者都没有就只写日志（日志里那条会带「没有配 Webhook，只写日志」）。
- 地址只显示掩码：接口和页面回的都是 `https://discord.com/api/webh…` 这种（origin + 路径前 8 字符），日志里也只打掩码。要换就重新填一遍，没有「读出原值」这条路。
- 提醒节奏：`repeatMinutes`（默认 30，可在面板改）内同一个池只提醒一次；池恢复时会再推一条「已恢复可用」，并清掉提醒计数。日志里是「WAA 掉号告警 <池> 共=N 可用=0 第 K 次（启动/探针）」和「WAA 掉号恢复 <池> 可用=X/Y」。
- 消息体同时带 `content` 和 `text`（同文），Discord 与 Slack 的入站 Webhook 都认。推送走的是与上游同一条出口（配了 `WAA_PROXY` 就走隧道），所以容器里打不通外网也能发。
- 「发测试」按钮会立刻推一条测试消息并回 `{ok}`；失败时日志写「WAA 告警推送失败 status=…」。面板一次只允许一个 Webhook，想同时发两处就自己在中间挂个转发。

## 失败调用救援

执行器不支持真正的工具调用：模型想调工具时，页面要么在 part 里给出原生调用（`[name, args, "call_..."]`），要么回一条 `Malformed function call: call:...` 字符串。这两种形态 `extractResponseText` 都取不到字，中继直发 200 就是空正文。中继把三件事翻译成 OpenAI 看得懂的形状，界面上分成三档，各自可关：

- `reply`（默认开）：reply 类工具调用（名字里带 reply / response，例如 `soliumbra_reply`）参数里的正文并进 `content`，这通调用从 `tool_calls` 里摘掉。关掉后调用原样回 `tool_calls`，正文留在参数里。
- `notools`（默认开）：客户端没声明 `tools` 时，把调用参数/调用体当正文回（否则它消费不了 `tool_calls`，界面上就是一条空回）。关掉后这类请求可能回空正文 —— 面板那条提示就是警告这个。
- `malformed`（默认开）：上游回 `Malformed function call: call:NAME{...}` 时把里面的正文捞出来当 `content`。关掉后按失败调用还原成 `tool_calls`（`malformedCallShape`）。

优先级：面板（`features.json`）→ 环境变量（`PG_SALVAGE_REPLY` / `PG_SALVAGE_NOTOOLS` / `PG_SALVAGE_MALFORMED`，认 on/1/true/yes 与 off/0/false/no）→ 默认全开。`features.json` 只存面板值，`null` 原样落盘，所以「面板没动过、跟着环境变量走」这件事不会被一次保存固化成硬值；面板上「生效 / 来源」两行就是给你看当前到底哪一档开着、值是谁给的。

救援可见（三个地方，同一个分支名）：非流式回 `x-pg-salvaged: reply|notools|malformed` 响应头；流式在 SSE 里发一帧注释 `: x-pg-salvaged <分支>`（注释帧，客户端解析器会跳过，不影响 OpenAI 兼容）；服务端日志「失败调用救援 分支=… name=… chars=… model=…」。后台请求页多一列「救援」（灰字 reply / notools / malformed，没救过是 `-`），统计条里多一个「救援 N」，`/admin/api/requests` 每条带 `salvage` 字段、`stats` 带 `salvaged`。

取义：这不是「多救一点」的开关，而是「关掉哪一档就退回哪一档的老行为」。三个全关 = 救援恢复成上线前的样子（reply 并正文、没工具时捞参数、malformed 捞正文都不做）。

启动时读一次 `features.json`；文件不存在（从没在面板存过）就静默按默认全开，不打印加载行——要确认生效值看面板「来源」或 `GET /admin/api/features`。

## 两条入口（WAA / 浏览器执行器）

同一个进程同时接两条腿，按**请求路径**分，不看环境变量、也不看请求头：

- `/v1/*`、`/v1beta/*` → **WAA 直连**（签名器 + 账号池里的 Cookie，不经浏览器）。
- `/page/v1/*`、`/page/v1beta/*` → **浏览器执行器**（用户脚本连 `/api/playground/ws` 报到的那些页面）；服务端把前缀 `/page` 去掉后按原来的 `/v1...` 处理，所以同一个客户端换一下 baseURL 就能走另一条腿。
- 两条腿之间**没有兜底**：WAA 没号可用就按原样回 503 `waa_cookies_missing`，不会偷偷改用浏览器执行器（反之亦然）。哪条腿失败就报哪条腿的错，避免同一条请求重复烧额度。
- 没有「默认出口」这个概念了：`UPSTREAM` 只是环境标签（`/healthz` 的 `mode`、启动日志），不再决定任何一条请求怎么走；`route.json`、后台「出口」下拉、`x-pg-route` 请求头都已移除。
- 两个模式共用一套进程：账号池、掉号告警、续期设置、模型清单启动就加载；续期 / 登录态探针 / 订阅等级巡检**无条件排程**（不再看默认出口），所以只跑执行器时 Cookie 也照样续、照样探。
- 页面：概览「入口」一行写 `WAA 直连 /v1 · 浏览器执行器 /page/v1 · 在线执行器 N 个`；配置页没有出口面板了。

## 公共池 Key

公共账号池可以挂一把自己的 Key（`api-keys.json` 里的 `publicPool` 字段），生成、重新生成、停用启用、以及「只限专用 Key」都在后台「API Key」页最上面那块。

- 存法：与后台 Key 同一个文件 `/data/api-keys.json`（0600），结构 `{ savedAt, keys: [...], publicPool: { key, disabled, restricted, createdAt, updatedAt } }`；明文只在生成时回一次，列表里只有掩码。
- 默认语义：它只是一把普通 Key —— 能调接口、有自己的私有池、跟 `API_KEYS` 里那些等价，公共池照旧对所有人开放（谁都可能兜底到公共池）。
- 勾上「只允许这把 Key 使用公共账号池」之后才变成门票：`restricted` 落盘，请求路由里 `publicPoolAllowed(apiKey)` 决定要不要把公共池放进候选池；其它 Key 自己的号都用光时回 503 `公共账号池只对公共池 Key 开放，这个 Key 没有自己的可用账号（可到用户面板上传自己的 Cookie）`，用户面板的摘要行也会写「只对公共池专用 Key 开放，你的 Key 用不到」。
- 重新生成：换一个新值并立刻把旧值从可用名单里摘掉（旧 Key 马上 401），`restricted` 保持不变。
- 停用：从可用名单摘掉（401），同时把 `restricted` 清成 false —— 否则会出现「门票被停用、公共池对谁都不开」这种没人能用的状态。停用状态下再想打开「只限专用 Key」回 400 `public_key_disabled`。
- 接口：`POST /admin/api/keys/public/generate`（无需请求体，回 `{ ok, key, saved, publicPool }`，`key` 只此一次）、`POST /admin/api/keys/public/update`（`{ disabled?: boolean, restricted?: boolean }`）；`GET /admin/api/keys` 的 `publicPool` 里有 `has / mask / owner / disabled / restricted / active / createdAt / updatedAt / sharedCount`。三个都走后台账的鉴权（会话 Cookie 或 API Key）。
- 用户面板的 `/me/api/accounts` 里 `shared` 多了 `allowed`（这个 Key 现在能不能用公共池）与 `restricted`（全局开关是不是开着）。

## 用户面板

给持 Key 的人自己用的页面：`GET /panel`（公网 `/pg/panel`），独立文件 panel.html，放法与 admin.html 一样。

- `PANEL_PAGE_PATH` 默认 `<server.js 所在目录>/panel.html`；读不到回 503 `panel_page_missing`，别的接口不受影响。
- 登录不用口令：直接填自己的 API Key，存在这个标签页的 sessionStorage 里，之后每次请求带 `Authorization: Bearer`。
- 能做的：看自己私有池的账号（标签 / 邮箱 / Cookie 条数 / 是否含登录态 / 是否当前 / 冷却 / 成功失败 / 最后错误）、加 Cookie（粘贴整条头、Cookie-Editor JSON，或选文件）、改名、改邮箱、停用启用、设为当前、删除。
- 一次加多个：粘贴框里可以一次给多份（一份一段、中间空一行；也能贴「数组的数组」、「`{accounts:[{label,cookies},…]}`」或每行一条 JSON），页面自己拆开逐份提交，成功几个就报几个（「3 个账号已加进你的池」；失败会点名是第几份、什么原因）。给多份时标签按「标签 1」「标签 2」编号，那份自带 `label` 的优先用它。文件框可多选，一个文件里装多份也会按同样规则拆开，标签用文件名（多份时加 ` 1`、` 2` 后缀）。
- 一行一个凭证（2026-12-04 13:23）：添加凭据是一组行，每行左边写这一条的名字（标签），右边贴这一条的 Cookie；「再加一条」加一行、「删除这条」去掉一行（只剩一行时不显示），「提交这一批」按行逐条提交，一行落一个号，标签就是它的名字。空行会被跳过；某一行里塞了多份（空行分段、数组的数组、`{accounts:[…]}`、每行一条 JSON）仍会拆开，标签按「名字 1 / 名字 2」编号，那份自带 `label`/`name` 的优先。文件框可多选，文件名当标签。
- 两个动作都是两次点击：删除（第二次写「确认删除」）、并入公共池（第二次写「确认共享」），第一次只把按钮改成确认态，5 秒轮询重画也不会退回（待确认状态存在 state 里而不是 DOM 上）。
- 改名：行内「改名」在摘要行下面开一条表单（预填当前标签，Enter 或「保存」提交，「取消」收起，空标签会被拦下），走 POST /me/api/accounts/update 的 `label`，最长 64 字符。
- 并入公共池：把自己的号交出去 —— 清掉 owner，之后任何 Key 没自己的号时都能用它；自己也能继续用，但不再独占，面板里不能收回（要收回得让管理员改归属）。公共池当前号为空时，共享进来的号会成为公共池的当前号。
- 做不到的：看不见也改不了公共池和别人的池；别人的号 share 一律 404。搬回私有池仍然只有后台口令能做。
- 接口 `/me/api/*` 只认 API Key，不认后台口令；别的池的 id 一律 404 `account_not_found`，不透露存在性。
- 5 秒轮询只刷当前视图；焦点在表单里时不重画，重画也会把已填的值放回去。

## 数据从哪来

三份环形缓冲都在进程内，重启清空（和 /admin/errors 一样）：

- `recentErrors` 200 条：既有，失败请求的元信息。
- `recentRequests` 200 条：新增，`PendingRequest.settle()` 里落一条 —— 时间、掩码 Key、模型、流式、状态、错误码、耗时、响应字节、分片数。**不存 prompt、不存图片、不存完整 Key。**
- 同一条里还有三个计时点：`waitMs`（`PendingRequest.addChunk()` 记的第一块到达时刻 − 请求建立时刻，含排队/上游排队）、`firstTextAt`（第一段可见正文）、`totalMs`。`annotateRequest()` 在落账后把它们折成 `ttftMs`（首字 = `firstTextAt` 或 `waitMs`，不早于 0、不晚于总耗时）、`genMs`（生成 = 总耗时 − 首字）、`tps`（tokens ÷ 生成耗时，生成耗时 <200ms 时退回 tokens ÷ 总耗时）。
- `recentLogs` 500 条：新增，`log()` 顺带 push，带自增 seq 供增量拉取。

累计量 `totalServed` / `totalFailed` 同样在 settle() 里加，供「概览」显示。

## 页面

单文件、无外部依赖（不引 CDN，容器里也能开）。

- 七个视图：概览 / 请求 / 错误 / 账号池 / 模型 / 日志 / 配置。
- 页面被反代挂在子路径下（如 `/pg/admin`）也能用：接口地址从 `location.pathname` 推出来，不写死站根。
- 登录用后台口令换会话 Cookie（HttpOnly，页面脚本读不到，也不往 localStorage/sessionStorage 写任何凭据）；401 立刻退回登录。
- 「配置 → 口令」里能改口令，改完其他标签页要重新登录。
- 自动刷新 5 秒一次，只刷新当前视图，页面隐藏时跳过。
- 请求与错误支持文本过滤、状态过滤；日志支持增量、暂停、清屏。
- 「请求」视图每个窗口现算一份统计条：近 N 条 · 成功 / 失败 · 平均首字 · 平均生成 · 平均耗时 · 平均 TPS · tokens；同一窗口里出现多个模型时，上面再加一张「按模型平均」表（条数、失败、平均首字 / 生成 / 耗时 / TPS、tokens）。逐条表在状态后加了首字 / 生成 / tokens / TPS 四列 —— 平均只统计成功行，TPS 再排除算不出来的行（没有 usage、或生成耗时为 0）。
- 版式取向是有意为之：近黑底、1px 细线、无圆角、无阴影、无渐变、无图标，数字等宽右对齐，状态用 7px 方块而不是彩色胶囊。

## 部署

```bash
docker create --name pg-relay-tmp pg-relay:latest
docker cp server.js pg-relay-tmp:/app/server.js
docker cp admin.html pg-relay-tmp:/app/admin.html          # 新增，漏了 /admin 就是 503
docker commit pg-relay-tmp pg-relay:admin-<日期>
docker tag pg-relay:admin-<日期> pg-relay:latest
docker compose up -d --force-recreate relay
```

回滚：换回上一版镜像 tag，或只把旧的 server.js + admin.html 拷回去重启。

上面这套流程现在有脚本，一条命令走完：

```bash
bash out/relay/deploy.sh                 # 语法检查 → 对比 md5 → 上传 → 备份 → 重建镜像 → 重启 → 自检
bash out/relay/deploy.sh --force         # 文件没变也重建
bash out/relay/deploy.sh --reset-password # 顺手重置后台口令，新口令打进新容器日志
```

- 文件没变会直接跳过（退出码 0），所以可以无脑重跑；备份名 `server.js.bak-deploy-<时间戳>`、镜像 tag `pg-relay:deploy-<时间戳>`。
- 自检三项：容器内 `/healthz` 200、`/admin` 200 并打印字节数、不带凭据的 `/admin/api/accounts` 应该 401。
- 上一版镜像 id 记在服务器的 `.last-prev-image`，脚本结束时把回滚命令打出来。
- 环境变量可覆盖：`RELAY_HOST`、`RELAY_KEY`、`RELAY_DIR`、`RELAY_CONTAINER`、`RELAY_SERVICE`（compose 服务名，默认 `relay`）。
- 脚本只传 `server.js` 和 `admin.html`；改执行器用户脚本（`playground-executor.user.js`）仍是另一条路。
- 注意它会 `--force-recreate`：会话全部失效要重新登录，而「初始口令」那行日志只属于新容器 —— 口令本身在 `/data/admin-auth.json` 不变，但旧日志里的明文就找不回来了。

## 本地怎么跑

仓库根目录的 package.json 是 `"type": "module"`，直接 `node out/relay/server.js` 会报 `require is not defined in ES module scope`。复制到一个没有 package.json 的目录再跑：

```bash
mkdir -p /tmp/pgtest && cp out/relay/server.js out/relay/admin.html /tmp/pgtest/
cd /tmp/pgtest && PORT=8791 API_KEYS=test node server.js
# http://127.0.0.1:8791/admin
```

## 上线（2026-12-04 09:14）

- 镜像：`pg-relay:admin-20261204-091406`（791cd0d18597，323MB）＝ `latest`；回滚点 `pg-relay:alwaysdigest`（e9be1d26fd17）。
- 服务器 /srv/pg-relay 备份：`server.js.bak-admin-20261204-091406`（259,909 字节，页面模式之前那一版）。
- 容器内 `/app/server.js` 270,058、`/app/admin.html` 35,404，重启后 healthy。
- 实测（容器内打 127.0.0.1:8787）：healthz 200、`/admin` 200（33,773B）、未带 Key 的 overview 401、overview/config/requests/logs/errors/models 全 200、公网 `https://…/pg/admin` 也是 200。
- 真流量验证：`gemini-4-hydrogen` 429（额度用尽，上游 6 小时后恢复，与本改动无关）；`假流式-gemini-4-argon` 流式 200、6 帧；`/admin/api/requests` 随后出现两行真实记录（掩码 Key、模型、状态、耗时、字数、分片），签名器 status 转为 ready。
- 注意：宿主机 8787 端口上跑的是另一个进程（管理台 SPA），**不是** relay；relay 的 8787 只在容器网络内，验证要在容器里打 127.0.0.1。

## 上线（2026-12-04 09:30，口令）

- 镜像：`pg-relay:pass-20261204-093012` ＝ `latest`；回滚点 `pg-relay:admin-20261204-091406`。
- 服务器备份：`server.js.bak-adminpw-20261204-093012`、`admin.html.bak-adminpw-20261204-093012`。
- 容器内 `/app/server.js` 280,893、`/app/admin.html` 39,544；`/data/admin-auth.json` 156 字节、0600、属主 node。
- 实测（容器内打 127.0.0.1:8787）：`/admin` 200、session 200（未登录）、错口令 401、对口令 200 且 Set-Cookie 带 HttpOnly、带 Cookie 拉 overview/config 200、logout 后同一 Cookie 401、错「当前口令」改口令 401、**API Key 打 /admin/errors 仍 200**、不带任何凭据 401。
- 公网 `https://…/pg/admin` 200（40,186B，含新登录门），`/pg/healthz` 200。
- 本地还验过：8 次错口令后第 9 次 429、锁定期间正确口令也 429；重启进程后旧 Cookie 失效但口令仍在（文件持久化）。

## 上线（2026-12-04 09:40，子路径修复）

- 症状：公网 `/pg/admin` 能打开，但页面里所有接口 404 —— 页面写死了站根 `/admin/api/...`，反代走的是 `/pg/admin/api/...`。
- 修法：页面按 `location.pathname` 推接口前缀（`var BASE = location.pathname.replace(/\/+$/, "")`，请求时 `BASE + path.replace(/^\/admin/, "")`）。
- 顺带修：`/admin/errors`、`/admin/usage`、`/admin/models`、`/admin/models/refresh` 原来只认 API Key，面板用会话 Cookie 打开「错误 / 模型」页会 401 并被踢回登录门 —— 改成 `adminAuthed`（会话或 Key 都行）。
- 镜像：`pg-relay:prefix-<ts>` ＝ `latest`；服务器备份 `server.js.bak-prefix-<ts>`、`admin.html.bak-prefix-<ts>`。
- 公网实测（只用会话 Cookie，不带 API Key）：page 200（页面里含 BASE）、login 200、overview / errors / models / requests / logs / config 全 200、不带凭据 overview 401；容器内用 API Key 打 /admin/errors 仍 200（bot 不受影响）。
- 本地复现手段：起一个把 `/pg/*` 去掉前缀转给 8791 的小代理（`node proxy.mjs`），浏览器访问 `http://127.0.0.1:8792/pg/admin` 就能复现子路径问题。

## 上线（2026-12-04 09:59 ~ 10:35，上游账号）

- 镜像链：`pg-relay:accounts-20261204-095925` → `accounts2-1012`（当前号优先）→ `accounts3-1020` → `accounts4-1026`（登录态失效换号）＝ `latest`；回滚点是各步之前的 latest。
- 服务器备份：`server.js.bak-accounts-20261204-095925`、`server.js.bak-accpref-20261204-1012`、`server.js.bak-mintfallback-*`、`admin.html.bak-accounts-*`。
- 迁移实测：启动即把老的 `/data/waa-cookies.json` 变成「账号 1」，写出 `/data/waa-accounts.json`（0600、pguser:pguser），healthz 的 `upstream.accounts` = `{count:1,usable:1,activeId:…,maxTries:3}`。
- 真流量：`gemini-4-argon` 200（14.9s 冷启 / 5.2s 热）；换号实测 —— 加一个假 Cookie 的号并设为当前，请求最终 **200**，日志依次是「WAA 账号登录态失效 账号=坏Cookie 冷却=600s 换号重试」→「WAA 直连完成 账号=账号 1」，坏号在面板里显示「无权限冷却 582s」，代价是该次请求 19s 而不是 5s。
- 宿主侧 inbox 同步：`/srv/bin/pg-waa-inbox.sh`（`docker run --network host -u 1000:1000` 跑 `waa-import-cookies.mjs`，`OUT=/data/waa-inbox.json`），crontab 每 5 分钟一行 `*/5 * * * * /srv/bin/pg-waa-inbox.sh`，日志 `/srv/bin/pg-waa-inbox.log`（超 200KB 自动截到末尾 50KB）。停用：`crontab -e` 注释那行。实测 2026-12-06 前抓到 14 条含 `__Secure-1PSID`、面板显示「含登录态」，但**没有账号级 seed**（`LSID` / `__Host-1PLSID` / `__Host-3PLSID`）—— 这批号续期只能换回 SIDCC 类 Cookie。2026-12-06 改过白名单（`SAME` 14 条按 `.google.com` 优先、`ACCOUNTS` 6 条按 `accounts.google.com` 优先，过滤已过期），现在抓到 20 条、日志打 `seeds=3`。
- 口令：这一轮为拿到初始口令又重新生成了一次（删 `/data/admin-auth.json` 后 recreate），新口令在当前容器日志里，读法 `docker logs pg-relay | grep 初始口令`，登录后到「配置 → 口令」改掉。**再 recreate 一次这行就没了**，所以先改再说。
- 公网：`https://…/pg/admin` 200（50,244B，含「上游账号」与「从浏览器导入」）；`/pg/admin/api/accounts` 不带凭据 401。

## 上线（2026-12-04 10:19，上传文件）

- 只改 `admin.html`：添加表单下面多了「选择文件…」，一个文件一个账号，文件名去掉扩展名当标签，可多选；读文件在浏览器里做，内容仍交给 `POST /admin/api/accounts/add`，服务端没加端点。
- 顺手修：提示行原来直接被 5 秒自动刷新重渲染吃掉，现在三条提示（添加 / 上传 / 导入）都存进页面 `state` 再渲染，刷新几轮也在。
- 部署用的是 `out/relay/deploy.sh`：镜像 `pg-relay:deploy-20261204-101936` = `latest`，回滚点 id 在脚本输出里（`sha256:9b1fdc38…`）。容器重建后会话失效，口令文件没动，用原口令登录。
- 线上核对：`/admin` 49,422 字节，包含 `选择文件` 与 `btn-acc-file`；`/admin/api/accounts` 不带凭据仍 401；healthz `upstream=waa accounts:1`。
- 本地验证方式：把页面挂到临时目录跑 `node server.js`，用 CDP `Runtime.evaluate` 造 `DataTransfer` 塞三个 `File`（两条有效、一条没有 `__Secure-1PSID`）触发 `change`，结果 2 个进表、坏的单独报「这份 Cookie 里没有 __Secure-1PSID / SID」，等过一轮自动刷新提示仍在。

## 上线（2026-12-04 10:50，账号池归属）

- 三件一起传：`server.js`（账号归属 / 每池当前号 / 私有→公共选号）、`admin.html`（归属列 + 归属下拉 + 并入公共池 + 概览显示公共/私有数）、用户脚本 `0.2.1`（面板「共享账号」开关，上传时带 `shared`）。
- `bash out/relay/deploy.sh`：镜像 `pg-relay:deploy-20261204-105034` = `latest`；回滚点是脚本打印的 `sha256:bca8cb91…`（上一版 `deploy-20261204-101936`）。
- 自检：healthz 200、`/admin` 200（50,570B）、无凭据 `/admin/api/accounts` 401、`/userscripts/playground-executor.meta.js` = 0.2.1。
- 线上核对（容器内 node 打 127.0.0.1:8787）：`/admin/api/accounts` 里 `summary.sharedCount=1`、`pools.keys` 给出两把 Key 的掩码（`pg_7…FY_N`、`pg_q…Cw0I`）、迁移来的「账号 1」标成 `池=公共` 且是该池当前号；`gemini-4-argon` 一次请求 200（14.2s），日志 `WAA 直连完成 model=gemini-4-argon 账号=账号 1 池=公共 分片=3`。
- 本地怎么验的：临时目录跑 `node server.js`，用环境变量 `FAKE_MINT` 把一个假签名器塞进 `waaMintProof`（只改临时副本，不进仓库），记录每次 mint 用的 `__Secure-1PSID` 并按号返回「隔离登录态失效」，于是能直接看到选号顺序：Key A → 自己的号 → 回落公共号；同一 Key 再来一次直接走公共号；Key B 直接走公共号。另验：重复上传同登录态 `merged:true` 且**不搬池**、认领公共号才搬、未知 owner 回 400、`并入公共池` 后 `sharedCount` 加一。

## 上线（2026-12-04 11:05，脚本 0.2.2 文案）

- 只改用户脚本的报错文案（提「先刷新页面」「正式版拿不到 HttpOnly，只有 Beta 支持」），版本 0.2.2；
- `bash out/relay/deploy.sh`：镜像 `pg-relay:deploy-20261204-110538` = `latest`，回滚点 `sha256:fae320e5…`（上一版 `deploy-20261204-105034`）；
- 自检：healthz 200、`/admin` 50,570 字节、无凭据 accounts 401、`userscript 200 0.2.2`；公网 `…/pg/userscripts/playground-executor.meta.js` = `@version 0.2.2`，正文能 grep 到「只有 Beta 支持」。

## 上线（2026-12-04 11:28，脚本 0.2.4 粘贴退路）

- 起因：用户机器上面板报「Tampermonkey 没提供 GM_cookie」，0.2.3 加的诊断串显示「没有 GM_info」——说明那个页面里跑的是**没有 GM 权限的副本**，一键读取这条路在 TM 没把 `@grant` 生效时走不通。
- 脚本 0.2.4 新增退路：连接按钮那排多一个「粘贴 Cookie」，点开出现文本框 + 「发送粘的 Cookie」，内容原样作为 `cookies` 字符串发给 `account-upload`，反代侧 `waaParseCookieInput` 自己认数组 / `{cookies:[…]}` / 整条 `name=value; …` 头，所以不需要任何扩展权限。
- 本地 E2E（临时目录跑 `server.js` + Node 内置 WebSocket）：发 `cookies: "SID=…; __Secure-1PSID=…; SAPISID=…"` → `{"type":"account-upload-result","ok":true,"cookieCount":3,"shared":false,"merged":false}`，`/admin/api/accounts` 出现该号（`hasPsid` 与 `hasSapisid` 均 true，私有池），日志 `执行器上传账号 … 池=私有`。
- 部署：镜像 `pg-relay:deploy-20261204-112802` = `latest`，回滚点 `sha256:6851bc82…`；自检 `userscript 200 0.2.4`，公网 `meta.js` = 0.2.4，正文 4 处 `pg-upload-paste`。

## 上线（2026-12-04 11:50，用户面板）

- 一次 `bash out/relay/deploy.sh` 传三件：server.js、admin.html、panel.html（脚本已把 panel.html 纳入哈希比对、scp、docker cp 与自检）。镜像 `pg-relay:deploy-20261204-115055` = `latest`，回滚 `sha256:592324c2e4a5dbe3cee6aae53bc843c3635125c5002d81825141da8a2021aaae`。
- 自检：healthz 200（`accounts:2`）、admin 200 50,570B、accounts(no auth) 401、panel 200、me(no auth) 401、userscript 0.2.4。
- 容器内：/app/server.js 329,702、/app/admin.html 53,527、/app/panel.html 22,271（与本地逐一相同）。
- 公网：`/pg/panel` 200、`/pg/me/api/accounts` 无 Key 401；容器内用真 Key 打 8787：me 200（该 Key 私有池 0、公共池 1「账号 1」）、`share` 未知 id 回 404 `account_not_found`、缺 body 也 404。
- 本地验证过的路径（部署前）：加号/停用/启用/设为当前/删除/共享、别人的号 404、两次点击（等 6.5 秒跨一轮轮询仍在确认态）、选文件上传按文件名当标签、`/panel` 与子路径挂载都能用。

## 上线（2026-12-04 12:15，改名 / 脚本标签）

- 只改前端与用户脚本，server.js 与上一版完全相同（md5 未变）：admin.html 55,763、panel.html 24,258、playground-executor.user.js 0.2.5（224,817）。
- 一次 `bash out/relay/deploy.sh` → 镜像 `pg-relay:deploy-20261204-121527` = `latest`，回滚 `sha256:09323898aa1f2ae1beffcf8d1c5ce80bcc9eb62a85d406f41211e1ea5071e1cc`。
- 自检：healthz 200（`accounts:2`）、admin 200 52,758B、accounts(no auth) 401、panel 200 22,512B、me(no key) 401、userscript 200 0.2.5。
- 容器内 /app 四个文件与本地逐一相同；公网 `/pg/admin` 200（含 `data-acc="rename"`）、`/pg/panel` 200（含 `data-act="rename"`）、meta.js = 0.2.5。
- 本地验过的路径：后台改名（表单预填当前标签、Enter 保存、取消收起、摘要行下显示「已改名」、等 6.5 秒跨一轮 5 秒轮询标签仍是新的）、面板改名同样三条；脚本 0.2.5 的 `#pg-upload-label` 只在 AI Studio 页面里才渲染，本地验不了，靠 `node --check` 与对线上旧版 diff（只多了 `uploadLabel()`、输入元素、两处 label 计算、版本号）保证。
- 脚本更新后仍要**刷新 AI Studio 页面**才会生效（TM 只在页面加载时注入）。

## 上线（2026-12-04 12:26，新建 API Key）

- 只动 server.js + admin.html（panel.html、用户脚本没变，deploy.sh 一并核对过哈希）。
- 镜像 `pg-relay:deploy-20261204-122659` = latest；回滚 `sha256:a69e19fb7706adf99893230a979283bec975c9af72848e044856fed68fed8d37`。
- 自检：healthz 200（`accounts:2`）、admin 200 58,878、panel 200 22,512、userscript 0.2.5、容器 healthy。
- 容器内核对（用 `API_KEYS` 第一把 Key 打 127.0.0.1:8787）：list 显示 `env:2 items:0 openMode:false`；新建 → 明文 35 位、`saved:true`，新 Key 打 `/admin/errors` 与 `/me/api/accounts` 都 200；停用后 401；启用后 200；删除后 401，环境变量那把仍 200。清完 `/data/api-keys.json` 为 `{"savedAt":…,"keys":[]}`、`-rw------- node node`。
- 公网：`/pg/admin` 200 且含 `id: "keys", label: "API Key"` 与 `function viewKeys`、四处 `admin/api/keys*`；`/pg/admin/api/keys` 无凭据 401；`/pg/panel` 200。
- 本地验过（临时目录，已删）：生成 / 停用 / 启用 / 改名 / 删除、命名去重（同 Cookie 会 `merged:true` 且不搬池）、生成的 Key 建私有号后 `/me/api/accounts` 能看到、`summary.pools.keys` 里按掩码出现；重启后 Key 仍可用（文件持久化）；把所有 Key 停用后任意 Key 一律 401（不会退回免校验）；会话 Cookie 也能打这套接口；页面上的「再点一次」删除跨过一次 5 秒轮询仍有效。
- 前后对比：用服务器上的旧 server.js + admin.html 在 8795 起一份对照服务，同一 1440×900 视口、同一口令登录，左栏从 8 项变 9 项（多出「API Key」），其余版式一致。

## 上线（2026-12-04 12:35，脚本 0.2.6 面板布局）

- 只改用户脚本：server.js / admin.html / panel.html 的 md5 与上一版完全相同（deploy.sh 的比对结果三件一致，只有用户脚本变了）。镜像 `pg-relay:deploy-20261204-123543` = latest；回滚 `sha256:e930299ed959669781aec6c174303815bd54bc098cd0e59f52d2a61dd201dcec`。
- 0.2.6 改的是：账号标签从按钮行之后移到「反代 API Key」之后，加 `grid-column:1 / -1;max-width:360px`；`.pg-connection-actions` 跨满整行；`#pg-upload-paste-box` 的 style 追加 `;grid-column:1 / -1`；删掉 `@container (max-width: 520px)` 里 `.pg-connection-options` 的 `grid-row: 2` 与整条 `.pg-connection-actions { grid-row: 3 }`。
- 自检：healthz 200（`accounts:2`）、admin 200 58,878、panel 200 22,512、userscript 200 0.2.6、容器 healthy。
- 线上核对：`meta.js` = `// @version 0.2.6`；公网 `.user.js` 里 `grid-column:1 / -1;max-width:360px`、`margin-top:10px;grid-column:1 / -1`、`class: "pg-connection-actions",` 各 1 命中；容器 `/app/playground-executor.user.js` 224,876 字节且含该样式。
- 这次没有只看 `node --check`（上一版就是这么漏的）：本地架了一个能真跑脚本的页面——自签证书（`openssl req -x509 … -addext "subjectAltName=DNS:aistudio.google.com"`）+ Chrome 的 `--host-resolver-rules="MAP aistudio.google.com 127.0.0.1:8443"` 让 `location.origin` 对得上，页面里给脚本一个 `nonce` 让它按真实路径注入（脚本要求 `script[nonce]` 才能进页面上下文）。
- 量到的矩形（1440 视口）：修复前标签输入框 x=1173 w=214，与「上传账号」（1139–1221）、「粘贴 Cookie」（1229–1311）重叠；修复后 label 独占一行 360px、六个按钮全部可见、无重叠，展开粘贴框时 textarea 与表单一样宽（593）。窄容器（480 视口，host 466）顺序是 服务器地址 → 反代 API Key → 账号标签 → 按钮行 → 开关行，无碰撞。
- 脚本更新后仍要**刷新 AI Studio 页面**才会生效（Tampermonkey 只在页面加载时注入）。

## 上线（2026-12-04 12:48，公共池 Key）

- 改 server.js + admin.html + panel.html（脚本 0.2.6 未动，deploy.sh 的哈希比对着实了这一点）。镜像 `pg-relay:deploy-20261204-124821` = latest；回滚 `sha256:151dd2eed155529a11aa9cfbc1efaa47ecdca90f66ac7e00b0e612b412f841d0`。
- 自检：healthz 200（`accounts:2`）、admin 200 63,438B、accounts(no auth) 401、panel 200 22,590B、me(no key) 401、userscript 200 0.2.6、容器 healthy。
- 线上核对（容器内用 `API_KEYS` 第一把打 127.0.0.1:8787）：`/admin/api/keys` 200 且 `publicPool` = `{has:false, restricted:false, disabled:false, sharedCount:1}`；`/me/api/accounts` 的 `shared.allowed` = true；`gemini-4-argon` 真发一条回 200「Ok」（没有这把 Key 时行为不变）。公网 `/pg/admin` 200 且含 `publicKeyPanel`、`/pg/panel` 200 且含新的受限文案、`/pg/admin/api/keys` 无凭据 401。
- 本地验过的路径（临时目录）：未生成时 `has:false` → 生成（35 位、`saved:true`、公共池 1 个号）→ 新 Key 打 `/admin/errors` 200 → 打开 restricted 后用户 Key 的 `/v1beta` 回 503 那句文案、公共池 Key 能进到签名器（本地无签名器，所以是 502 `WAA 签名进程启动失败`，说明号被选中了）→ 停用后 401 且 restricted 自动清零 → 停用态下开 restricted 回 400 `public_key_disabled` → 重新启用 200 → 重新生成后旧 Key 401、新 Key 200 → 重启进程后 `publicPool` 仍在、restricted 仍生效（日志有 `后台 Key 已加载 … 公共池Key=启用 只限专用Key=是`）。
- 前后对比：把线上旧 server.js + admin.html 拉回本地起 8797、同一份数据、同一 1424×805 视口截图，「API Key」页 Before 没有「公共池 Key」这块，After 多出它；其余版式（近黑底、1px 细线、小写字母距表头、无圆角/阴影）一致。

## 上线（2026-12-04 12:55，一次贴多份）

- 只改前端与脚本：panel.html（22,590 → 27,458 字节，新增 `accountChunks` / `batchListOf` 拆批逻辑与提示文案）与 `playground-executor.user.js` 0.2.6 → 0.2.7（新增 `splitAccountText` / `batchListOf`、`state.uploadBatch` 计数、粘贴框 placeholder 加「多个账号：一份一段、空行隔开」）。server.js / admin.html 未动（deploy.sh 的哈希比对着实了这一点）。
- 镜像 `pg-relay:deploy-20261204-125503` = latest；回滚 `sha256:9725c9170b76bfae62d3655bb8bd7e05e4b7efc9db85646e41104c7eff375f40`。
- 自检：healthz 200（`accounts:2`）、admin 200 63,438B、panel 200 25,476B、userscript 200 0.2.7、me(no key) 401、容器 healthy；容器内 /app/panel.html 27,458 字节、/app/playground-executor.user.js 228,816 字节。
- 公网核对：`/pg/panel` 200 且含「空行」提示与 `accountChunks`；`/pg/userscripts/playground-executor.meta.js` = 0.2.7；`.user.js` 里有 `splitAccountText` 与新的 placeholder 文案。
- 本地验过的路径：面板里贴「两份 Cookie 头 + 空行」→ 「2 个账号已加进你的池」、表格两行（标签「批量 1 / 批量 2」）；贴「数组的数组」同样两行；把线上旧 panel.html 在 8799 起对照，同样的粘贴只落 1 个号（「已添加」），After 是 2 个，两张截图同 1424×805、同主题。拆批函数另外用真码提取跑了 7 个用例（单条头、单份 JSON、空行两段、数组的数组、`{accounts:[…]}` 带标签、每行一条 JSON、单元素数组的数组）。WS 侧用 Node 内置 `WebSocket` 连本地 8787 发两条 `account-upload`（`id` 形如 `t-0`、`t-1`，一份字符串一份数组）→ 两条 `account-upload-result` 都 ok，`/me/api/accounts` 里两个号都在。
- 生效前提：脚本更新后 AI Studio 页面要刷新一次，否则跑的还是旧副本。

## 上线（2026-12-04 13:10，每份自带名字）

- 只改前端与脚本：panel.html（27,458 → 29,089 字节，新增 `splitNameLine`、`accountChunks` 改走它、placeholder 写清「每段第一行写名字」、加号行的长提示挪到自己一行并给按钮 `flex:0 0 auto` 免得被挤换行）与 `playground-executor.user.js` 0.2.7 → 0.2.8（新增 `splitNameLine`、`splitAccountText` 三处 `out.push` 全走它、粘贴框 placeholder 同步）。server.js / admin.html 未动。
- 镜像 `pg-relay:deploy-20261204-131042` = latest；回滚 `sha256:19ea21b003fcc5b2eb87a99bb83a8b69de3786b51a9f6ffc3b81830bb82e5e8d`。
- 自检：healthz 200（`accounts:2`）、admin 200 63,438B、accounts(no auth) 401、panel 200、me(no key) 401、userscript 200 0.2.8、容器 healthy；容器内 /app/panel.html 29,089 字节、/app/playground-executor.user.js 230,493 字节（与本地逐字节一致）。
- 公网核对：`/pg/panel` 200 且含 `splitNameLine`（2 处）与「每段第一行写名字」；`/pg/userscripts/playground-executor.meta.js` = 0.2.8。
- 本地验过的路径：同一段「主号 / 空行 / 小号B + 各自 Cookie」贴进面板，线上旧版落成「账号 1 / 账号 2」，新版落成「主号 / 小号B」，两张截图同 1424×805、同主题。拆词函数用真码提取在 node 里跑了 8 个用例（单条头、名字+换行、名字 | Cookie、名字<TAB>Cookie、空行两段、`{accounts:[…]}` 带标签、数组的数组、每行一条 JSON），脚本与面板两套实现结果一致。
- 生效前提：脚本更新后 AI Studio 页面要刷新一次。

## 上线（2026-12-04 13:23，添加凭据改多行）

- 只改 panel.html（29,089 → 31,294 字节）：添加凭据从「一个标签框 + 一个大粘贴框」改成可增删的行列表（每行 名字 + 邮箱 + Cookie，行内「删除这条」，底部「再加一条 / 提交这一批 / 选择文件…」），提交按行逐条 POST /me/api/accounts/add，标签取该行的名字；空行跳过，一行里塞多份仍按 `accountChunks` 拆开编号。
- 表单状态从 DOM 挪进 `state.form.rows`（`formRows()` / `formSync()` / `formReset()`），5 秒轮询重画前先 `formSync` 收回，重画后照旧填回；删行、加行都先 sync 再改数组。
- 镜像 `pg-relay:deploy-20261204-132356` = latest；回滚 `sha256:baa185effafd808fa3b94c4cb24a6e639b050f93a9085ee3e838970de24939f4`。server.js / admin.html / 用户脚本三件哈希未变（deploy.sh 的比对着实了这一点）。
- 自检：healthz 200（`accounts:2`）、admin 200 63,438B、accounts(no auth) 401、panel 200、me(no key) 401、userscript 0.2.8、容器 healthy；容器内 /app/panel.html 31,294 字节。
- 公网核对：`/pg/panel` 200 且含「提交这一批」「再加一条」与 `formrows`（3 处）。
- 本地验过的路径：两行各写名字（主号 / 小号B）+ 各自 Cookie → 提交后表格两行、摘要「当前 主号」、提示「2 个账号已加进你的池」、表单回到一行；填好后等 6.5 秒跨过一轮轮询，两个名字和 Cookie 都还在。Before（线上旧 panel.html，单表单）与 After 同 1424×900、同主题截图对比。

## 上线（2026-12-04 13:42，添加凭据去重）

- 只改 panel.html（31,294 → 33,125 字节）：提交前先用 `sessionOf()` 取每行的登录态指纹（`__Secure-1PSID` → `__Secure-3PSID` → `SID`，数组与整条 Cookie 头两种形态都能取），重复的行在本地就挑出来，只提交不重复的那些。
- 报数改成分开算：`新增 N 个` / `其中 M 份池里已有，就地更新，没有多出一行` / `跳过 X 行 —— 第 N 行和第 M 行是同一个 Google 账号` / `失败 K 条 —— …`。旧文案一律写「N 个账号已加进你的池」，服务端合并时看着像没加上。
- 服务端的合并条件没动（server.js `waaAddAccount`：同一 `waaSessionValue` 就地更新），面板只是提前把这件事说清楚。
- 镜像 `pg-relay:deploy-20261204-134236` = latest；回滚 `sha256:bfa4a4a4525ef951e5390c884d2009ca7f72bea1b94d889183bed6ba1a74e8d8`。server.js / admin.html / 用户脚本三件哈希未变，只有 panel.html 变了（`aae3b241…` → `b9b9fc6c…`）。
- 自检：healthz 200（`accounts:2`）、admin 200 63,438B、accounts(no auth) 401、panel 200、me(no key) 401、userscript 0.2.8、容器 healthy；容器内 /app/panel.html 33,125 字节、md5 `b9b9fc6c363bd5ee50d866c25f058907` 与本地一致。
- 公网核对：`/pg/panel` 200 且含 `sessionOf`（2 处）与「跳过」「同一个 Google 账号」。
- 本地验过的路径（8805 + Chrome CDP，1440×900）：第一行「主号」+ Cookie A、第二行「小号B」+ 同一份 Cookie A → 提示「新增 1 个；跳过 1 行 —— 第 2 行和第 1 行是同一个 Google 账号」，表格只有一行；再把 Cookie B 提交 → 「新增 1 个」，表格两行。Before 就是用户那张旧提示「2 个账号已加进你的池」而表格只一行的截图。

## 上线（2026-12-04 14:06，口令明文镜像）

- server.js：新增 `adminPasswordPath`（与 `admin-auth.json` 同目录的 `admin-password.txt`）；`writeAdminAuth()` 写完摘要后同步覆盖这份 0600 明文，所以**生成口令与面板改口令都会留下可读副本**，镜像写失败只打日志、不影响登录；`ensureAdminAuth()` 的日志加「明文=…」，摘要文件在而镜像缺失时另打一行提示；`/admin/api/config` 的 paths 增加 `adminPassword`。
- deploy.sh：`--reset-password` 末尾提示改成两条取法（`ssh <host> cat <RELAY_DIR>/data/admin-password.txt` 与 `docker logs … | grep 初始口令`）。
- 镜像 `pg-relay:deploy-20261204-140615` = latest；回滚 `sha256:5801d644a6e8aab6fd13746457006261b31df9cafe66a0174ab847589c987057`（`deploy-20261204-140550`）。
- 自检：healthz 200（`accounts:3`）、admin 200 63,438B、accounts(no auth) 401、panel 200、me(no key) 401、userscript 0.2.8、容器 healthy。
- 线上核对：`/data/admin-password.txt` 0600 pguser:pguser 13 字节（12 位口令 + 换行），内容与当前容器日志里那条 `初始口令=` 一致（只在服务器上比对，没打印进对话）。
- 本地验过的路径（8806）：空数据目录启动 → `admin-password.txt` 生成且与日志口令一致；`POST /admin/api/password` 之后镜像同步成新口令、新口令能登录；删掉镜像重启 → 日志出现「明文镜像缺失…忘了就跑 deploy.sh --reset-password」。

## 上线（2026-12-04 14:40，代理隧道看门狗）

- 症状：`gemini-4-argon` 上带 thinking + 工具的请求（8 条消息、6584 字符、stream）稳定 30 秒后 502。日志 `WAA mint … elapsed_ms=7`（06:32:32.398）到 `WAA 直连失败 model=gemini-4-argon 502 proxy_timeout`（06:33:03）正好 30.6 秒。
- 根因：`waaPost()` 走代理时给底层 `net.connect` 挂了 `socket.setTimeout(timeoutMs > 0 ? timeoutMs : 30000, () => fail(new Error("proxy_timeout")))` 当建连看门狗；CONNECT 成功后 `onConnected()` 把 `socket` 换成 `tlsSocket` 再 `setTimeout(0)`，**原始 net.Socket 上的定时器没被清掉**，于是上游 30 秒不吐字节就被掐断。
- 修法：`onConnected()` 里先 `if (socket !== tlsSocket) socket.setTimeout(0)` 再接管（裸连路径不变）。外部兜底仍然是 `PendingRequest` 的定时器：`timeoutMs`，否则 `REQUEST_TIMEOUT_MS`（默认 300000）。
- 本地复现：本地 CONNECT 代理 + 本地 TLS 服务（收到请求拖 3 秒再回），看门狗设 1.5 秒 —— 旧写法 1515ms 就 `proxy_timeout`，新写法 3012ms 拿到响应。
- 镜像 `pg-relay:deploy-20261204-144039` = latest；回滚 `sha256:77a031126d85587d846f728c987c1629db3f29a69fd38cbd344c07eb5dab6a6e`。
- 线上验证（容器内 node 打 127.0.0.1:8787，`gemini-4-argon`）：非流式重请求 61,760ms / 8472 字符 / 200，日志 `WAA 直连完成 model=gemini-4-argon 账号=join 池=私有 分片=161 用时=61752ms`；流式重请求 38.8 秒也 200。这两条在旧代码里 30 秒就被掐成 502。

## 上线（2026-12-04 21:56，长回复不再被总时长掐断）

- 症状：公共池 + 酒馆的长回复，客户端报超时，后台日志却是 `WAA 直连完成 … 用时=300444ms`。request 环形里那两条是 13:38:48（流式，721 分片、154KB）与 13:46:06（非流式，612 分片、131KB），都在第 300.0 秒被判 `504 executor_timeout`——上游 0.4 秒后就出完了，客户端只看到断流。
- 根因：`PendingRequest` 的超时定时器按「整个请求总时长」计时（`timeoutMs`，否则 `REQUEST_TIMEOUT_MS`），所以一直在出字的长流式回复也会被算时。
- 修法：定时器改成「多久没动静」——新增 `this.armTimer()`（清旧定时器再挂新的），`addChunk()` 每来一块就重挂一次；`REQUEST_TIMEOUT_MS` 默认从 300000 提到 600000。语义变成「空闲上限」，出字期间不计时。
- 本地单测（把 `PendingRequest` 类原文抽出来，用桩替换 config/pendingRequests/recordRequest 等）：上限 300ms 时，无动静 303ms 判 504；连续出字 900ms 不超时；停住后从最后一块起算 300ms（总耗时 1102ms）才判 504。
- 镜像 `pg-relay:deploy-20261204-215612` = latest；回滚 `sha256:3541e680329ccd9de0129ed80b7e449f0d18e6bfb1996371c4fb94173a90ffce`。
- 线上核对：容器 `/app/server.js` 里 `armTimer` 3 处、`REQUEST_TIMEOUT_MS, 600000`；普通流式请求 200（4.9 秒、3 帧）。
- 顺带发现（未改）：流式分支在 `handleChatCompletions` 里先 `sseStart(res)` 再等上游，所以上游失败时客户端看到的是 200 + 错误帧（`finish_reason:"error"`），不是 HTTP 错误码；这是为了穿透 Cloudflare 的 120 秒空流判读而做的取舍。

## 上线（2026-12-04 22:41，自动续期 + 登录态探针）

- 镜像 `pg-relay:deploy-20261204-224128` = latest；回滚 `sha256:b010dbd657354ebe91f7db0f758c1e8019408536f8c906249f10a56817862f6f`。改动三件：server.js、admin.html、panel.html（用户脚本 0.2.8 未动）。
- 先查证的两件事：出口没漂（mihomo 控制器 127.0.0.1:9090 里「🔍 Google」组固定 AWS-Ohio，近 12 小时 1170 条 google 连接全是它）；续期对死号**照样成功**（14:26 那条「续期 更新=9 条 账号=3 个」时 join/jr 早已失效）。所以「续期成功」不能当存活判据，必须另有探针。
- 探针阈值是先实测再定的：在服务器上用同一套 CONNECT 逻辑打 `https://aistudio.google.com/`，活号 `1` 返回 **200**，三个死号（账号 1 / join / jr）一律 **302 到 aistudio.google.com/welcome**。所以 2xx 判活、3xx 判死、其它 unknown。
- 本地验证：临时目录起服务 + 假账号文件，25 秒启动探针真的跑了并写出日志（`WAA 账号探针判定掉登录 账号=主号 … 连续=1`、`WAA 账号登录态失效（探针）账号=备用号 … 已自动停用`）；后台「上游账号」与用户面板的 Before/After 同视口（1424×805、同一份假数据）截图核对：新增红块「登录态失效 N 分钟前」、摘要行「登录态失效 N 个」、「续期 X 分钟 · 探针 Y 分钟」、探针网络失败时最后错误列写「探针：probe_timeout」。
- 线上实测（部署后 45 秒）：`WAA Cookie 续期已排程 间隔=10 分钟`、`WAA 登录态探针已排程 间隔=10 分钟`、14:41:53 `WAA Cookie 已续期 更新=9 条 账号=3 个（启动）`、14:42:00 `WAA 账号探针判定掉登录 账号=join 池=私有 status=302 连续=1`、14:42:02 同样一条给 jr、`WAA 登录态探针（启动）检查=3 掉登录=2`。`/admin/api/accounts` 里 join/jr 已是 `probeStatus=dead probeCode=302 sessionInvalidAt>0`，账号 `1` 是 `alive/200`。
- 真请求仍 200：公共池 Key 打 `gemini-4-argon`，21.5 秒（签名器冷启动 12.6 秒），日志 `WAA 直连完成 … 账号=1 池=公共 分片=3`。
- 部署会让后台会话失效（口令文件不动）；公网 `/pg/admin` 200（69,055B）、`/pg/panel` 200（33,901B）。

## 上线（2026-12-04 23:09，保活三件事：UA 一致、自适应续期、掉号告警）

- 镜像 `pg-relay:deploy-20261204-230941` = latest；回滚 `sha256:69652d9ed445592f1a0edda5f8ba62b81df97b5b35a4d31ac8866dcbdc895fd9`。只动 server.js（366,619 字节）与 admin.html（73,715 字节），panel.html 与用户脚本 0.2.8 哈希不变。
- 三件事各自要解决的问题：续期 UA 原来写死 Firefox，配 Chrome 的 Cookie 本身就是「会话异常」信号，改成 `WAA_USER_AGENT`（默认 Chrome 140 / Windows）；续期改成自适应（排程 10 分钟看一次，同一个号距上次写入不到 `WAA_ROTATE_MIN_AGE_MS`（默认 30 分钟）就跳过，避免签名器上下文与 relay 轮换互相覆盖 PSIDTS）；某个池一个可用号都不剩时推 Webhook，没恢复每 `WAA_ALERT_REPEAT_MS`（默认 30 分钟）再提醒一次，恢复时补一条恢复消息。
- 启动日志（15:09:46）：`WAA Cookie 续期已排程 检查间隔=10 分钟 最少间隔=30 分钟`、`WAA 登录态探针已排程 间隔=10 分钟`；15:10:09 `WAA Cookie 已续期 更新=9 条 账号=3 个（启动）`。这一次没有「跳过」计数是预期的：老账号文件里没有 `cookieRotatedAt` 字段，第一轮全部按需续期，30 分钟内的下一次检查才会开始跳过。
- 启动探针（15:10:17 前后）把三个启用号全判成 `alive/200`，包括上一版还是 `dead/302` 的 join 与 jrm —— 这一轮续期之后它们的会话又能用了。所以「探针判死」是当时的判定，不是终局：号一旦回到 200，`sessionInvalidAt` 清零并写日志 `WAA 账号登录态恢复`。
- `/admin/api/alerts` 线上核对：无 Cookie 401；webhook 传 `ftp://x` → 400 `webhook_invalid`；没配 Webhook 点「发测试」→ 400 `webhook_missing`；`PUT` → 405 请使用 GET。`/admin/api/config` 的 `limits` 是 `waaRotateMinAgeMs=1800000`、`waaProbeMs=600000`、`alertRepeatMs=1800000`、`alertWebhook=false`、`alertSource=""`。
- 池状态：公共池 1/2（账号 `1` 当前、`账号 1` 已停用）、`pg_q…Cw0I` 私有池 2/2，另两个 Key 的池是 0/0。空池（count=0）不告警，只有「有号但一个都不可用」才推。
- 页面核对：`/admin` 68,978 字符（文件 73,715 字节）含「掉号告警」4 处、`alert-url` 3 处、「WAA 续期最少间隔」1 处；`/panel` 30,950 字符未变（本次没动用户面板）。
- **上线后要靠用户做的一步**：后台「配置 → 掉号告警」里粘 Webhook 再点「发测试」。没配之前告警只写日志（`WAA 掉号告警 … 没有配 Webhook，只写日志`），不会推任何消息。
- 部署重建容器 ⇒ 后台会话失效（口令文件不动）。

## 上线（2026-12-04 23:14，Webhook 支持 http，直连也能走 https）

- 镜像 `pg-relay:deploy-20261204-231412` = latest（只改了 server.js）；回滚到上一版：`docker tag sha256:69391d9218ff2f72596b22ff8efc02a37d547b2cd15544e9e160c3af97b667f5 pg-relay:latest`。
- 部署后验证踩出来的问题：上一版里 `waaPost` 无论目标是什么协议都当 TLS 处理，所以面板填 `http://…` 的 Webhook 一律失败 —— 线上日志是 `WAA 告警推送失败 tls_error:ECONNRESET`（对着纯 HTTP 服务做 TLS 握手）。同一个原因让「没有配 WAA_PROXY 时的 https Webhook」也走不通（直连分支是把明文 socket 直接当 HTTPS 用）。
- 修法：`waaPost` 先看 `new URL(url).protocol`，`secure = protocol !== "http:"`，端口按协议取 443/80；直连分支在 `secure` 时套 `tls.connect({ socket, servername })`，否则明文；CONNECT 隧道拿到 200 之后同样只在 `secure` 时套 TLS。顺手把直连分支补上建连看门狗（`connect_timeout`）和 `Host:` 带端口。
- 本地四组合矩阵（自签证书 + 本地 CONNECT 代理 + 明文/HTTPS 两个接收端，把 `waaChunkDecoder`…`waaPost` 原样抽出单独跑）：`http` 直连 200、`https` 直连 200、`http` 走隧道 200、`https` 走隧道 200，接收端收到 4 次 `/hook` 与 `{"content":"t"}` 正文。改之前后三种都是失败的。
- 线上核对（容器内打 127.0.0.1:8787）：`http://httpbin.org/post` 与 `https://httpbin.org/post` 各设一次 Webhook 再点测试，两次都 `{ok:true}`，日志 `掉号告警测试推送 成功 …`；随后清除，`/admin/api/alerts` 回到 `has:false`。
- 上游没被这次改动碰坏：公共池 Key 打 `gemini-4-argon` 非流式 200、19.5 秒（含签名器冷启动），日志 `WAA 直连完成 … 账号=1 池=公共 分片=3`。

## 上线（2026-12-05 01:21，抄 aistudio-api 的四项：代际防覆盖、Firefox UA、429 退避、订阅等级）

对照 https://github.com/DeconstructedCube/aistudio-api（无 LICENSE，只借思路）后落的四项改动。

- 代际：账号多一个 `cookieGen`，重传/导入同 PSID 的号时 +1；续期请求在飞时若代际变了，回包直接丢弃并打「WAA 续期结果已过期，丢弃」。
- 同源同步：续期成功后把 set-cookie 同步给所有同 `__Secure-1PSID` 的号（日志「WAA 同源账号一起更新 … 兄弟=N 个」）；同一轮里同一个 PSID 只续一次。
- UA：`WAA_ROTATE_UA` 默认改回 `Firefox/152`（与签名器宿主一致），环境变量 `WAA_USER_AGENT` 可覆盖。
- 429：`WAA_ROTATE_BACKOFF_MS`（默认 120000）——被限流的号先歇两分钟，日志「WAA 续期被限流，先停 120 秒」。续期回 401 或 200 但 PSIDTS 没变时顺手探一次站（「WAA 续期结果可疑，已探站」）。
- 订阅等级：`WAA_TIER_MS`（默认 12 小时）查一次 `MakerSuiteService/GetAiStudioBenefitTier`，写 `tier`/`tierCheckedAt`；后台「上游账号」每行显示 Free/Pro/Ultra/Plus，概览与配置页也各有一行。

本地验证：`node --check` + admin.html 内联脚本 `vm.Script`；把 `waaRotateAccountCookies`/`waaRotateCookies`/`parseWaaTier` 原文抽出来用桩跑单测（代际丢弃、同源兄弟更新、429 退避、401 探站、PSIDTS 未变探站、`[,0]` 与 `)]}'` 前缀都能解析）；假账号起本地服务核对 `/admin/api/accounts` 的 `tier`/`cookieGen`/`tierCheckedAt` 与 summary 的 `rotateBackoffMinutes`/`tierHours`、`/admin/api/config.limits.waaTierMs`；Before/After 截图（1424×900、同一份假数据）确认等级徽标与概览文字。

上线：镜像 `pg-relay:deploy-20261205-012106` = latest，回滚 `sha256:65fec0449d73d628f68b7992e9169f03ba512d78d5e32f188be8fd64ea2d0bbe`；只有 server.js（`a66226ade4c5ed0867fbfc45e429d796`）与 admin.html（`4639f592d424caee07f810f7045e8334`）变，panel.html 与用户脚本 0.2.8 哈希未变。线上日志 17:21:14 三条排程（续期 10 分钟 / 最少 30 分钟、探针 10 分钟、等级 12 小时）、17:21:29「WAA 续期跳过=3 个（Cookie 写入不到 30 分钟）」、17:22:23~17:22:39 三个号全部查到 `tier=Pro`（「未知 → Pro」）并落盘；容器内 `/data/waa-accounts.json` 三行都带 `tier`/`tierCheckedAt`；真请求 200 / 4982ms。

## 上线（2026-12-05 02:00，请求页出首字 / 生成 / TPS）

后台「请求」页原来只有耗时、体积、分片，看不出快在哪慢在哪。这次补三个计时点和每模型平均：

- 落账多记两个时刻：`waitMs`（第一块数据到达 − 请求建立）、`firstTextAt`（第一段可见正文；假流式用切片开始时刻）。`annotateRequest()` 折成 `ttftMs`（首字）、`genMs`（生成 = 总耗时 − 首字）、`tps`（tokens ÷ 生成耗时；生成耗时 <200ms 时退回 tokens ÷ 总耗时）。
- `/admin/api/requests` 的响应多一个 `stats`：`{ window, overall, byModel }`，按当前窗口现算（只统计成功行；TPS 再跳过算不出来的行）。
- 页面：逐条表加首字 / 生成 / tokens / TPS 四列，上面一条汇总（近 N 条 · 成功 · 失败 · 平均首字 · 平均生成 · 平均耗时 · 平均 TPS · tokens），同一窗口有多个模型时再插一张「按模型平均」。

镜像 `pg-relay:deploy-20261205-020005` = latest，回滚 `sha256:7dfcabea2b6e5c53d7b1998336c809c2e99ea5202700ce2b3f5a01e35d27f7bb`。只动 `server.js`（381,473 字节，md5 `c2930e1cb2c4c22255eef180975fbba9`）与 `admin.html`（md5 `80b9dff743cfcb87769ba55ce416923c`）；panel.html 与用户脚本 0.2.8 未动。

线上实测（容器内打 127.0.0.1:8787）：非流式 gemini-4-argon 12,804ms → `ttftMs=12804 genMs=0 tps=1.3 tokens=17`；流式同模型 11,798ms、4 个分片 → `stream=true chunks=4 ttftMs=11798 genMs=0 tps=0.8`；`stats.overall` 与 `byModel` 同步累加。生成耗时是 0 属正常现象：WAA 把正文攒到最后一次性给（见「已知边界」）。
## 上线（2026-12-05 07:40，续期节奏面板化 + 续期记账）

用户看过 2026-12-04 18:00 UTC 那一段日志：三个号在 20 分钟里接连被判 302 掉登录，中间只有 4 次「Cookie 已续期」、6 次「续期结果可疑」。问题是「续得更勤」买不到真正那张会话票（PSIDTS 常常 200 但一点没变，只换了 SIDCC 类），于是把节奏交给面板、把结果变成数字：

- 新增「配置 → 续期」面板：检查间隔 1–1440 分钟、同一个号最少间隔 0–1440 分钟（0 = 每次检查都续），存 `keepalive.json`（0600），保存即换挡；环境变量仍是兜底，面板值在上。
- 新增记账：每行显示「续期 N · 改 M 条 · PSIDTS K」，每轮落盘，重启不丢。PSIDTS 命中数长期为 0 就是「续期续不到会话票」的证据。
- 门限改成按「上一次真正碰过 Google 的时间」，不再只看「上一次写成功」——否则 200 但没换到东西的号会每轮都被碰。

本地验证（临时目录起服务 + 两个假号，`WAA_ACCOUNTS_PATH` 指向 fixture）：`GET /admin/api/keepalive` 首发 env 默认 10 / 30；`POST` rotate=0 → 400 `rotate_invalid`、minAge=-3 → 400 `minage_invalid`；`{1,0}` → 200 且日志「WAA 续期节奏已更新 检查间隔=1 分钟 最少间隔=0 分钟（面板）」；无 Cookie 401；重启后日志「WAA 续期节奏已加载 检查间隔=1 分钟 最少间隔=0 分钟 来源=panel」。节奏 1 分钟 + minAge=0 时每个号每轮都发 RotateCookies（假 Cookie 回 401，日志「WAA 续期结果可疑，已探站」，计数 attempts 1 → 2 → 3 并写进账号文件）；把 minAge 调回 30 后两轮都没再发（attempts 停在 2 不动）。

界面 Before/After（同一实例、同一份假数据、1424×900）：After 配置页多「续期」面板（生效节奏 / 来源 / 限流退避 / 最近更新 + 两个输入框），上游账号每行多「续期 12 · 改 30 条 · PSIDTS 0」；Before 直接是「超时」面板、行上只有等级。
上线：镜像 `pg-relay:deploy-20261205-152448` = latest，回滚 `sha256:05e532628acfa2ea2c8c642562afd62ca79cd513400736f39444e3044bc0df39`。只动 `server.js`（388,895 字节，`470dd84900d5aac2dbdbb84fe74f7698`）与 `admin.html`（79,349 字节，`559f8e6e3db5cba4616dff04b66625ee`）；panel.html 与用户脚本 0.2.8 未动。

线上核对（容器内打 127.0.0.1:8787）：`GET /admin/api/keepalive` → `{rotateMinutes:10,minAgeMinutes:30,adaptive:true,source:env}`，rotate=0 → 400 `rotate_invalid`，minAge=-2 → 400 `minage_invalid`，无 Cookie 401；`/admin/api/config.limits` 的 `waaCookieRotateMs=600000`、`waaRotateMinAgeMs=1800000`、来源 env。启动 17 秒后第一轮续期：`WAA Cookie 已续期 更新=3 条 账号=1 个 跳过=2 个（不到 30 分钟）（启动）` + `续期结果可疑，已探站 账号=jr status=200 判定=alive`；账号文件里 jr 记成 `attempts=1 changed=3 psidts=0` —— 3 条 SIDCC 换了、会话票没换，正是这次要显形的那种情况。真请求 gemini-4-argon 200、15,446ms、正文 15 字。后台页 79,349 字节含 `keepalive` 9 处，用户面板 33,259 字节未变。
## 上线（2026-12-05 17:38，续期先查 seed：缺 LSID 就不打 Google）

查证（只比 Cookie 名字与 PSIDTS 的 sha256 前十位，不打印值）：拿一份带 `LSID` / `__Host-1PLSID` / `__Host-3PLSID` 的登录态打 `RotateCookies`，回包里 `__Secure-1PSIDTS` 真的换了（`c66be1ad8f` → `3ebe6317b9`）；同一时刻用只从 aistudio 导出的那份（24 条、只有 `__Secure-1PSIDTS`）试了五种写法（参考实现的 Referer/白名单，我们的全量+x-same-domain，换 UA，加 sec-fetch-* 头），一律 200 但只回 `SIDCC` / `__Secure-1PSIDCC` / `__Secure-3PSIDCC`。结论：**能不能续到会话票取决于导出里有没有账号级 Cookie，不取决于请求头怎么写**。

改动（server.js + admin.html + panel.html）：`WAA_ROTATE_SEEDS = [ "LSID", "__Host-1PLSID", "__Host-3PLSID" ]` 与 `waaHasRotateSeed(map)`；`waaRotateAccountCookies` 在 map 建好后先过 seed 门，缺就直接 `return { changed: 0, status: 0, noSeed: true }` 并记 `rotateNoSeedAt`（不记账、不探站、不发请求）；`waaRotateCookies` 统计 `noSeed` 并在这一轮没换到东西时打「WAA 续期未做=N 个（导出里没有 LSID …）」。`waaAccountView` 暴露 `hasRotateSeed` / `rotateNoSeedAt`，`waaAccountsSummary` 加 `noSeed`；后台账号行标「Cookie 不全 缺 LSID，续期换不到会话票」、概览写「Cookie 不全 N 个」、用户面板行上标「Cookie 不全」；两处添加账号的提示改成从 accounts.google.com 导。

本地验证：`node --check` 与两页内联脚本 `vm.Script` 通过；把 `waaRotateAccountCookies` 原文抽出用桩跑——缺 seed 的两份分别返回 `{changed:0,status:0,noSeed:true}`（并写 `rotateNoSeedAt`）与 `{changed:0,status:0}`（空 Cookie），`waaPost` 调用次数 0；带 LSID 的那份照常进入请求分支。

上线：镜像 `pg-relay:deploy-20261205-173853` = latest，回滚 `sha256:28d0d20b2d49142ed4eb710b3688bf47fbe78fc37595dc2e7874fb68dfcd80be`；server.js `7a7907eb1469b5f2edfeff7a6498c223`、admin.html `136ddfdb91e6c60a1c55d9a4cf8aa5d6`、panel.html `20d987609681941f7110aa32bbafddb8`。线上核对：启动保留用户自己在面板里配的节奏（`keepalive.json` 7 分钟 / 最少间隔 0），09:39:12 首轮打「WAA 续期未做=1 个…」；`/admin/api/accounts` summary `noSeed:1`、唯一那个号 `hasRotateSeed:false`、`rotateAttempts` 停在 2、`psidtsHits:0` 未再增长；`/admin` 1 处「缺 LSID」、`/panel` 1 处「Cookie 不全」；真请求 gemini-4-argon 200 / 39,204ms（含签名器冷启动）。

复验（同日 09:55 用户按 `/RotateCookiesPage` 重新导出一份带齐 LSID / `__Host-1PLSID` / `__Host-3PLSID` / `ACCOUNT_CHOOSER` 的登录态，26 条）：

- 刚登录、票还新的号：RotateCookies 200，只回 SIDCC，**PSIDTS 不滚** —— 不是失败，是票还没到期。
- 同机 12-03 那份老号（票放了两天）：**一次就滚**（`24039e4592` → `c9310f8dd4`），紧接着第二次请求就是 **429**，连打 7 次全 429。
- 结论：续期是「票到期才滚 + 滚完立刻限流」，不是「每次都能换到一张新票」。所以「同一个号最少间隔」设成 0 是最差配置——7 分钟检查一次、每次都真打，只会换来 429 和「异常会话」的标签。现场把 `keepalive.json` 改回 10 分钟检查 / 同号最少 60 分钟（面板可改）。
- 用法观测：新号连发 4 条短请求（间隔 20 秒），全部 200（7.0–14.9 秒），每条之后探站都还是 200 —— 在「导出带齐 seed + 不勤打续期」这个组合下，「用几分钟就掉」没有复现。

## 上线（2026-12-05 21:50，两条入口按路径分开，去掉兜底）

起因：用户要「两个模式独立」。上一版把两条腿做成「默认出口 + 单请求覆盖 + 缺号兜底」，能跑但耦合：默认出口决定保活排不排、兜底会把 WAA 的失败悄悄变成执行器请求。这一版按路径硬分。

- 服务端：路由入口把 `/page/v1*`、`/page/v1beta*` 的 `/page` 前缀剥掉并打 `req.pgMode = "executor"`，其余一律 `waa`；新增 `modeFromRequest(req)`；`dispatchRequest()` 默认 `waa`；`handleChatCompletions` 用 `const requestMode = modeFromRequest(req);` 并记日志「请求入口 model=… 出口=…」。
- 删除：`PG_ROUTE_PATH` / `routeSettings` / `routeEnvDefault()` / `routeDefault()` / `routeSource()` / `loadRouteSettings()` / `saveRouteSettings()` / `adminRoutePayload()` / `handleAdminRoute` / `handleAdminRouteSet` / `/admin/api/route` 路由；`x-pg-route` 读取；两处兜底块与 `request.routeNoAccount`；`WAA_MODE` 的六处开关判断（`switchAccountFor`、续期/探针/等级/告警、account-upload 的 `waa_mode_required`、`/me/api/accounts/add` 同款拒绝）。
- 概览 `upstream` 去掉 `defaultRoute` / `routeSource`，改成 `executorsOnline` + `entries: { waa: "/v1", executor: "/page/v1" }`；`handleAdminConfig` 同样带 `entries`。admin.html 删掉 `routePanel`、`state.route`、`loadConfig` 的 `/admin/api/route` 调用，概览「默认出口」行改成「入口」。
- 本地验证（PORT=8851、`UPSTREAM=page` 故意用执行器当环境标签）：`/v1/models` 200、`/page/v1/models` 200、`/page/v1beta/models` 200；`/v1/chat/completions` → 503 `waa_cookies_missing` 且假执行器收到 0 条（证明没有兜底）；`/page/v1/chat/completions` → 200 且执行器收到 1 条；`/admin/api/route` → 404；`/admin` 74,451 字符、含「入口」2 处、`route-mode` 0 处；登录后 `overview.upstream` 回 `entries` 与 `executorsOnline:1`，`config.entries` 同上、`limits` 里没有 `defaultRoute` / `routeFile`。
- Before/After（1424×900、同一实例、同一份假数据、同一主题，Before 用线上旧 `/app/admin.html`，用一个只补 `/admin/api/route` 的本地代理让旧页也能画出来）：Before 概览「默认出口 WAA 直连 · 来源 环境变量 · 在线执行器 0 个 · 单请求可用 x-pg-route 覆盖」+ 配置页「出口」面板；After 概览「入口 WAA 直连 /v1 · 浏览器执行器 /page/v1 · 在线执行器 0 个」+ 配置页没有出口面板（口令下面直接是掉号告警）。
- 文档：本节 + 「## 两条入口」整节 + 已知边界两条；接口表里 `/admin/api/route` 两行已删。
- 上线：`bash out/relay/deploy.sh` → 镜像 `pg-relay:deploy-20261205-215000` = latest，回滚 `sha256:ce6920c885f35c93f4b6b491c91037038f5e39265fe405f1a97457748e21c705`。容器内 `/app/server.js` md5 `aea3cd879a8ee4c578fe6bb1729a1826`、`/app/admin.html` `15a3054ddde233dbd67e42c2a90d13b8` 与本地一致，`/app/panel.html` 未动（`20d987609681941f7110aa32bbafddb8`）。
- 线上核对（容器内打 `127.0.0.1:8787`）：启动日志「入口：WAA 直连 /v1* · 浏览器执行器 /page/v1*」+「WAA Cookie 续期已排程 检查间隔=1440 分钟 最少间隔=60 分钟」「WAA 登录态探针已排程 间隔=10 分钟」「WAA 订阅等级巡检已排程 间隔=12 小时」+「上游模式：WAA 直连（签名器 /app/waa-signer，账号 /data/waa-accounts.json，代理 …）」+「执行器接入端点 ws://0.0.0.0:8787/api/playground/ws」；`/admin/api/route` → 404；`/admin` 74,451 字符、「入口」2 处、`route-mode` 与 `routePanel` 各 0 处；`overview.upstream` 有 `entries`（waa → `/v1`、executor → `/page/v1`）与 `executorsOnline: 0`，没有 `defaultRoute` / `routeSource`；`/v1/models`、`/page/v1/models`、`/page/v1beta/models` 都 200（174 个模型）；`/v1/chat/completions` 真请求 200（`gemini-4-argon`、WAA 私有池账号 join、15,919ms、分片 3）；`/page/v1/chat/completions` 503 `executor_offline`，日志「请求处理失败： POST /page/v1/chat/completions 没有在线的浏览器执行器」。
- 副作用：这次启动的续期被自适应门挡掉（13:50:19「WAA 续期跳过=3 个（Cookie 写入不到 60 分钟）」），探针 13:50:29 跑完没有掉号行 ⇒ 「续期基本关闭下能活多久」的观察起点不变，仍是 13:22（容器 UTC）。
## 上线（2026-12-06 01:42，浏览器 Cookie 自动同步）

背景：宿主上那台常驻 Chrome（`pg-executor-chrome`，profile 挂 `/home/pguser/.chrome-profile`）登录态一直在，但 relay 只会在人点「导入为账号」时用一次快照，采集器写进 `waa-inbox.json` 的东西于 relay 只是展示。掉登录后没有任何东西去拿浏览器里那份仍然有效的 Cookie。

- 采集器（宿主 `/home/pguser/pg-relay/waa-import-cookies.mjs`，备份 `.bak-inbox-20261206-013643`）重写：`SAME`（14 条会话级，域优先 `.google.com`）+`ACCOUNTS`（`LSID / __Host-1PLSID / __Host-3PLSID / __Host-GAPS / ACCOUNT_CHOOSER / SMSV`，域优先 `accounts.google.com`），过滤已过期 Cookie，日志打 `count=N seeds=3`。旧版只认 14 条会话级名字，把账号级 seed 丢了 —— 那正是「续期永远拿不到会话票」的老病根。
- relay（`server.js`）：新增 `WAA_INBOX_SYNC_MS`（默认 5 分钟）、`WAA_INBOX_MAX_AGE_MS`（默认 30 分钟）、`waaSyncFromInbox(reason)`、`waaStartInboxSync()`（启动 20 秒先跑一次，之后按间隔；`start()` 里排在等级巡检之后）；`waaInboxInfo()` 多回 `hasSeed` / `syncMinutes` / `syncedAt` / `syncError`。同步走 `waaAddAccount`：同一份登录态就地更新（`cookieGen+1`、`cookieRotatedAt=now`、清 `disabled`/`sessionInvalidAt`/`probeDeadStreak`），新登录态追加一条「浏览器同步」进公共池。
- 本地验证（`C:/Users/AS/AppData/Local/Temp/pgsync`，已删）：抽出 `waaSyncFromInbox` 用桩跑七种输入 —— 无文件 / 首次导入 / 同一份再来（跳过）/ 新快照（就地更新）/ 无登录态（`WAA 自动同步失败：这份 Cookie 里没有 __Secure-1PSID / SID`）/ 超龄 40 分钟（`WAA 自动同步跳过：这份快照已经 40 分钟没更新`）/ 坏 JSON；真服务（PORT=8861、空账号表 + 假 inbox）启动 20 秒后打出「WAA 自动同步浏览器 Cookie 新增账号 条数=5（启动）」，`waa-accounts.json` 里 `owner="" cookieGen=1`。
- 部署：镜像 `pg-relay:deploy-20261206-014255` = latest，回滚 `sha256:848a1f05909f64a4c3974d712a99459021267101eec1090a5b208b78faf3e532`。md5：`server.js` `1dc1d5b23e67d6c03928d824589759f5`（394,317 字节）、`admin.html` `15a3054ddde233dbd67e42c2a90d13b8`（未改）、`panel.html` `20d987609681941f7110aa32bbafddb8`、用户脚本 0.2.8。自检：healthz 200（accounts 4）、admin 200、accounts(no auth) 401、panel 200。
- 线上核对：启动日志「WAA 浏览器 Cookie 自动同步已排程 间隔=5 分钟（waa-inbox.json → 公共池）」；20 秒后「WAA 自动同步浏览器 Cookie 就地更新 条数=20（启动）」；`/admin/api/accounts` 的 `inbox` = `{available:true, cookieCount:20, hasLogin:true, hasSeed:true, syncMinutes:5, syncedAt:…, syncError:""}`，账号「浏览器同步」`probeStatus=alive`、`hasRotateSeed=true`、20 条 Cookie、`cookieGen=2`；真实请求 `gemini-4-argon` 200（24.9s，冷启动签名器）。
- 宿主三条 cron 已恢复（2026-12-06 01:39，备份 `/home/pguser/crontab.bak-20261206-013909`）：`pg-executor-guard.sh`（每分钟，保 Chrome/CDP 活着）、`pg-executor-refresh.sh`（每分钟，执行器调度）、`pg-waa-inbox.sh`（每 5 分钟采集）。
- 副作用与注意：探针仍是实验期的 60 分钟（`.env` 的 `WAA_PROBE_MS=3600000`，要回 10 分钟得改 `.env` 再 `docker compose up -d`）；续期仍是 1440/1440（面板 keepalive），浏览器是唯一写者。三个旧号 jk/join/jr 仍是 `disabled`，要清就后台删。

## 多个浏览器 / 多个号（多 profile）

> 一步步的操作教程（含看图窗口、登录、排错表）在 **[add-account-guide.md](add-account-guide.md)**；本节是原理与边界。

- 一个 Chrome profile 只能持有一个 Google 登录态，所以「多号」= 多台 Chrome = 多份 inbox 文件。relay 扫 `WAA_INBOX_PATH` 所在目录里的 `waa-inbox.json`、`waa-inbox-2.json`、`waa-inbox-3.json`…（`^waa-inbox(?:-(\d+))?\.json$`，按数字序），一个文件一个号：`waa-inbox.json` → 账号标签「浏览器同步」，`waa-inbox-2.json` → 「浏览器同步 2」。
- 每份各自记进度（`waaInboxStates`），互不顶掉；`savedAt` 不比上次新就跳过，超过 `WAA_INBOX_MAX_AGE_MS`（默认 30 分钟）记一行「WAA 自动同步跳过：这份快照已经 N 分钟没更新」。
- 宿主侧三份脚本（第 1 台除外，那台还跑执行器）：`/home/pguser/pg-executor/pg-chrome-start.sh <N>`（容器 `pg-executor-chrome-N`、profile `~/.chrome-profile-N`、Xvfb `:99-(N-1)`、CDP `9222+N-1`，容器内启动体统一走 `/home/pguser/pg-executor/chrome-inner.sh`，`DISP`/`CDP`/`PG_BYPASS` 用 `-e` 传，代理白名单读 `proxy-bypass.txt`）；`/home/pguser/bin/pg-waa-inbox.sh` 按 profile 目录扫 1..9 逐台 `grab <CDP> <waa-inbox[-N].json>`；`/home/pguser/bin/pg-executor-guard.sh` 同样扫 1..9，CDP 不活就 `pg-chrome-start.sh N --force`。第 2~9 台的二进制是 **Chrome for Testing**（`/home/pguser/chrome-cft/chrome-linux64`，`pg-chrome-start.sh` 的 `CHROME_DIR` 指这里；第 1 台仍用 `/home/pguser/chrome-stable/opt/google/chrome` + Tampermonkey），因为它们要带 `--load-extension` 挂内置执行器扩展。
- 采集器 `waa-import-cookies.mjs` 的端口由 `CDP_PORT` 决定（默认 9222），输出由 `OUT` 决定。
- **加一台只要一句话**：`bash /home/pguser/pg-executor/pg-chrome-add.sh 3`（判重、起容器、等 CDP 就绪，最后打印看图命令与停用/删除办法）。第 1 台之外不再需要复制脚本、不再需要改 cron 或 guard —— 有 `~/.chrome-profile-N` 目录就算一台。
- 要登录就开看图窗口：仓库里的 `tools/chrome-viewer/`（`ssh -N -L 9224:127.0.0.1:9224 用户@服务器` + `node viewer.cjs 9224 6083`，浏览器开 `http://127.0.0.1:6083/`），用法见该目录 README。2026-12-06 用它对第 2 台实测：`/shot` 回 1279×756 JPEG、`/input` 发一次 Shift 键 `{ok:true}`、`/meta` 视口 1280×900。
- 停用某台：`touch ~/.chrome-profile-N.off`（采集器和 guard 都跳过）；彻底删：`docker rm -f pg-executor-chrome-N && rm -rf ~/.chrome-profile-N{,.off}`。
- 2026-12-06 03:36 起第 2、3 台除了当 Cookie 源，也当**执行器**（内置扩展，不用 Tampermonkey）：`executorsOnline=3`（第 1 台 Tampermonkey + 2、3 台扩展），`/page/v1/chat/completions` 打 `gemini-3.8-flash` 回 200（3.3s）；`/v1` 那条走 WAA 不受影响（同一时间打 `gemini-4-hydrogen` 200、8.2s、账号「浏览器同步」）。扩展的模板、MAIN world 的原因、CfT 换二进制的原因都在 `tools/pg-chrome-ext/README.md`。
- 资源：只到登录页约 296MB，加载 AI Studio 且带扩展约 528MB；headless 实测 246MB，但 UA 带 `HeadlessChrome`，Google 大概率判「不安全浏览器」，所以没采用。7.7G 内存的机器开到 3~4 台没问题。
- 自动同步一律进公共池；要私有就改账号归属（`POST /admin/api/accounts/update` 的 `owner`）。

## 已知边界

- 上游不再有 30 秒空闲上限：慢请求靠 `REQUEST_TIMEOUT_MS`（默认 5 分钟，`PendingRequest` 计时）兜底，要更短就设这个环境变量。
- 公共池 Key 明文只存在 `/data/api-keys.json`（0600，属主 node）；生成时页面回一次，关掉页面找不回来，只能重新生成。
- 环形缓冲不落盘：进程重启后「请求 / 错误 / 日志」从空开始，历史看容器日志。
- 会话在进程内：每次 `docker compose up -d --force-recreate` 都要重新登录，口令本身不受影响。
- `/admin` 页面本身不限流，登录接口按来源 IP 计数。来源取值顺序 `cf-connecting-ip` → `x-real-ip` → `X-Forwarded-For` 第一跳 → socket；只取 XFF 时公网请求会记成 Cloudflare 边缘 IP（104.22.x.x），所有人共用一个锁，所以一定要让边缘头透传。
- 口令摘要不可逆，但 `/data/admin-password.txt` 是当前口令的明文镜像（0600），改口令时同步更新，所以照常能取回来。删了这个镜像又忘了口令，只能删 `/data/admin-auth.json` 再启动（或 `bash out/relay/deploy.sh --reset-password`）重新生成一份。
- 概览里的「最近一分钟」是按 buffered 请求算的，超过 200 条并发时会被环形截断。
- `/data` 下三份文件都放 Cookie 明文或账号摘要：`waa-accounts.json`（0600）、`waa-cookies.json`（老格式，迁移后可留作备份）、`waa-inbox.json`（宿主脚本每 5 分钟覆盖）。它们都在容器卷里，别把这些文件复制出机器。
- 坏号会拖慢一次请求（签名器要先按坏 Cookie 起一次 Worker）：正常 5 秒级，撞上坏号那次 15~20 秒。
- 用户面板的凭据就是那把 API Key：Key 泄露等于那个私有池泄露，公共池不受影响。后台新建的 Key 可以当场停用；环境变量里的只能改 `API_KEYS` 再重启。
- `/data/api-keys.json` 里是明文 Key（0600）：能读这个文件的人等于能用所有后台建出来的 Key，别把它复制出机器。
- panel.html 与 admin.html 都必须进镜像的 /app，deploy.sh 已经一起传；漏了 panel.html 时 /panel 回 503 `panel_page_missing`，后台不受影响。
- 续期记账里的 PSIDTS 命中数长期是 0 不代表代码有问题：RotateCookies 对很多号都只回 SIDCC 类 Cookie，会话票那张不滚动。看到 0 的含义是「这么多次续期都没有换到会话票」，别拿它当「活着的证明」。
- 掉号告警的 Webhook 地址就是一条凭据（Discord 的入站 Webhook 谁拿到谁能发消息）：存在 `/data/alerts.json`（0600，属主 node），页面与接口只回掩码。要撤就面板「清除」，或删这个文件再重启。
- 告警依赖 relay 能连到 Webhook 域名：配了 `WAA_PROXY` 时走隧道，直连模式下打不通就只会在日志里留下「WAA 告警推送失败」。
- 订阅等级要靠签名器先 mint 一次会话头：签名器没起来时只写一行「WAA 订阅等级查询失败（签名）」，不影响出号，也不改已有等级。
- 入口只看路径：`/v1*` 永远走 WAA、`/page/v1*` 永远走执行器，没有默认值也没有兜底。要把执行器的流量切回 WAA，改客户端 baseURL，不是改环境变量。
- 保活三件（续期 / 探针 / 等级）现在无条件排程，只跑执行器时也会打 Google；不想让它们跑就把检查间隔调很大（面板「配置 → 续期」），而不是靠切模式。
- 自动同步只往公共池加号：私有池的号不会被它搬走（`waaAddAccount` 的 `keepOwner`），要换池仍走面板的显式操作。
- 自动同步会把停用的号复活（清 `disabled` / `sessionInvalidAt` / `probeDeadStreak`）—— 这是设计：浏览器那份登录态活着，就该重新出号。想让它别复活就停掉宿主 cron 的采集行。
- 一个 profile 只能挂一个号：在同一个 profile 里切 Google 账号，Cookie 会变成最后那个人的，前一个号立刻变成「Cookie 不全 / 302」。
- 第二台 Chrome 停着时 `waa-inbox-2.json` 会停在旧时间戳，relay 30 分钟后开始报「快照已经 N 分钟没更新」，第一个号不受影响。
- **品牌版 Chrome 158 忽略 `--load-extension`**：同一个最小 MV3 扩展，品牌版 `/json/list` 里看不到它的 service worker、`Preferences` 里也没有这条 path，换成 Chrome for Testing 后立刻出现。所以 2~9 台要挂扩展就必须走 CfT 那个二进制。
- 扩展把用户脚本注入**主世界**（manifest `"world": "MAIN"`）：AI Studio 开了 Trusted Types，隔离世界里造的 `TrustedScript` 过不了页面校验（`Failed to set the 'textContent' property … requires 'TrustedScript' assignment`），页面右下角会显示「执行器启动失败，请刷新页面重试。」、`data-pg-executor-started` 一直为空。
- 执行器能跑哪些模型，取决于那台浏览器里登录的号在 AI Studio 页面里能选到什么：同一台机器上 `gemini-3.8-flash` 200、`gemini-3.5-flash` 403 `The caller does not have permission`、`gemini-4-hydrogen` 504 `resign_no_page_send`（页面没产生发送）。
- 用户脚本升级后要重跑一次 `make.sh` 并重建容器（2~9 台），否则扩展里还是旧脚本；make.sh 生成 `userscript-main.js`（把末尾 `})();` 改成 `})(true);`）而不是直接拷 `userscript.js`。
- 首字 / 生成 / TPS 都是从落账时刻回推出来的，不是上游自报：WAA 这条链路实测把整段正文攒到最后一次性给（同一请求所有内容帧落在同一毫秒），所以流式请求的首字≈总耗时、生成耗时≈0，TPS 此时退回 tokens ÷ 总耗时 —— 这只是口径，不代表上游真的慢在首字。真正逐块吐字的上游才会看到生成窗口。

## 上线（2026-12-05 13:22，WAA 与浏览器脚本共存：手动选路 + 缺号兜底）

> 这一版的「默认出口 + route.json + x-pg-route + 兜底」已被 2026-12-05 21:50 的「两条入口按路径分开」取代（见下一节），留作历史。

起因：以前两条腿是开机时二选一（`WAA_MODE` 一次判定），开了 WAA 浏览器执行器就连不上活。现在改成「默认出口 + 单请求覆盖 + 缺号兜底」。

- 服务端：新增 `routeSettings` / `PG_ROUTE_PATH`（默认与账号文件同目录 `route.json`）与 `routeEnvDefault()`、`normalizeRouteName()`、`routeDefault()`、`routeSource()`、`loadRouteSettings()`、`saveRouteSettings()`、`executorsOnlineCount()`。`dispatchRequest()` 改成每条请求现读默认出口（`options.route` 优先）。
- 覆盖与兜底：`handleChatCompletions` 读请求头 `x-pg-route` 并透传给四条非流式/假流式 dispatch；`runOnWaa` 在「没号可用」的两处打 `request.routeNoAccount = true`，上层据此在默认是 waa、这个 Key 有在线执行器时改走执行器重跑一次（`retries` +1）。
- 启动：账号池 / 告警 / 续期设置 / route / 模型清单无条件加载；续期、探针、等级巡检只在默认出口是 waa 时排程。概览 `upstream` 多 `defaultRoute` / `routeSource` / `executorsOnline`，`limits` 多同名字段与 `routeFile`。
- 页面：配置页「出口」面板（三选一 + 保存 + 请求头提示），概览一行「默认出口 … 在线执行器 N 个」。

本地验证：语法检查 + admin.html 内联脚本 vm.Script；假账号起服务 + Node 22 内置 WebSocket 假装一台执行器（`/api/playground/ws` 发 `register`，clientVersion 0.2.8）：无 Cookie 401；GET 回 env 默认；`route:bogus` → 400 `route_invalid`；POST executor 落盘 0600 并 source=panel；默认 executor 时无头直达执行器；`x-pg-route: waa` 生效且不进执行器（503 `waa_cookies_missing`）；默认 waa + 池空 + 执行器在线 → 200 且日志「出口兜底」；非法头被忽略走默认。Before/After 截图（1424×900、同一实例、同一份假数据，Before 用线上旧 `/app/admin.html`）：After 配置页多「出口」面板、概览多「默认出口」行，Before 都没有。

上线：镜像 `pg-relay:deploy-20261205-212217` = latest，回滚 `sha256:d48d76b2e60f5abd0219e87f67bd842dbadfff0db3bd23c6e7619852b3bf3832`。本地/线上 md5 一致：server.js `2abe606b5fb73b0b8c992c058f03bce2`、admin.html `deb70242e3222141dbf8c2bfe7328a91`；panel.html（`20d987609681941f7110aa32bbafddb8`）与用户脚本 0.2.8 未变。

线上核对：日志「默认出口：WAA 直连（来源 env，环境变量 waa）」+ 续期 1440/60、探针 10 分钟、等级 12 小时三条排程；`GET /admin/api/route` 回 route 空串 / effective waa / source env；route 传 bogus → 400；传 executor → source=panel；清成空串回到 waa/env；`/data/route.json` 是 0600 node:node；`/admin` 含 `route-mode` 4 处；`limits.defaultRoute=waa`、`routeFile=route.json`；真请求 `gemini-4-argon` 200 / 12,651ms。

副作用：部署重启触发了启动那一次续期（3 个号各 3 条 SIDCC 类），之后按 1440 分钟才会再打；观察「续期关闭下能活多久」的起点因此顺延到 13:22（容器 UTC）。
## 上线（2026-12-06 02:13，多 inbox 自动同步：一台 Chrome 一个号）

起因：一个 profile 只能一个号，要加号就得再起一台浏览器；relay 原来只认一份 `waa-inbox.json`。

> 2026-12-06 02:42 起，宿主那套「复制 start-chrome2.sh + 手改 waa-inbox.sh/guard.sh」已经被通用脚本 `pg-chrome-start.sh <N>` / `pg-chrome-add.sh <N>` 取代（见「多个浏览器 / 多个号」一节），加号不再需要改任何 cron 或 guard。

- 服务端：新增 `WAA_INBOX_DIR` + `WAA_INBOX_FILE_RE`，以及 `waaInboxSources()`（列出目录里所有 `waa-inbox*.json`，按数字序，标签「浏览器同步」/「浏览器同步 2」）、`waaInboxFileOf(source)`、`waaInboxRead(source)`（给出 file/name/savedAt/cookieCount/hasLogin/hasSeed/ageSeconds）、`waaInboxStates` Map + `waaInboxStateOf(name)`（每份各自的 syncedSavedAt / syncAt / error）、`waaInboxInfo()`（多出 `sources[]` 与 `count`，顶层字段沿用第一份，admin.html 不用改）、`waaInboxCookies(source)`；`waaSyncFromInbox(reason)` 改成逐份循环，日志带来源文件名与标签；`waaStartInboxSync()` 的排程日志改成打目录；`/admin/api/accounts/import` 可带 `source` 指定文件。
- 本地验证（临时目录里的假账号 + 两份 fixture，`waa-inbox.json`=accA、`waa-inbox-2.json`=accB）：首次启动两条「新增账号 标签=浏览器同步 / 浏览器同步 2 条数=5」，账号页两个都在公共池、`cookieGen=1`、`inbox.count=2`；重启后同 PSID 变成两条「就地更新」、`cookieGen=2`；把 savedAt 推到 40 分钟前再重启，两条都变成「跳过：这份快照已经 40 分钟没更新」。
- 宿主：新增 `/home/pguser/pg-executor/start-chrome2.sh`（容器 `pg-executor-chrome-2` Up、CDP 9223 回 Chrome/158）、`pg-waa-inbox.sh` 改成 `grab` 两次、`guard.sh` 加 chrome2 保活（备份后缀 `.bak-multi-*`）；采集器端口参数化后实测不再只能读 9222。
- 镜像 `pg-relay:deploy-20261206-021340`，回滚 `sha256:b4cf6284d1709a2ff5ba899e3c96bd44063402a9c59dbdf437dcd93ff0e3eae0`；`/app/server.js` md5 `b21654d31ee0b71303f9fd23433f4174` 与本地一致。线上日志：「WAA 浏览器 Cookie 自动同步已排程 间隔=5 分钟（/data，一个 waa-inbox*.json 一个号 → 公共池）」+「WAA 自动同步浏览器 Cookie 就地更新 标签=浏览器同步 条数=20（waa-inbox.json，启动）」。
- 第二个号（join.lpa123）02:25 登录完，02:28 自动同步成「浏览器同步 2」（18 条、3 个 seed）；18:30 UTC 把「浏览器同步」临时停用后真打一条 `gemini-4-hydrogen` 200 / 10.4s，随后恢复启用，两台都 `probe=alive 200`。
- 同一晚顺手做的两件事：后台删掉三个旧号（jk / join / jr，都是 12-05 判死的 302，删后只剩「浏览器同步」「浏览器同步 2」）；探针从实验期的 60 分钟改回 10 分钟（宿主 `.env` 里 `WAA_PROBE_MS=600000`，备份 `.env.bak-probe10-*`，`docker compose up -d --force-recreate relay` 重建后日志「WAA 登录态探针已排程 间隔=10 分钟」）。

## 上线（2026-12-06 03:59，账号行「归属」改成下拉：就地换池）

起因：后台只能在「添加账号」时选归属，行内只有一颗「并入公共池」把私有号交出去 —— 没法反向搬回私有池，也没法把公共号挪进某个 Key 的池。

- 页面：账号表「归属」那一格从纯文本（公共号是灰字「公共」）改成 `<select class="pool" data-pool="<id>">`，选项是「公共账号池」+ 每个 Key 的「<掩码> 的私有池」（复用 `ownerOptions(selected)`，新增 `selected` 入参按 `a.owner` 选中）；`change` 里直接 POST `/admin/api/accounts/update {id, owner}`，成功重拉列表重画，失败把下拉解锁并弹提示。原来的「并入公共池」按钮与 `share` 分支一并删掉（下拉能表达同一件事）。
- 服务端没改：`handleAdminAccountUpdate` 早就支持 `owner`，换池时会顺手收拾两个池的当前号（原池换下一个可用号，目标池没当前号就把它设成当前号）。
- 本地验证：临时目录起 8871（`API_KEYS=testkey-alpha,testkey-beta`），造三个号（两个公共、一个 test…lpha 私有），headless Chrome 1424×900 截 Before（线上旧页 `/app/admin.html`）/ After（新页）同一份数据：After 每行都有下拉、私有行显示「test…lpha 的私有池」；Before 只有文字与「并入公共池」按钮。再用 CDP 实点下拉：「浏览器同步 2」改成 test…beta → 账号列表里变成「私有 test…bet(当前)」；「主号」改回公共 → 变「公共」（当前号仍是「浏览器同步」）。
- 上线：镜像 `pg-relay:deploy-20261206-035902` = latest，回滚 `sha256:4a09c31b784996472514ad7d8385d3f3835b8bf876a6d8de693569268471dbe9`；`/app/admin.html` 80,837 字节 md5 `d0ecee6b970646cbcb17284e54d4224f`、`/app/server.js` 396,741 字节 md5 `b21654d31ee0b71303f9fd23433f4174`（这一版服务端没动）。
- 线上核对：`/admin` 75,369 字符里 `data-pool=`、`select class="pool"` 各 1 处，「并入公共池」0 处；用一个「换池探针」假账号走了一遍 公共 → `pg_7…FY_N` 私有（`active=true`）→ 公共 → 删除，日志「后台修改 WAA 账号 标签=换池探针 停用=false 池=私有 pg_7…FY_N」/「池=公共」，三个真号保持原样；部署重启后 3 个执行器自动重连、模型清单各上报一次。
## 上线（2026-12-06 06:17，失败调用救援做成三档开关）

起因：救援一直无条件开着（reply 类工具调用参数里的正文并进 content、客户端没声明工具时把调用体当正文、`Malformed function call` 字符串里捞正文），偶尔会「多事」却关不掉，也看不见它有没有发生。这一版把它拆成三档开关并留痕。

- 服务端：新增 `PG_FEATURES_PATH`（默认账号文件同目录 `features.json`），三档面板值 `salvageSettings = { reply, notools, malformed }`（`null` = 跟随环境变量），优先级 面板 → `PG_SALVAGE_REPLY` / `_NOTOOLS` / `_MALFORMED`（`on/1/true/yes` 与 `off/0/false/no`）→ 默认全开；`saveSalvageSettings()` 只写面板值（0600，`null` 原样保留，不把 env 的生效值固化进文件）。`replyShape()`（server.js:4966）每个 return 带 `salvageBranch`，关掉哪一档就跳过哪一档的改写：reply 关 → 调用原样回 `tool_calls`；notools 关 → 允许空正文；malformed 关 → 走 `malformedCallShape` 回 `tool_calls`。
- 可见：非流式加响应头 `x-pg-salvaged: <分支>`；流式加 SSE 注释帧 `: x-pg-salvaged <分支>`；日志「失败调用救援 分支=… name=… chars=… model=…」；请求页多一列「救援」（reply / notools / malformed，空为 `-`）与汇总「· 救援 N」，每条请求带 `salvage`、统计桶带 `salvaged`。
- 接口：`GET /admin/api/features`（面板值 / effective / source / file / env），`POST /admin/api/features`（`{ salvage: { reply, notools, malformed } }`，值只能是 true / false / null，其它 400 `features_invalid`，存盘即刻生效）；`config.limits` 加 `salvage` / `salvageSource` / `featuresFile`，`overview.upstream.salvage` 是 `{ effective, source, recent }`。
- 面板：配置页「失败调用救援」三行勾选框 + 生效/来源/文件 + 保存（`#fs-reply` / `#fs-notools` / `#fs-malformed` / `#btn-fs-save`）。
- 顺手修的真 bug：真流式的 `dispatch` 漏了 `route: requestMode`（server.js:8458），`/page/v1` 带 `stream:true` 会被派到 WAA（日志 `WAA 直连失败 … 503 WAA 模式还没有账号`）；已补，`/page/v1` 流式现在走执行器。
- 本地验证（临时 8867 + 假执行器，回包按内部 protobuf-JSON 数组形状造：内容节点 `["parts","model"]`、文本 part `[null,"文本"]`、调用 part `[null,null,null,[name,args,"call_1001"]]`）：plain 200 content「你好呀」无头；reply 200 头 `reply`、content「回复正文」、无 `tool_calls`；混合「开场一句」+ 参数合并；notools 200 头 `notools`、content「天气」；reply 关 + 带 tools → 200 无头、`content:null`、`tool_calls` 回 `soliumbra_reply{…}`；malformed 开 → 头 `malformed`、content「救援正文」，关 → `tool_calls`；`features.json` 落成 `{ "salvage": { "reply": false, "notools": null, "malformed": null } }`；env 兜底单独起 8868（`PG_SALVAGE_REPLY=off` / `NOTOOLS=on` / `MALFORMED=0`，无 features.json）→ `source=env`、effective 关/开/关、文件未被创建；真流式 200、注释帧 `x-pg-salvaged reply` 命中、frames=4；请求页「救援」列与汇总「救援 6」、`stats.salvaged` 一致；非法值 400 `features_invalid`、`PUT` 405。Before/After（同一实例同一份假数据，1424×900）：Before 配置页只有「续期 → 超时」，After 多出「失败调用救援」三行勾选与保存；请求页 After 多出「救援」列。
- 上线：镜像 `pg-relay:deploy-20261206-061719` = latest，回滚 `sha256:ebbf767d4396d5ad864334d9922c0c1a26bf0ea0301944efbdbfb37460798d0e`；`/app/server.js` 404,834 字节 md5 `0a8c2a90e3de9b1c1a2b14c036c3d46d`、`/app/admin.html` 84,147 字节 md5 `334244012e9dba55ec82a7ae60541ae9`（与本地一致）。
- 线上核对：`GET /admin/api/features` → 三档面板值全 `null`、`effective` 全 `true`、`source=default`、`file=features.json`、`env` 全 `null`；`config.limits.salvage` 同上；`overview.upstream.salvage.recent=0`、执行器 3 个在线；`/admin` 78,373 字节含 `fs-reply`；非法值 400 `features_invalid`、`PUT` 405；真打 `/v1/chat/completions` `gemini-4-hydrogen` → 200、content「好」、无 `x-pg-salvaged`（这次没触发救援）；部署后三个执行器重连并各上报模型清单（87 / 86 / 86，merged 87），三条浏览器 Cookie 自动同步照常（`标签=浏览器同步 池=公共`、`浏览器同步 2/3 池=私有（保留原归属）`）。
- 已知边界：`features.json` 不存在时 `loadSalvageSettings()` 静默按默认全开（那行「失败调用救援已加载」只在文件存在时打），要确认生效值看面板「来源」或 `GET /admin/api/features`；notools 关掉后客户端不带工具的请求可能回 200 空正文；reply 关掉后 Discord 侧走 `src/core/chat/reply-tool.ts` 的 `story_reply` 解析那条路。

# 自己加一个 Google 号：从零到能用（图文步骤版）

这份教程只讲一件事：**给上游池子再加一个能出号的 Google 账号，全程不用找别人。**

适用前提：你能 ssh 到那台服务器；你自己的电脑上装了 Node 22 以上（`node -v` 看，没有就装 <https://nodejs.org> 的 LTS）。

---

## 先分清：哪些命令在哪台机器上跑

这是第一次做最容易踩的坑——两边都会用到，但命令不通用。

| 在哪 | 提示符长什么样 | 干什么 |
|---|---|---|
| **服务器**（先 `ssh 用户@服务器` 进去） | `pguser@lpa:~$` | 加浏览器、看 CDP、看日志、跑采集器、删浏览器 |
| **自己的电脑**（Windows 用 PowerShell / 终端） | `PS C:\Users\...>` | 建 ssh 隧道、起看图窗口、用浏览器打开网页 |

判断方法看提示符：出现 `@lpa:~$` 这类就是服务器；出现 `PS C:\` 或 `C:\` 就是你自己电脑。

服务器上没有 `node` 也没有仓库代码，所以 `node viewer.cjs` 一类命令一定是在自己电脑上跑。

不记得服务器地址也没关系：在**已经连上的服务器窗口**里敲 `echo $SSH_CLIENT`，回车后三个值里**第三个**就是这台服务器的 IP。

---
## 0. 先搞懂三个东西

| 名词 | 是什么 | 在哪
|---|---|---|
| profile | 一份独立的 Chrome 用户数据目录，**一个 profile 只能登一个 Google 账号** | 服务器 `~/.chrome-profile-N` |
| inbox | 从某个 profile 里抓出来的 Cookie 快照文件，一个文件对应一个号 | 服务器 `/home/pguser/pg-relay/data/waa-inbox[-N].json` |
| 账号 | relay 池子里的一行，出号时按它选 Key | 后台「上游账号」页 |

流程就是一条线：**开一台浏览器（新 profile）→ 在里面登录 → 宿主定时抓 Cookie → relay 定时同步成账号 → 池子里多一行**。

为什么要浏览器？Google 的登录态 Cookie 会不断轮换，手工复制一份出来过一两个小时就作废。让浏览器一直开着，它自己轮换，我们只读它——这是目前唯一稳定撑过一天的做法。

---

## 1. 看一眼现在有几台

```bash
ssh pguser@<服务器>

# 正在跑的浏览器（第 1 台没有数字后缀）
docker ps --format '{{.Names}}' | grep pg-executor-chrome

# 已经登录过的 profile（有目录 = 一台）
ls -d ~/.chrome-profile*
```

端口表（后面每一步都要用）：

| 编号 | 容器 | profile | 服务器 CDP 端口 | 抓出来的文件 |
|---|---|---|---|---|
| 1 | `pg-executor-chrome` | `~/.chrome-profile` | 9222 | `waa-inbox.json` |
| 2 | `pg-executor-chrome-2` | `~/.chrome-profile-2` | 9223 | `waa-inbox-2.json` |
| N | `pg-executor-chrome-N` | `~/.chrome-profile-N` | 9222 + N - 1 | `waa-inbox-N.json` |

> 第 1 台比较特殊：它还兼职跑「浏览器执行器」（`/page/v1` 那条入口），所以别动它。加号从 2 开始，脚本支持到 9。

---

## 2. 加一台浏览器（一条命令）

> 📍 **在服务器上**（提示符 `pguser@lpa:~$`）

```bash
bash /home/pguser/pg-executor/pg-chrome-add.sh 3
```

把 `3` 换成你要的编号（2、3 已经在跑，从 4 起）。它会做四件事：建 profile 目录 → 起容器 → 等 CDP 就绪 → 打印下一步命令。

正常输出长这样：

```
started pg-executor-chrome-3 cdp=9224 profile=/home/pguser/.chrome-profile-3
第 3 台已就绪：容器 pg-executor-chrome-3 · profile /home/pguser/.chrome-profile-3 · CDP 127.0.0.1:9224
下一步：在自己电脑上开看图窗口登录（命令见 tools/chrome-viewer/README.md）
```

自己确认一下：

```bash
curl -s --max-time 5 http://127.0.0.1:9224/json/version | head -3
```

看到 `"Browser": "Chrome/158..."` 就说明浏览器活着。

第 2~9 台除了当 Cookie 源，登录之后还会自己连上 `/api/playground/ws` 当**执行器**（扩展内置，不用装 Tampermonkey）：
后台概览「在线执行器」会跟着涨，客户端把地址写成 `/page/v1` 就会把请求转发进这些浏览器执行。
原理和排错见 `tools/pg-chrome-ext/README.md`；能跑哪些模型取决于这台浏览器里的号在 AI Studio 里能选到什么。

> 起这台大约 10~20 秒；如果报「容器起来了但 CDP 还没响应」，等一分钟再 `curl`，还不行就看 `docker logs pg-executor-chrome-3`。

---

## 3. 在自己电脑上建隧道

> 📍 **在自己电脑上**（新开一个 PowerShell / 终端窗口）

服务器上的调试端口只监听 127.0.0.1，从外面连不上。用 ssh 把它搬到本机（**以 3 号为例，端口 9224**）：

```bash
ssh -N -L 9224:127.0.0.1:9224 pguser@<服务器>
```

- `-N` 表示只转发不开 shell；这条命令会一直挂着，**别关这个终端**。
- 端口必须和那台浏览器的 CDP 端口一致（3 号就是 9224）。
- 想同时看两台就在同一条命令里加多个 `-L`，例如 `-L 9224:127.0.0.1:9224 -L 9225:127.0.0.1:9225`。

---

## 4. 起看图窗口

> 📍 **在自己电脑上**（再开一个 PowerShell 窗口，和隧道那个窗口分开）

进到仓库里的这个目录再跑（Windows 路径带空格，记得整体加引号）：

```powershell
cd "E:\AI\DSH Work Space\DC AI BOT\tools\chrome-viewer"
node viewer.cjs 9224 6083
```

macOS / Linux 上就是 `cd /你的仓库/tools/chrome-viewer && node viewer.cjs 9224 6083`。

- 第一个参数 `9224` 是 CDP 端口（跟上面隧道一致）
- 第二个参数 `6083` 是**你自己电脑上的网页端口**，随便挑空闲的；同时开两个窗口时不能撞
- 看到 `远程 Chrome 窗口： http://127.0.0.1:6083/` 就成功了

浏览器打开 <http://127.0.0.1:6083/>。第一次会看到 Google 登录页或者 AI Studio 首页，取决于这台 profile 之前有没有登过。

窗口说明：

| 按钮 | 作用 |
|---|---|
| 画面点击 | 等于点远端页面（坐标按缩放换算，缩放后也准） |
| 输入框 + 回车 | 把文字打进远端当前焦点元素（含中文、粘贴） |
| 适应 / − / + | 等比缩放，默认「适应」窗口 |
| 重连画面 | 画面卡住或断线时点一下 |

---

## 5. 登录

在画面里点登录、输账号密码、过二次验证。就跟你用自己电脑一样，只是画面在远端。

几个注意：

1. **一个 profile 只登一个号**。这台已经登过别的号就别复用，删掉重建（见第 9 节），否则前一个号十分钟内就会变「Cookie 不全」。
2. 登录后停在 AI Studio 首页就行，不用做别的（不用新建对话、不用点 Playground）。
3. 登录过程中别关看图窗口，也别关隧道——中途断掉只会让登录白做一遍，不会搞坏什么。
4. 登录完可以关掉看图窗口和隧道了，浏览器在服务器上继续跑、继续自己轮换 Cookie。

---

## 6. 等它自动进池（约 5~10 分钟）

什么都不用做，后台会自己接管：

| 谁 | 多久 | 干什么 |
|---|---|---|
| 宿主 `pg-waa-inbox.sh` | 5 分钟 | 把每台活着的浏览器抓成 `waa-inbox-N.json` |
| relay 自动同步 | 5 分钟 | 发现文件变了就导入成账号（公共池） |
| relay 探针 | 10 分钟 | 探一次登录态，标 alive / dead |

手机看结果也行：后台「上游账号」页应该多出一行 **「浏览器同步 3」**，右边状态是绿的。

想立刻确认而不等，就在服务器上手动跑一次：

```bash
bash /home/pguser/bin/pg-waa-inbox.sh
tail -n 3 /home/pguser/bin/pg-waa-inbox.log
ls -l /home/pguser/pg-relay/data/waa-inbox-3.json
```

正确的一行日志是：

```
saved=/data/waa-inbox-3.json count=20 seeds=3 names=SID,HSID,...,LSID,__Host-1PLSID,...
```

三个数字都要看：

- `count` 一般 18~22，太少说明那个号是新号或者登录没走完
- `seeds=3` 必须大于 0（`LSID` / `__Host-1PLSID` / `__Host-3PLSID` 这三条），**没有 seed 的号续不了期，通常两小时内就死**
- 如果是 `too_few_cookies=0`，说明这台浏览器还没登录，回去做第 5 步

---

## 7. 真打一发确认能出号

后台「API Key」页拿一把公共池 Key，然后在自己电脑上：

```bash
curl -s -H "Authorization: Bearer <你的Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-4-argon","messages":[{"role":"user","content":"收到请回一个字"}],"stream":false}' \
  https://<你的域名>/pg/v1/chat/completions
```

回 `200` 并且有正文就通了。多号时不用指定用哪个号——池子自己挑，后台「日志」里能看到 `账号=浏览器同步 3 池=公共`。

---

## 8. 日常三件事

**暂停一台（断电级别，但登录态留着）**

```bash
touch ~/.chrome-profile-3.off     # 不再采集、不再自动拉起
rm ~/.chrome-profile-3.off        # 恢复
```

**换号 / 重登**（同一个号重新登录，或换成另一个号）

浏览器还活着（`docker ps` 里有它）就直接重做第 3~5 步，登录页在原来的 profile 里；想从干净状态重来就用：

```bash
docker rm -f pg-executor-chrome-3
bash /home/pguser/pg-executor/pg-chrome-start.sh 3 --force
```

（`--force` 只重建容器，profile 目录不动，所以登录态还在；要连登录态一起清就先 `rm -rf ~/.chrome-profile-3`。）

注意：换成**别的号**之后，旧号那一行会慢慢变 dead，去后台把它删掉，别留着占位置。

**彻底删掉一台**

```bash
docker rm -f pg-executor-chrome-3
rm -rf ~/.chrome-profile-3 ~/.chrome-profile-3.off
rm -f /home/pguser/pg-relay/data/waa-inbox-3.json
```

最后去后台「上游账号」把「浏览器同步 3」删掉，否则它会一直显示 dead。

---

## 9. 出问题了怎么查

| 现象 | 最可能的原因 | 怎么办 |
|---|---|---|
| 服务器上报 `node: command not found` / `No such file or directory` | 你在服务器上跑了本机命令 | 看图窗口那三步（3、4）回到**自己电脑**的 PowerShell 里跑，见文首那张对照表 |
| `curl` 服务器 9224 没反应 | 容器没起 / 崩了 | `docker ps \| grep chrome-3`；`docker logs --tail 50 pg-executor-chrome-3`；再跑一次 `pg-chrome-add.sh 3`（带 `--force` 会重建容器，profile 不丢） |
| 本机 `curl 127.0.0.1:9224` 没反应 | 隧道没起 / 端口写错 | 重开第 3 步，确认 `-L` 左边右边都是 9224 |
| 看图页面全黑 | 那台浏览器没有可截的标签页 | 在服务器上 `curl -s http://127.0.0.1:9224/json/list`（找 `"type": "page"`）看有没有 AI Studio 标签；没有就 `docker restart pg-executor-chrome-3` |
| 页面能看，点不动 / 打字没反应 | 焦点不在远端 | 先点一下画面空白处，再在输入框打完按回车；或点「重连画面」 |
| `too_few_cookies=0` | 这台没登录 | 回第 5 步；登完再手动跑一次 `pg-waa-inbox.sh` |
| `seeds=0` | 登录没走完 / 用的不是账号页登录 | 重登一次；还不行就删 profile 重来 |
| 后台一直没多出那一行 | 文件名不对 / relay 没扫到 | `ls /home/pguser/pg-relay/data/waa-inbox*`，必须叫 `waa-inbox-3.json`；再看后台「上游账号」页顶部的「从浏览器导入」面板有没有 `available:true` |
| 号过一两小时就 dead | 正常损耗（IP 声誉 / Google 侧判失效） | 重登同一个号救活；长时间反复掉就说明这个号/这条出口不行，换号或换线路 |
| 后台删不掉 / 池子空 | 所有号都 dead 了 | 至少留一个 alive 的号；池空时真实请求会 503 |

服务器上最直接的现场：

```bash
docker logs --tail 80 pg-relay | grep -E '自动同步|探针|直连'
tail -n 20 /home/pguser/bin/pg-waa-inbox.log
tail -n 20 /home/pguser/pg-executor/guard.log
```

---

## 10. 常见问题

**能加几个？** 脚本到 9 台（端口 9222~9230）。内存每台 400~550MB，7.7G 的机器实际能开 4~5 台还留余量。真正限制不是内存，是每个号能不能长期活着。

**一定要浏览器吗？** 想长期稳定出号，是。临时用的话还有两条不占内存的路：交一份 Cookie 快照（后台「从浏览器导入」粘贴，通常撑几小时）、或者让别人用自己的浏览器连 `/page/v1`（请求走他的浏览器，你这边零维护）。

**登录能自动吗？** 不能。密码和二次验证必须有人在那个窗口里点——这是 Google 的设计，不是我们少做了什么。

**能不能一个 profile 里登两个号？** 不能。Google 的登录态是整份 profile 共享的，登后一个会把前一个顶掉。要两个号就两台浏览器（或者同一台里用两个 Chrome 用户目录 + 两个容器）。

**看图窗口会不会把密码传出去？** 不会。画面和按键走的是 `你的电脑 → ssh 隧道 → 服务器上的浏览器`，中间没有第三方，也不落盘到任何页面里。用完关掉隧道即可。

---

## 11. 让别人用自己的浏览器（装脚本，不交 Cookie）

不是所有人都愿意把 AI Studio 交出来。这条路叫执行器模式：他的浏览器里跑一个用户脚本，relay 把请求转发给他、他把结果带回来。你的服务器上不留他的 Cookie，他关掉浏览器就下线。

他要准备：Chrome 或 Edge、Tampermonkey（或 Violentmonkey）、一把你发的 API Key（后台「API Key」页添加）。

**装脚本**

1. 打开 `https://<你的域名>/pg/userscripts/playground-executor.user.js`，Tampermonkey 会弹安装页，点「安装」。
2. 脚本里已经写好了本服务地址（服务端会把 `https://HOST` 换成实际域名），不用手改。
3. Chrome 138 之后要开开发者模式才能跑用户脚本：`chrome://extensions` 右上角「开发者模式」。

**登录并连接**

打开 `https://aistudio.google.com/prompts/new_chat?temporary=true`（用他自己的号），页面右侧出现「Playground 执行器」：

- 服务器地址：`ws://<你的域名>/pg/api/playground/ws`
- 反代 API Key：你发他的那把
- 点「连接」，状态变「已连接」即可

**他怎么调用**

把地址里的 `/v1` 换成 `/page/v1`，其它完全一样：

```bash
curl https://<你的域名>/pg/page/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"gemini-3.8-flash","messages":[{"role":"user","content":"你好"}]}'
```

没连上会回 503 `executor_offline`（「没有在线的浏览器执行器，请先打开 AI Studio 临时聊天页并点击连接」）。

**他想顺手贡献一个号**

面板上「上传账号」：勾「共享账号」进公共池、不勾进他自己 Key 的私有池。Tampermonkey 读不到 HttpOnly Cookie（要 Beta 版），读不到就改用「粘贴 Cookie」。

**排错**

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 面板一直「未连接」 | 地址写成 `https://` 了 | 必须 `ws://` 开头、结尾 `/pg/api/playground/ws` |
| 面板报 Key 无效 | Key 打错 / 已删 | 后台「API Key」页核对 |
| `/page/v1` 回 503 `executor_offline` | 他没点连接，或页面关了 | 让他打开 AI Studio 页点「连接」 |
| 他那边打不开 AI Studio | 他的网络到不了 Google | 这条路他必须有能访问 Google 的网络 |
| 上传账号报读不到 Cookie | Tampermonkey 稳定版读不到 HttpOnly | 换 Beta 版，或用「粘贴 Cookie」 |

---

## 附：这套东西都在哪

| 文件 / 脚本 | 作用 |
|---|---|
| `/home/pguser/pg-executor/pg-chrome-add.sh <N>` | 一句话加一台（判重、起容器、等就绪） |
| `/home/pguser/pg-executor/pg-chrome-start.sh <N> [--force]` | 只负责起/重建容器（guard 也调它） |
| `/home/pguser/pg-executor/chrome-inner.sh` | 容器里的启动体（Xvfb + Chrome），`DISP`/`CDP`/`PG_BYPASS` 由外层传 |
| `/home/pguser/pg-executor/proxy-bypass.txt` | 代理白名单（一行，分号分隔） |
| `/home/pguser/bin/pg-waa-inbox.sh` | 每 5 分钟抓所有活着的浏览器 |
| `/home/pguser/pg-relay/waa-import-cookies.mjs` | 抓 Cookie 的实现（20 条：14 条会话级 + 6 条账号级 seed） |
| `/home/pguser/bin/pg-executor-guard.sh` | 每分钟确认浏览器活着，死了就拉起 |
| `tools/chrome-viewer/`（仓库） | 本机看图窗口 `viewer.cjs` + `page.html` + README |
| `out/relay/admin-console.md` | 后台所有功能与边界（这份教程的细节都出自它） |

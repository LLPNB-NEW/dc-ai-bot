# pg-chrome-ext：把执行器脚本内置进服务器上的 Chrome

服务器上的浏览器有两个身份，走的是两条不同的路：

| 身份 | 谁在用 | 数据从哪来 |
|---|---|---|
| Cookie 源（WAA 直连） | relay 拿它的 Cookie 出号 | 每 5 分钟的 `pg-waa-inbox.sh` 导出 `waa-inbox*.json` |
| 执行器（`/page/v1`） | 请求转发进浏览器执行 | 这个扩展里的用户脚本连 `/api/playground/ws` |

第 1 台（`pg-executor-chrome`）profile 里本来就装了 Tampermonkey + 用户脚本，已经能当执行器；
2~9 台是干净的 profile，没有 Tampermonkey —— 这个扩展就是补这一块：不用装扩展商店、不用登录
Chrome 账号、profile 重建也不丢。

## 组成

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 扩展，两组 content script：`seed.js` 在隔离世界写 localStorage；`shim.js + userscript-main.js` 在**主世界**跑执行器 |
| `seed.js` | 模板：把「反代 API Key + 记住 Key」写进 localStorage，脚本加载完就自动连（**make.sh 用服务器上的公池 Key 填进占位符**） |
| `shim.js` | 补用户脚本用到的 `GM_info` / `GM_registerMenuCommand` / `GM_cookie`（后者只报错，读 HttpOnly 需要 Tampermonkey Beta） |
| `userscript-main.js` | make.sh 从 `/home/pguser/pg-relay/playground-executor.user.js` 生成：内容不变，只把文件末尾的 `})();` 改成 `})(true);`，告诉脚本「你已经在主世界，跳过 nonce 引导」（不进仓库） |
| `make.sh` | 在服务器上拼装上面这些，输出到 `/home/pguser/pg-executor/pg-chrome-ext`（0700 目录、seed.js 0600） |

仓库里没有 Key：`seed.js` 里只有 `__PG_API_KEY__` 占位符，真值只在服务器上生成。

## 为什么必须注入主世界

用户脚本原本是给 Tampermonkey 的 `@inject-into content` 写的：它在隔离世界里跑，靠「复制页面
`script[nonce]` 的 nonce，再插一段 inline script」把自己搬进页面主世界。

AI Studio 同时开了 CSP 和 Trusted Types。隔离世界里创建出来的 `TrustedScript` 过不了页面的
校验，实测注入直接失败：

```
TypeError: Failed to set the 'textContent' property on 'HTMLScriptElement':
This document requires 'TrustedScript' assignment.
```

页面右下角会出现「执行器启动失败，请刷新页面重试。」，`data-pg-executor-started` 一直是空的。
所以扩展改成用 manifest 的 `"world": "MAIN"` 直接在主世界跑脚本——主世界不受这层限制，
实测面板能起来、能自动连上、`/page/v1` 能出结果。

## 前提：必须用 Chrome for Testing

**品牌版 Chrome 从 158 起完全忽略 `--load-extension`**（同一个最小 MV3 扩展，品牌版
`/json/list` 里看不到它的 service worker，Chrome for Testing 里能看到）。服务器因此换成
CfT：

```bash
# 服务器上已经有：/home/pguser/chrome-cft（158.0.8127.107，解压自 chrome-linux64.zip）
ls /home/pguser/chrome-cft/chrome-linux64/chrome
```

`pg-chrome-start.sh` 的 `CHROME_DIR` 已指向这里（第 1 台仍用 `start-chrome.sh` +
`/home/pguser/chrome-stable/opt/google/chrome`，它靠 Tampermonkey，不需要这个 flag）。
zip 解压后要补执行位：`zipfile.extractall` 不还原权限，直接跑会报
`error while loading shared libraries`（其实是 `Permission denied` 的更早一层误报）。

## 装法（服务器上）

```bash
# 1. 把仓库这份模板放到服务器
scp -r tools/pg-chrome-ext pguser@服务器:/home/pguser/pg-executor/pg-chrome-ext-src
# 2. 拼装（自动从 relay 的公池 Key 填 seed.js）
bash /home/pguser/pg-executor/pg-chrome-ext-src/make.sh
```

输出目录属主是 uid 1000（容器里的 node），所以**不要直接让 pguser 覆盖它**：make.sh 默认写到
`pg-chrome-ext`，如果那目录已经 chown 给 1000 会写不进去。稳妥做法是先写
`pg-chrome-ext.build`，再用 root 容器换名并 chown：

```bash
sh .../make.sh .../pg-chrome-ext-src /home/pguser/pg-executor/pg-chrome-ext.build
docker run --rm -u 0 -v /home/pguser/pg-executor:/w pg-executor-chrome:vnc sh -c \
  'rm -rf /w/pg-chrome-ext && mv /w/pg-chrome-ext.build /w/pg-chrome-ext && \
   chown -R 1000:1000 /w/pg-chrome-ext && chmod 700 /w/pg-chrome-ext && chmod 600 /w/pg-chrome-ext/seed.js'
```

`pg-chrome-start.sh` 会把这个目录挂进容器（`-v ...:/ext/pg-exec:ro`）并传
`PG_EXT=/ext/pg-exec`，`chrome-inner.sh` 加上 `--load-extension=$PG_EXT`。之后重建容器生效：

```bash
bash /home/pguser/pg-executor/pg-chrome-start.sh 3 --force
```

验证：

```bash
docker logs pg-relay | grep 执行器上线          # 多一条同版本 0.2.8 的连接
docker exec pg-relay node -e '.../admin/api/overview'  # upstream.executorsOnline 变大
```

2026-12-06 实测：第 2、3 台都起来后 `executorsOnline=3`（第 1 台 Tampermonkey + 2、3 台内置扩展），
`/page/v1/chat/completions` 用 `gemini-3.8-flash` 回 200（3.3 s）。

## 边界

- **只能连一个 Key**：seed.js 填的是公池 Key，所以这些浏览器只服务用公池 Key 发的 `/page/v1` 请求。
- **和 Cookie 源共用同一个登录态**：请求转发进浏览器时用的是页面自己的号；同一台机器两种身份同时用，
  等于自己和自己抢一份额度。想干净就一台只做一件事。
- **能跑哪些模型取决于页面里的那个号**：同一台浏览器上 `gemini-3.8-flash` 200、
  `gemini-3.5-flash` 403（`The caller does not have permission`）、`gemini-4-hydrogen`
  504（`resign_no_page_send`，页面里没有这个模型可选）。
- **读不到 HttpOnly Cookie**：`GM_cookie` 只有 Tampermonkey Beta 有，面板「上传账号」会报错；
  要交号用「粘贴 Cookie」。
- **第 1 台不要重复装**：它 profile 里已有 Tampermonkey 版脚本，再加载这个扩展会出现两个面板、两条连接。
- **guard 会自动拉起**：`pg-executor-guard.sh` 每秒扫一次，2~9 台挂了就用 `pg-chrome-start.sh`
  重启，所以 CfT 换二进制这件事跟着脚本走，不用另外改 cron。

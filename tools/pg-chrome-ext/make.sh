#!/bin/sh
# 在服务器上拼出内置扩展目录：仓库里的模板 + 服务器上的用户脚本 + 公池 Key。
# 用法：make.sh [模板目录] [输出目录] [用户脚本]
#   SRC 默认 /home/pguser/pg-executor/pg-chrome-ext-src（仓库 tools/pg-chrome-ext 拷过去）
#   OUT 默认 /home/pguser/pg-executor/pg-chrome-ext
#   Key 从 relay 容器的 /data/api-keys.json 读（publicPool.key），只写进 OUT/seed.js（0600）
# 容器里的 Chrome 以 uid 1000(node) 跑，所以 OUT 归 1000:1000、目录 700、seed.js 600。
#
# 用户脚本为什么要改写：它原本是 Tampermonkey 的 content 模式脚本，靠「复制页面 script 的
# nonce 再插一段 inline script」把自己搬进主世界；AI Studio 开了 Trusted Types +
# CSP，隔离世界的 TrustedScript 过不了校验（报 Failed to set the 'textContent' property）。
# 所以这里直接让扩展把它注入主世界（manifest 的 world: MAIN），并把文件末尾的
# `})();` 改成 `})(true);`，告诉脚本「你已经在主世界了，跳过 nonce 那套引导」。
set -eu
SRC="${1:-/home/pguser/pg-executor/pg-chrome-ext-src}"
OUT="${2:-/home/pguser/pg-executor/pg-chrome-ext}"
US="${3:-/home/pguser/pg-relay/playground-executor.user.js}"
KEY=$(docker exec pg-relay node -e '
const fs = require("fs");
try {
  const j = JSON.parse(fs.readFileSync("/data/api-keys.json", "utf8"));
  process.stdout.write(String((j.publicPool && j.publicPool.key) || ""));
} catch (_) {}
')
if [ -z "$KEY" ]; then
  echo "读不到公池 Key（/data/api-keys.json 的 publicPool.key），先确认 relay 在跑" >&2
  exit 1
fi
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cp "$SRC/manifest.json" "$SRC/shim.js" "$TMP/"
sed -e "s#__PG_API_KEY__#$KEY#g" -e "s#__PG_WS_URL__#${PG_WS_URL:-}#g" "$SRC/seed.js" > "$TMP/seed.js"
python3 - "$US" "$TMP/userscript-main.js" <<'PY'
import sys
src = open(sys.argv[1], encoding="utf-8").read()
tail = "})();"
stripped = src.rstrip()
if not stripped.endswith(tail):
    sys.exit("userscript tail mismatch: expected '})();' at end of " + sys.argv[1])
open(sys.argv[2], "w", encoding="utf-8").write(stripped[: -len(tail)] + "})(true);\n")
PY
SUDO=""
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO="sudo -n"; else SUDO=""; fi
fi
$SUDO mkdir -p "$OUT"
$SUDO rm -f "$OUT/userscript.js"
for f in manifest.json shim.js userscript-main.js; do $SUDO install -m 644 "$TMP/$f" "$OUT/$f"; done
$SUDO install -m 600 "$TMP/seed.js" "$OUT/seed.js"
if [ -n "$SUDO" ] || [ "$(id -u)" = "0" ]; then
  $SUDO chown -R 1000:1000 "$OUT"
  $SUDO chmod 700 "$OUT"
fi
echo "built $OUT"
$SUDO ls -l "$OUT"

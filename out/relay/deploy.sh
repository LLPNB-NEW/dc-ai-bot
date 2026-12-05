#!/usr/bin/env bash
# 一键把本地 out/relay 的 server.js + admin.html + panel.html + 用户脚本传到反代服务器，重建镜像并重启。
# 用法：
#   bash out/relay/deploy.sh              # 传文件 → 备份 → 重建镜像 → 重启 → 自检
#   bash out/relay/deploy.sh --force      # 文件没变也重建
#   bash out/relay/deploy.sh --reset-password   # 同时重置后台口令（新口令会打进新容器日志）
# 可用环境变量覆盖：
#   RELAY_HOST（必填，形如 user@your-host）、RELAY_KEY（默认 ~/.ssh/id_ed25519）
#   RELAY_DIR（默认 /srv/pg-relay）、RELAY_CONTAINER（默认 pg-relay）、RELAY_SERVICE（compose 服务名，默认 relay）
set -euo pipefail

HOST="${RELAY_HOST:?先设置 RELAY_HOST，形如 user@your-host}"
KEY="${RELAY_KEY:-$HOME/.ssh/id_ed25519}"
RDIR="${RELAY_DIR:-/srv/pg-relay}"
CONTAINER="${RELAY_CONTAINER:-pg-relay}"
SERVICE="${RELAY_SERVICE:-relay}"
FORCE=0
RESET_PW=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --reset-password) RESET_PW=1; FORCE=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
US_LOCAL="${US_LOCAL:-$LOCAL_DIR/../../data/deploy-pg-relay/playground-executor.user.js}"
SSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=no -i "$KEY" "$HOST")
SCP=(scp -o BatchMode=yes -o StrictHostKeyChecking=no -i "$KEY")
TS="$(date +%Y%m%d-%H%M%S)"

echo "== 1/5 语法检查"
node --check "$LOCAL_DIR/server.js"
[ -f "$LOCAL_DIR/admin.html" ] || { echo "缺 admin.html" >&2; exit 1; }
[ -f "$LOCAL_DIR/panel.html" ] || { echo "缺 panel.html" >&2; exit 1; }
HAS_US=0
if [ -f "$US_LOCAL" ]; then node --check "$US_LOCAL"; HAS_US=1; echo "  用户脚本 $(grep -m1 '@version' "$US_LOCAL" | tr -s ' ')"; else echo "  （没找到用户脚本，跳过）"; fi

echo "== 2/5 对照本地与线上"
LOCAL_SUM="$(node -e '
const c = require("crypto"), f = require("fs");
const dir = process.argv[1];
const files = ["server.js", "admin.html", "panel.html"].map((p) => dir + "/" + p);
if (process.argv[2]) files.push(process.argv[2]);
for (const p of files) {
  try { process.stdout.write(c.createHash("md5").update(f.readFileSync(p)).digest("hex") + " "); }
  catch (_) { process.stdout.write("- "); }
}' "$LOCAL_DIR" "$US_LOCAL")"
REMOTE_SUM="$("${SSH[@]}" "cd '$RDIR' && md5sum server.js admin.html panel.html playground-executor.user.js 2>/dev/null | awk '{print \$1}' | tr '\n' ' '")"
echo "  本地 $LOCAL_SUM"
echo "  线上 $REMOTE_SUM"
if [ "$FORCE" -eq 0 ] && [ "$LOCAL_SUM" = "$REMOTE_SUM" ]; then
  echo "== 文件一致，跳过上传与重建（要强制重建加 --force）"
  exit 0
fi

echo "== 3/5 上传"
"${SCP[@]}" "$LOCAL_DIR/server.js" "$HOST:$RDIR/server.js.up"
"${SCP[@]}" "$LOCAL_DIR/admin.html" "$HOST:$RDIR/admin.html.up"
"${SCP[@]}" "$LOCAL_DIR/panel.html" "$HOST:$RDIR/panel.html.up"
if [ "$HAS_US" -eq 1 ]; then "${SCP[@]}" "$US_LOCAL" "$HOST:$RDIR/playground-executor.user.js.up"; fi

if [ "$RESET_PW" -eq 1 ]; then
  echo "== 重置后台口令（旧会话一并失效）"
  "${SSH[@]}" "docker exec $CONTAINER rm -f /data/admin-auth.json 2>/dev/null || true"
fi

echo "== 4/5 备份 + 重建镜像 + 重启（tag：deploy-$TS）"
"${SSH[@]}" "set -e
cd '$RDIR'
cp server.js server.js.bak-deploy-$TS
cp admin.html admin.html.bak-deploy-$TS
cp panel.html panel.html.bak-deploy-$TS 2>/dev/null || true
mv server.js.up server.js
mv admin.html.up admin.html
mv panel.html.up panel.html
if [ -f playground-executor.user.js.up ]; then
  cp playground-executor.user.js playground-executor.user.js.bak-deploy-$TS 2>/dev/null || true
  mv playground-executor.user.js.up playground-executor.user.js
fi
PREV_ID=\$(docker inspect --format '{{.Id}}' $CONTAINER:latest)
echo \"\$PREV_ID\" > .last-prev-image
docker create --name $CONTAINER-tmp $CONTAINER:latest >/dev/null
docker cp '$RDIR/server.js' $CONTAINER-tmp:/app/server.js
docker cp '$RDIR/admin.html' $CONTAINER-tmp:/app/admin.html
docker cp '$RDIR/panel.html' $CONTAINER-tmp:/app/panel.html
[ -f '$RDIR/playground-executor.user.js' ] && docker cp '$RDIR/playground-executor.user.js' $CONTAINER-tmp:/app/playground-executor.user.js
docker commit $CONTAINER-tmp $CONTAINER:deploy-$TS >/dev/null
docker rm $CONTAINER-tmp >/dev/null
docker tag $CONTAINER:deploy-$TS $CONTAINER:latest
docker compose up -d --force-recreate $SERVICE >/dev/null
echo \"  镜像 $CONTAINER:deploy-$TS = latest\"
"

echo "== 5/5 自检"
sleep 4
"${SSH[@]}" "docker exec $CONTAINER node -e '
const base = \"http://127.0.0.1:8787\";
(async () => {
  const h = await fetch(base + \"/healthz\");
  const hj = await h.json();
  console.log(\"  healthz\", h.status, JSON.stringify({ version: hj.version, upstream: hj.upstream && hj.upstream.mode, accounts: hj.upstream && hj.upstream.accounts && hj.upstream.accounts.count }));
  const a = await fetch(base + \"/admin\");
  console.log(\"  admin\", a.status, (await a.text()).length + \" bytes\");
  const n = await fetch(base + \"/admin/api/accounts\");
  console.log(\"  accounts(no auth)\", n.status);
  const p = await fetch(base + \"/panel\");
  console.log(\"  panel\", p.status, (await p.text()).length + \" bytes\");
  const pn = await fetch(base + \"/me/api/accounts\");
  console.log(\"  me(no key)\", pn.status);
  const m = await fetch(base + \"/userscripts/playground-executor.meta.js\");
  const mt = await m.text();
  const hit = mt.match(/@version\\s+([0-9.]+)/);
  console.log(\"  userscript\", m.status, hit ? hit[1] : \"-\");
})().catch((e) => { console.log(\"  自检失败：\" + e.message); process.exit(1); });
'"
"${SSH[@]}" "docker ps --filter name=$CONTAINER --format '  {{.Status}}'"
if [ "$RESET_PW" -eq 1 ]; then
  echo "== 新的初始口令（登录后请到「配置 → 口令」改掉）："
  echo "   ssh $HOST cat $RDIR/data/admin-password.txt    # 明文镜像，改口令时会跟着更新"
  echo "   docker logs $CONTAINER | grep 初始口令    # 只留在生成它的那个容器里"
fi
echo "== 完成。回滚："
"${SSH[@]}" "echo \"  ssh 到服务器后执行：docker tag \$(cat '$RDIR/.last-prev-image') $CONTAINER:latest && cd $RDIR && docker compose up -d --force-recreate $SERVICE\""
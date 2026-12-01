#!/usr/bin/env bash
# =============================================================================
# privacy-scan.sh — 隐私 / 敏感信息扫描器（只报位置，不报内容）
# =============================================================================
#
# 为什么会有这个脚本
#   2026-12-02，一次「推 GitHub 前做隐私扫描」的操作用 `grep -RIn` 把 data/ 下
#   约 50KB 的私密原文打印进了模型上下文，触发上游内容审核 HTTP 400，整条会话
#   报废。根因不是 grep 用错了地方，而是「扫描输出」本身被当成了可读信息。
#
# 铁律（改这个脚本之前先读）
#   1. 本脚本只输出 `文件:行号` + `类别` + `计数`，任何情况下都不打印匹配到的原文。
#   2. 文件清单只来自 `git ls-files`（已跟踪文件）。data/、keys/、真实的 .env
#      由 .gitignore 覆盖，结构上不可能进入扫描，即使加了 --all 也会被硬跳过。
#   3. 调用方（人 / agent / CI）直接采信本脚本的输出即可。不要为了「确认一下」
#      再去单独 grep 或 cat 命中的文件 —— 那一步才是真正泄密的动作。
#
# 用法
#   scripts/privacy-scan.sh                  # 扫全部已跟踪文件
#   scripts/privacy-scan.sh --paths src docs # 只扫指定目录
#   scripts/privacy-scan.sh --deep           # 追加启发式类别（雪花 ID、身份证、口令赋值）
#   scripts/privacy-scan.sh --json           # 机器可读输出
#   scripts/privacy-scan.sh --quiet          # 只打汇总
#   scripts/privacy-scan.sh --list-files     # 只列出「会被扫描」的文件，用于审计跳过规则
#   scripts/privacy-scan.sh --fail-on-hit    # 有命中时退出码 1（给 CI 用）
#
# 退出码
#   0  扫描完成（默认不论有无命中；加 --fail-on-hit 时无命中才是 0）
#   1  有命中且指定了 --fail-on-hit
#   2  环境/参数错误（不在 git 仓库、grep 不支持 PCRE 等）
#
# 依赖
#   GNU grep 3.x（需要 -P / PCRE，Windows 上用 MSYS2 或 Git Bash 即可）
#   不需要 jq、不需要 python。
#
# 白名单
#   scripts/privacy-scan.allow，每行 `路径:类别` 或 `路径:行号:类别`，# 开头为注释。
#   只用于压掉确认为误报的条目，不要为了「干净」把真实泄露加进去。
# =============================================================================

set -uo pipefail

SELF_REL="scripts/privacy-scan.sh"
ALLOW_DEFAULT="scripts/privacy-scan.allow"

PATHS=()
INCLUDE_UNTRACKED=0
DEEP=0
FAIL_ON_HIT=0
JSON=0
QUIET=0
LIST_FILES=0
USE_ALLOW=1
ALLOW_FILE="$ALLOW_DEFAULT"

err() { printf '[privacy-scan] %s\n' "$*" >&2; }

usage() {
  awk 'NR > 2 && /^set / { exit } NR > 2 { sub(/^# ?/, ""); print }' "$0"
}

while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --paths)
      shift
      while (($#)) && [[ "${1:0:2}" != "--" ]]; do PATHS+=("$1"); shift; done
      ;;
    --all)          INCLUDE_UNTRACKED=1; shift ;;
    --deep)         DEEP=1; shift ;;
    --fail-on-hit)  FAIL_ON_HIT=1; shift ;;
    --json)         JSON=1; shift ;;
    --quiet|-q)     QUIET=1; shift ;;
    --list-files)   LIST_FILES=1; shift ;;
    --no-allow)     USE_ALLOW=0; shift ;;
    --allow)
      shift
      ALLOW_FILE="${1:-$ALLOW_DEFAULT}"
      [[ -n "$ALLOW_FILE" ]] || { err "缺少 --allow 的参数"; exit 2; }
      shift
      ;;
    *) err "未知参数: $1（--help 查看用法）"; exit 2 ;;
  esac
done

# --- 前置检查 ---------------------------------------------------------------
git rev-parse --git-dir >/dev/null 2>&1 || { err "当前目录不是 git 仓库"; exit 2; }

# git ls-files 的相对路径跟着 cwd 走，统一钉到仓库根，保证跳过规则与白名单路径稳定
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || { err "无法确定仓库根目录"; exit 2; }
cd "$REPO_ROOT" || { err "无法进入仓库根目录: $REPO_ROOT"; exit 2; }

if ! printf 'probe\n' | grep -qP 'probe' 2>/dev/null; then
  err "grep 不支持 -P（PCRE）。Windows 请用 MSYS2/Git Bash，Linux 请用 GNU grep 3.x"
  exit 2
fi

TMP="$(mktemp -d 2>/dev/null || mktemp -d -t privacy-scan)"
trap 'rm -rf "$TMP"' EXIT

# --- 构造文件清单（只含已跟踪文件） ----------------------------------------
if ((${#PATHS[@]})); then
  LIST_SPEC=(-- "${PATHS[@]}")
else
  LIST_SPEC=()
fi

: > "$TMP/list.nul"
git ls-files -z "${LIST_SPEC[@]}" > "$TMP/list.nul" 2>/dev/null || {
  err "git ls-files 失败，检查 --paths 参数"; exit 2;
}
if ((INCLUDE_UNTRACKED)); then
  git ls-files -z -o --exclude-standard "${LIST_SPEC[@]}" >> "$TMP/list.nul" 2>/dev/null
fi

mapfile -d '' -t RAW < "$TMP/list.nul"

FILES=()
for f in "${RAW[@]}"; do
  [[ -z "$f" ]] && continue
  # 自身与白名单会被自己的正则命中，跳过
  [[ "$f" == "$SELF_REL" || "$f" == "$ALLOW_FILE" ]] && continue
  # 硬跳过：这些目录/文件名上的内容永远不该进扫描
  case "$f" in
    data/*|keys/*|node_modules/*|dist/*|out/*|.git/*|.session-repair/*) continue ;;
  esac
  case "${f##*/}" in
    .env|.dev.vars|.env.local|.env.development|.env.production|.env.test|.env.staging|*.pem|*.p12|id_rsa|id_ed25519) continue ;;
  esac
  FILES+=("$f")
done

if ((${#FILES[@]} == 0)); then
  err "没有可扫描的文件（检查路径或 git 状态）"
  printf '[privacy-scan] 扫描 0 个文件，无命中\n'
  exit 0
fi

if ((LIST_FILES)); then
  printf '%s\n' "${FILES[@]}"
  exit 0
fi

# --- 扫描核心 ---------------------------------------------------------------
# 输出：$TMP/hits，每行 `类别|文件|行号`
HITS="$TMP/hits"
: > "$HITS"

scan() {
  local cat="$1" pat="$2" filter="${3:-}" out l
  if [[ -n "$filter" ]]; then
    out=$(printf '%s\0' "${FILES[@]}" \
      | xargs -0 -r -n 200 grep -nHIP -e "$pat" -- 2>/dev/null \
      | grep -vPi -e "$filter" \
      | cut -d: -f1,2) || true
  else
    out=$(printf '%s\0' "${FILES[@]}" \
      | xargs -0 -r -n 200 grep -nHIP -e "$pat" -- 2>/dev/null \
      | cut -d: -f1,2) || true
  fi
  [[ -z "$out" ]] && return 0
  while IFS= read -r l; do
    [[ -z "$l" ]] && continue
    printf '%s|%s|%s\n' "$cat" "${l%:*}" "${l##*:}" >> "$HITS"
  done <<< "$out"
}

# 1. 私网 IPv4（RFC1918）。回环地址不算身份信息，故意不报。
scan "PRIVATE_IP" \
  '(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?![\d.])'

# 2. 中国大陆手机号（允许 +86 / 86 前缀）
scan "CN_MOBILE" \
  '(?<![\d+])(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)'

# 3. 邮箱，排除 example.com / .invalid / GitHub noreply
scan "EMAIL_NON_PLACEHOLDER" \
  '(?<![\w.+-])[A-Za-z0-9._%+-]{1,64}@(?!example\.(?:com|org|net)\b)(?!users\.noreply\.github\.com\b)(?![\w.-]{0,40}\.invalid\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'

# 4. 常见云/代码托管平台的密钥形态（长度下限已排除 xxx 之类占位符）
scan "SECRET_TOKEN" \
  '(?:sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{35}|glpat-[A-Za-z0-9_\-]{20,})'

# 5. Discord bot token 形态（三段式）
scan "DISCORD_BOT_TOKEN" \
  '(?<![\w-])[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,38}(?![\w-])'

# 6. Discord webhook URL
scan "DISCORD_WEBHOOK" \
  'https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/\d{15,25}/[A-Za-z0-9_-]{40,}'

# 7. 私钥块
scan "PRIVATE_KEY_BLOCK" \
  '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----'

# 8. ssh 目标（user@ip 或 ssh://...@...）
scan "SSH_TARGET" \
  '(?:ssh://[^\s\x22\x27<>|]{1,200}@|(?<![\w.-])[A-Za-z_][A-Za-z0-9_.-]{0,31}@(?:\d{1,3}\.){3}\d{1,3})'

# 9. 内网域名后缀
scan "INTERNAL_HOSTNAME" \
  '(?<![\w.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:internal|intranet|corp|lan|local)(?![\w.-])'

# 10. 家目录路径（暴露真实用户名）
scan "HOME_PATH" \
  '(?<![\w.:/-])(?:/(?:home|Users)/[A-Za-z0-9._-]{1,32}|[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]{1,32})'

# 11. .env.example / .dev.vars.example 里出现非占位符的取值
scan_env_examples() {
  local f out l
  for f in "${FILES[@]}"; do
    case "${f##*/}" in
      .env.example|.env.sample|.dev.vars.example|.dev.vars.sample) ;;
      *) continue ;;
    esac
    out=$(grep -nHIP -e '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=[[:space:]]*[^[:space:]]' -- "$f" 2>/dev/null \
      | grep -vPi -e '=[[:space:]]*(?:\$\{[^}]*\}|<[^>]*>|x{3,}|\*{3,}|changeme[^\s]*|your[-_]?[^\s]*|placeholder[^\s]*|todo[^\s]*|example[^\s]*|.*_here|none|null|false|true|0|1|info|debug|warn|error|localhost|json|text|utc|production|development|staging|test|[0-9]+)[[:space:]]*$' \
      | cut -d: -f1,2) || true
    [[ -z "$out" ]] && continue
    while IFS= read -r l; do
      [[ -z "$l" ]] && continue
      printf '%s|%s|%s\n' "ENV_NONPLACEHOLDER" "${l%:*}" "${l##*:}" >> "$HITS"
    done <<< "$out"
  done
}
scan_env_examples

# --- 深度类别（启发式，误报率较高，默认关闭） -------------------------------
if ((DEEP)); then
  # 12. Discord/雪花 ID 形态的 17–19 位数字
  scan "SNOWFLAKE_ID" '(?<!\d)\d{17,19}(?!\d)'

  # 13. 中国大陆身份证号
  scan "CN_ID_CARD" \
    '(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?!\d)'

  # 14. 硬编码口令/密钥赋值（过滤掉读环境变量的写法）
  scan "HARDCODED_CREDENTIAL" \
    '(?i)(?:password|passwd|pwd|secret|token|api[_-]?key)[\x22\x27]?\s*[:=]\s*[\x22\x27]?[A-Za-z0-9+/=_\-]{12,}' \
    '(?i)(?:process\.env|\$\{|<[A-Z_]+>|your[_-])'
fi

# --- 白名单过滤 -------------------------------------------------------------
FILTERED="$TMP/hits.filtered"
if ((USE_ALLOW)) && [[ -f "$ALLOW_FILE" ]]; then
  awk -F'|' -v ALLOW="$ALLOW_FILE" '
    BEGIN {
      while ((getline ln < ALLOW) > 0) {
        sub(/^[[:space:]]+/, "", ln); sub(/[[:space:]]+$/, "", ln)
        if (ln == "" || ln ~ /^#/) continue
        n = split(ln, a, ":")
        if (n >= 3 && a[2] ~ /^[0-9]+$/) { EXACT[a[1] ":" a[2] ":" a[3]] = 1 }
        else if (n >= 2)                 { BYCAT[a[1] ":" a[n]] = 1 }
      }
      close(ALLOW)
    }
    {
      if (($2 ":" $3 ":" $1) in EXACT) next
      if (($2 ":" $1) in BYCAT) next
      print
    }
  ' "$HITS" > "$FILTERED"
else
  cp "$HITS" "$FILTERED"
fi

# --- 输出 -------------------------------------------------------------------
TOTAL=$(wc -l < "$FILTERED" | tr -d ' ')
TOTAL_FILES=$(cut -d'|' -f2 "$FILTERED" | sort -u | grep -c . || true)

if ((JSON)); then
  awk -F'|' '
    { hits[$1] = hits[$1] "\n" $2 ":" $3; cnt[$1]++; files[$1 "|" $2] = 1; tot++ }
    END {
      printf "{\"total\":%d,\"categories\":{", tot
      first = 1
      for (c in hits) {
        if (!first) printf ","
        first = 0
        nf = 0
        for (k in files) { split(k, p, "|"); if (p[1] == c) nf++ }
        printf "\"%s\":{\"count\":%d,\"files\":%d,\"hits\":[", c, cnt[c], nf
        nh = split(substr(hits[c], 2), lines, "\n")
        for (i = 1; i <= nh; i++) {
          split(lines[i], fl, ":")
          printf "%s{\"file\":\"%s\",\"line\":%s}", (i > 1 ? "," : ""), fl[1], fl[2]
        }
        printf "]}"
      }
      printf "}}\n"
    }
  ' "$FILTERED"
else
  if ((QUIET == 0)) && [[ "$TOTAL" -gt 0 ]]; then
    # 按类别分组，逐条只打印 文件:行号
    cut -d'|' -f1 "$FILTERED" | sort | uniq -c | sort -rn | while read -r _c cat; do
      printf '\n== %s ==\n' "$cat"
      awk -F'|' -v c="$cat" '$1 == c { printf "%s:%s\n", $2, $3 }' "$FILTERED"
    done
  fi

  if [[ "$TOTAL" -gt 0 ]]; then
    printf '\n类别                         命中  文件\n'
    printf '%s\n' '----------------------------  ----  ----'
    awk -F'|' '
      { cnt[$1]++; key[$1 "|" $2] = 1 }
      END { for (c in cnt) { nf = 0; for (k in key) { split(k, p, "|"); if (p[1] == c) nf++ } printf "%-28s %5d %5d\n", c, cnt[c], nf } }
    ' "$FILTERED" | sort -k2 -rn
  fi

  if [[ "$TOTAL" -eq 0 ]]; then
    printf '\n[OK] 扫描 %d 个文件，未发现需要复核的隐私/敏感特征。\n' "${#FILES[@]}"
  else
    printf '\n[REVIEW] 扫描 %d 个文件，%s 处需人工复核，涉及 %s 个文件。\n' \
      "${#FILES[@]}" "$TOTAL" "$TOTAL_FILES"
    printf '以上仅为位置，未输出任何原文。复核时请直接看对应行，不要把行内容整段贴进聊天/日志/issue。\n'
  fi
fi

if ((FAIL_ON_HIT)) && [[ "$TOTAL" -gt 0 ]]; then
  exit 1
fi
exit 0

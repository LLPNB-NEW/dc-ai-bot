#!/usr/bin/env node
/**
 * Playground 执行器反代服务（自建版，零依赖）
 * ----------------------------------------------------------------
 * 浏览器端：userscript/playground-executor.user.js
 *   → 打开 https://aistudio.google.com/prompts，在面板里填「服务器地址 + API Key」连接本服务。
 *   → 连接后本服务就能借用该浏览器页面（已登录 Google）的签名能力调用 Gemini。
 *
 * 本服务提供：
 *   GET  /                                   状态页（连接数 / 安装脚本 / 接入示例）
 *   GET  /healthz                            健康检查 JSON
 *   GET  /userscripts/playground-executor.user.js   用户脚本（自动把 https://HOST 换成本服务域名）
 *   GET  /userscripts/playground-executor.meta.js   版本元数据（用户脚本检查更新用）
 *   GET  /api/playground/ws                  WebSocket：用户脚本（执行器）接入
 *   POST /api/playground/execute             原始协议：{apiKey, model, requestBody, stream}
 *   POST /v1/chat/completions                OpenAI 兼容（messages → wire，自动提取文本）
 *   GET  /v1/models                          OpenAI 兼容模型列表
 *   GET  /v1beta/models                      Gemini 原生：模型清单
 *   POST /v1beta/models/<模型>:generateContent          Gemini 原生：非流式
 *   POST /v1beta/models/<模型>:streamGenerateContent    Gemini 原生：流式（SSE）
 *   POST /v1beta/models/<模型>:countTokens              Gemini 原生：估算 token 数
 *   GET  /admin/errors                       最近 200 条失败记录（环形缓冲，Bearer Key 鉴权）
 *   GET  /admin/usage                        按 Key 的累计用量（进程内，Bearer Key 鉴权）
 *
 * 只依赖 Node.js ≥ 18（内置 http / crypto / fs）。WebSocket 由本文件内置实现。
 *
 * 环境变量（全部可选）：
 *   PORT                 监听端口，默认 8787
 *   BIND_ADDR            监听地址，默认 0.0.0.0
 *   PUBLIC_ORIGIN        对外地址，如 https://pg.example.com（用于生成脚本里的 updateURL）
 *   API_KEYS             允许接入的 Key，逗号分隔；留空=不校验（仅建议内网/调试）
 *   MIN_CLIENT_VERSION   最低客户端版本，默认 0.1.20
 *   REQUEST_TIMEOUT_MS   单次生成超时，默认 300000
 *   MAX_PENDING_PER_KEY  每个 Key 并发上限，默认 4
 *   EXECUTOR_COOLDOWN_MS 排队时两条请求之间的冷却，让页面回到空闲，默认 1500
 *   TTS_TIMEOUT_MS       语音合成超时，默认 300000
 *   URL_READ_TIMEOUT_MS  read_url 单页抓取超时，默认 15000
 *   KEEPALIVE_TIMEOUT_MS HTTP keep-alive 空闲超时，默认 65000
 *   HEADERS_TIMEOUT_MS   HTTP 请求头超时，默认 66000
 *   MODELS               /v1/models 暴露的模型，逗号分隔
 *   USERSCRIPT_PATH      用户脚本路径，默认 ../userscript/playground-executor.user.js
 *   POOL_MODE            账号池开关，on（默认）/ off
 *   POOL_MAX_ATTEMPTS    一条请求最多试几个账号，默认 3
 *   POOL_MINUTE_COOLDOWN_MS   每分钟限速的封禁时长，默认 60000
 *   POOL_QUOTA_COOLDOWN_MS    额度耗尽的封禁时长，默认 1800000
 *   POOL_AUTH_COOLDOWN_MS     401/403 的封禁时长，默认 120000
 *   POOL_TRANSIENT_COOLDOWN_MS 502 这类瞬时错误的封禁时长，默认 15000
 */

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const tls = require("node:tls");
const { spawn } = require("node:child_process");

const SERVER_VERSION = "1.0.0";
const WS_PATH = "/api/playground/ws";
const USERSCRIPT_ROUTE = "/userscripts/playground-executor";

// 假流式：模型名前缀（与 gg 中继同一套命名）。执行器整段交回正文时，由这边切片再发，
// 让 stream:true 的客户端看到逐段输出。普通模型名一个字节都不受影响。
const FAKE_STREAM_PREFIX = "假流式-";
const PROVIDER_NAME_PREFIX = "pg-";
// 节奏：real = 拟真（默认），fixed = 老版恒定节拍。可用 FAKE_STREAM_RHYTHM 覆盖。
const FAKE_STREAM_RHYTHM = String(process.env.FAKE_STREAM_RHYTHM || "real").trim().toLowerCase() === "fixed" ? "fixed" : "real";
// 老版固定节奏：12-80 帧、每帧约 25 字、总时长恒定 4 秒。
const FAKE_STREAM_TARGET_MS = 4000;
const FAKE_STREAM_MIN_FRAMES = 12;
const FAKE_STREAM_MAX_FRAMES = 80;
const FAKE_STREAM_CHARS_PER_FRAME = 25;
// 拟真节奏：帧长随帧预算浮动、间隔带抖动与句末停顿，总时长按字数估（1.8-6 秒）。
const FAKE_STREAM_REAL_MS_PER_CHAR = 2.2;
const FAKE_STREAM_REAL_MIN_MS = 1800;
const FAKE_STREAM_REAL_MAX_MS = 6000;
const FAKE_STREAM_REAL_CHARS_PER_FRAME = 8;
const FAKE_STREAM_REAL_MIN_FRAMES = 12;
const FAKE_STREAM_REAL_MAX_FRAMES = 240;
const FAKE_STREAM_STOP_CHARS = "。！？…\n,.!?，、；：;:";

// 账号池：一把 key = 一个页面 = 一个 Google 账号。池开着时，请求按「该模型没被封、负载最低」挑账号，
// 上游报额度/权限错误就把该账号 × 该模型封一段时间，然后换另一个账号重发。关掉（POOL_MODE=off）回到
// 「客户端 key 固定绑一条执行器」的老行为。
const POOL_ENABLED = String(process.env.POOL_MODE || "on").trim().toLowerCase() !== "off";
// 一条请求最多试几个账号；1 等于不换号。
const POOL_MAX_ATTEMPTS = Math.max(1, toInt(process.env.POOL_MAX_ATTEMPTS, 3));
// 每分钟限速：等一分钟就恢复，短封。
const POOL_MINUTE_COOLDOWN_MS = toInt(process.env.POOL_MINUTE_COOLDOWN_MS, 60000);
// 当日额度耗尽：重置时间不确定，先封半小时再试一次。
const POOL_QUOTA_COOLDOWN_MS = toInt(process.env.POOL_QUOTA_COOLDOWN_MS, 1800000);
// 401/403：可能是临时风控，也可能这个号真没这个模型。
const POOL_AUTH_COOLDOWN_MS = toInt(process.env.POOL_AUTH_COOLDOWN_MS, 120000);
// 上游 502 这类瞬时错误，短封即可。
const POOL_TRANSIENT_COOLDOWN_MS = toInt(process.env.POOL_TRANSIENT_COOLDOWN_MS, 15000);
// 封禁表落盘文件（留空 = 只存在内存里）。relay 每次部署都会重建容器，不落盘就忘了「哪个号哪个模型今天没额度了」。
const POOL_STATE_PATH = (process.env.POOL_STATE_PATH || "").trim();

// 生图：网页的 generateContent 通道本来就能出图，模型名要显式指定。
const IMAGE_MODEL = (process.env.IMAGE_MODEL || "gemini-3.1-flash-image").trim();
const IMAGE_PROMPT_MAX_CHARS = 8000;
const IMAGE_MAX_COUNT = 4;

// 语音合成：网页的 generateContent 通道能直接出音频（audio/l16 分片），模型名要显式指定。
const TTS_MODEL = (process.env.TTS_MODEL || "gemini-3.8-flash-tts").trim();
const TTS_VOICE = (process.env.TTS_VOICE || "Kore").trim();
const TTS_TEXT_MAX_CHARS = 8000;
const TTS_SAMPLE_RATE = 24000;

const config = {
    port: toInt(process.env.PORT, 8787),
    bindAddr: (process.env.BIND_ADDR || "0.0.0.0").trim(),
    publicOrigin: (process.env.PUBLIC_ORIGIN || "").trim().replace(/\/+$/, ""),
    apiKeys: splitList(process.env.API_KEYS),
    minClientVersion: (process.env.MIN_CLIENT_VERSION || "0.1.20").trim(),
    requestTimeoutMs: toInt(process.env.REQUEST_TIMEOUT_MS, 600000),
    maxPendingPerKey: toInt(process.env.MAX_PENDING_PER_KEY, 4),
    executorCooldownMs: toInt(process.env.EXECUTOR_COOLDOWN_MS, 1500),
    ttsTimeoutMs: toInt(process.env.TTS_TIMEOUT_MS, 300000),
    urlReadTimeoutMs: toInt(process.env.URL_READ_TIMEOUT_MS, 15000),
    keepAliveTimeoutMs: toInt(process.env.KEEPALIVE_TIMEOUT_MS, 65000),
    headersTimeoutMs: toInt(process.env.HEADERS_TIMEOUT_MS, 66000),
    models: splitList(process.env.MODELS).length
        ? splitList(process.env.MODELS)
        : [ "gemini-3.8-flash", "gemini-3.0-pro", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-4-argon" ],
    userscriptPath: path.resolve(
        process.env.USERSCRIPT_PATH || path.join(__dirname, "..", "userscript", "playground-executor.user.js")
    ),
    adminPagePath: path.resolve(process.env.ADMIN_PAGE_PATH || path.join(__dirname, "admin.html")),
    panelPagePath: path.resolve(process.env.PANEL_PAGE_PATH || path.join(__dirname, "panel.html"))
};

// 环境变量里的那批 Key 留一份只读副本：后台「新建」出来的 Key 会被并进 config.apiKeys，
// 但配置页展示「来自环境变量」时还得是原来那批。
const envApiKeys = config.apiKeys.slice();

// 后台「概览」用的进程启动时刻：重启清零，和日志里的时间对得上。
const BOOT_AT = Date.now();

/*
 * 模型清单：中继自己拉不到——官方 ListModels 对公共 key 全封（API_KEY_HTTP_REFERRER_BLOCKED /
 * API_KEY_SERVICE_BLOCKED），MakerSuite 的 ListModels 要登录态（302）。所以改由浏览器里的用户脚本
 * 把 AI Studio 页面上的模型名报上来。这份清单只用于 GET /v1/models 和下面的别名归一，
 * 转发路径不按名单拦截；收不到上报时一律回落到 .env 的 MODELS。
 */
// 每条执行器连接各自一份：同一个 Key 可能开着两个标签页，视角不同（一个只看到 16 个模型）。
// 以前只有全局一格，后报的会把先报的整份顶掉，/v1/models 就从 82 个塌成 16 个。
const modelReports = new Map();
const MODEL_NAME_RE = /^(gemini|imagen|veo|learnlm)-[a-z0-9][a-z0-9._-]*$/i;
const MAX_MODEL_NAMES = 200;

function cleanModelNames(value) {
    const list = Array.isArray(value) ? value : [];
    const seen = new Set();
    const names = [];
    for (const item of list) {
        const name = String(item || "").trim().toLowerCase();
        if (!name || name.length > 64 || !MODEL_NAME_RE.test(name) || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
        if (names.length >= MAX_MODEL_NAMES) break;
    }
    return names;
}

function recordModelReport(executor, names, sources, probe) {
    const previous = modelReports.get(executor);
    const changed = !previous || names.length !== previous.names.length
        || names.some((name, index) => name !== previous.names[index]);
    modelReports.set(executor, {
        apiKey: executor.apiKey,
        names,
        updatedAt: now(),
        sources: sources && typeof sources === "object" ? sources : null,
        probe: typeof probe === "string" ? probe : ""
    });
    return changed;
}

function dropModelReport(executor) {
    modelReports.delete(executor);
}

// 多路合并：任一执行器见过的名字都算数（并集 + 排序），谁也不覆盖谁。
function reportedModelNames() {
    const seen = new Set();
    for (const report of modelReports.values()) {
        for (const name of report.names) seen.add(name);
    }
    return Array.from(seen).sort();
}

function latestModelReport() {
    let best = null;
    for (const report of modelReports.values()) {
        if (!best || report.updatedAt > best.updatedAt) best = report;
    }
    return best;
}

function modelReportList() {
    return Array.from(modelReports.values())
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map((report) => ({
            key: maskKey(report.apiKey),
            count: report.names.length,
            updatedAt: report.updatedAt,
            sources: report.sources,
            probe: report.probe || undefined
        }));
}

function effectiveModels() {
    const reported = reportedModelNames();
    return reported.length ? reported : config.models;
}

/* ═══════════════════════════ 小工具 ═══════════════════════════ */

function toInt(value, fallback) {
    const n = Number.parseInt(String(value ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function splitList(value) {
    return String(value || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

function now() {
    return Date.now();
}

function maskKey(key) {
    const text = String(key || "");
    if (text.length <= 8) return "****";
    return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

/* ═══════════════════ 后台新建的 API Key ═══════════════════
 * 环境变量里的 Key 是只读的基本盘；这里的是后台「新建」出来的，存在盘上（0600）。
 * 启用的会被并进 config.apiKeys，于是鉴权、私有池归属、封禁表都照旧走那一份名单，
 * 不用在别处再认一遍「这个 Key 从哪来」。
 */
const apiKeyStore = { file: "", list: [], publicPool: null };

function apiKeysFilePath() {
    const custom = String(process.env.API_KEYS_PATH || "").trim();
    if (custom) return path.resolve(custom);
    try {
        if (fs.statSync("/data").isDirectory()) return "/data/api-keys.json";
    } catch (_) {}
    return path.join(__dirname, "api-keys.json");
}

function newApiKey() {
    return `pg_${crypto.randomBytes(24).toString("base64url")}`;
}

function newApiKeyId() {
    return `k_${crypto.randomBytes(4).toString("hex")}`;
}

function apiKeyView(item) {
    return {
        id: item.id,
        label: item.label,
        mask: maskKey(item.key),
        owner: waaOwnerHash(item.key),
        disabled: Boolean(item.disabled),
        createdAt: Number(item.createdAt) || 0
    };
}

function apiKeysLoad() {
    apiKeyStore.file = apiKeysFilePath();
    apiKeyStore.list = [];
    let data = null;
    try {
        data = JSON.parse(fs.readFileSync(apiKeyStore.file, "utf8"));
    } catch (_) {}
    const raw = data && Array.isArray(data.keys) ? data.keys : [];
    const seen = new Set(config.apiKeys);
    let active = 0;
    for (const entry of raw) {
        if (!entry || typeof entry.key !== "string" || !entry.key) continue;
        const item = {
            id: String(entry.id || newApiKeyId()),
            key: entry.key,
            label: String(entry.label || "").slice(0, 64),
            createdAt: Number(entry.createdAt) || Date.now(),
            disabled: Boolean(entry.disabled)
        };
        apiKeyStore.list.push(item);
        if (!item.disabled && !seen.has(item.key)) {
            config.apiKeys.push(item.key);
            seen.add(item.key);
            active += 1;
        }
    }
    const pub = data && data.publicPool && typeof data.publicPool === "object" ? data.publicPool : null;
    if (pub && typeof pub.key === "string" && pub.key) {
        apiKeyStore.publicPool = {
            key: pub.key,
            disabled: Boolean(pub.disabled),
            restricted: Boolean(pub.restricted),
            createdAt: Number(pub.createdAt) || Date.now(),
            updatedAt: Number(pub.updatedAt) || Number(pub.createdAt) || Date.now()
        };
        if (!apiKeyStore.publicPool.disabled && !seen.has(pub.key)) {
            config.apiKeys.push(pub.key);
            seen.add(pub.key);
            active += 1;
        }
    }
    if (apiKeyStore.list.length || apiKeyStore.publicPool) {
        const pool = apiKeyStore.publicPool;
        const state = pool ? (pool.disabled ? "停用" : "启用") : "未配";
        log(`后台 Key 已加载 数量=${apiKeyStore.list.length} 启用=${active} 公共池Key=${state} 只限专用Key=${pool && pool.restricted ? "是" : "否"} 文件=${apiKeyStore.file}`);
    }
}

function apiKeysSave(reason) {
    if (!apiKeyStore.file) apiKeyStore.file = apiKeysFilePath();
    try {
        fs.mkdirSync(path.dirname(apiKeyStore.file), { recursive: true });
        const body = JSON.stringify({ savedAt: Date.now(), keys: apiKeyStore.list, publicPool: apiKeyStore.publicPool }, null, 2);
        fs.writeFileSync(apiKeyStore.file, body, { mode: 0o600 });
        // 文件已存在时 mode 不生效，补一次 chmod，保证别人的读权限不会被历史文件带进来。
        try { fs.chmodSync(apiKeyStore.file, 0o600); } catch (_) {}
        return true;
    } catch (error) {
        log(`后台 Key 没写进盘（${apiKeyStore.file}，${reason}）：${error.message}`);
        return false;
    }
}

function compareVersions(a, b) {
    const pa = String(a || "0").split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0);
    const pb = String(b || "0").split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

function httpError(status, code, message) {
    const error = new Error(message || code || `HTTP ${status}`);
    error.status = status;
    error.code = code;
    return error;
}

// 页面签名偶尔会瞬间失效（Google 侧 403）或执行器刚重连（502）：只要一条内容都没推出去，重试一次通常就过了。
function isTransientUpstreamStatus(status) {
    return status === 401 || status === 403 || status === 502;
}

const RECENT_LOG_LIMIT = 500;
const recentLogs = [];
let recentLogSeq = 0;
let recentLogsDropped = 0;

function logText(value) {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch (_) { return String(value); }
}

function log(...args) {
    const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
    console.log(`[${stamp}]`, ...args);
    // 后台的「日志」页直接读这份环形缓冲，免得再去翻容器日志。
    const text = args.map(logText).join(" ");
    recentLogSeq += 1;
    recentLogs.push({ seq: recentLogSeq, at: new Date(now()).toISOString(), text: text.slice(0, 800) });
    while (recentLogs.length > RECENT_LOG_LIMIT) {
        recentLogs.shift();
        recentLogsDropped += 1;
    }
}

function sendJson(res, status, payload, extraHeaders) {
    // 客户端已经走了时不要往上写：往 destroyed socket 写只会换来 ERR_STREAM_DESTROYED，
    // 还可能把 response 的 error 事件变成未处理异常（非流式请求被取消时就会走到这里）。
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
        try { res.end(); } catch (_) {}
        return;
    }
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
        ...corsHeaders(),
        ...(extraHeaders || {})
    });
    res.end(body);
}

function corsHeaders() {
    return {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "authorization,content-type,x-api-key",
        "access-control-max-age": "86400"
    };
}

async function readBody(req, limit = 16 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw httpError(413, "payload_too_large", "请求体过大");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req, limit) {
    const text = await readBody(req, limit);
    if (!text.trim()) return {};
    try {
        return JSON.parse(text);
    } catch (_) {
        throw httpError(400, "invalid_json", "请求体不是合法 JSON");
    }
}

function keyFromRequest(req, url) {
    const auth = String(req.headers.authorization || "");
    if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
    const headerKey = String(req.headers["x-api-key"] || "").trim();
    if (headerKey) return headerKey;
    // Gemini 原生客户端走 x-goog-api-key，和 ?key= 是同一套名单。
    const googKey = String(req.headers["x-goog-api-key"] || "").trim();
    if (googKey) return googKey;
    return String(url.searchParams.get("key") || "").trim();
}

function keyAllowed(key) {
    // 一个 Key 都没有才是「内网免校验」；后台把 Key 全停用了不算——那种情况一律拒，
    // 否则停用最后一个 Key 会把反代悄悄变回谁都能进。
    if (!config.apiKeys.length) return apiKeyStore.list.length ? false : Boolean(key);
    return config.apiKeys.includes(key);
}

/* 公共账号池的专用 Key：默认只是「一把普通 Key」，勾上 restricted 之后它才是公共池唯一的门票。 */
function publicPoolKeyValue() {
    const pool = apiKeyStore.publicPool;
    if (!pool || pool.disabled) return "";
    return String(pool.key || "");
}

function publicPoolRestricted() {
    return Boolean(apiKeyStore.publicPool && apiKeyStore.publicPool.restricted && publicPoolKeyValue());
}

function publicPoolAllowed(apiKey) {
    if (!publicPoolRestricted()) return true;
    return String(apiKey || "") === publicPoolKeyValue();
}

/* ═══════════════════ 最近报错环形缓冲（进程内，重启清空） ═══════════════════
 * 每次把失败交给调用方时记一条，供 GET /admin/errors 读出（bot 后台轮询用）。
 * 只存元信息：绝不存 prompt 正文、图片 base64、完整 Key、Authorization 头。
 */

const RECENT_ERROR_LIMIT = 200;
const RECENT_ERROR_MESSAGE_MAX = 500;

/** 旧 → 新；超过上限从头部丢最旧，并累加 dropped */
const recentErrors = [];
let recentErrorsDropped = 0;

/** 截断到 500 字符（含「已重试」后缀），顺带挡掉可能混进来的正文/图片 */
function formatErrorMessage(text, retries) {
    const suffix = retries > 0 ? `（已重试 ${retries} 次）` : "";
    const room = Math.max(0, RECENT_ERROR_MESSAGE_MAX - suffix.length);
    return String(text == null ? "" : text).slice(0, room) + suffix;
}

/** 唯一的记账入口：所有失败落点都调这里，避免漏记或双记 */
function recordError({ status, code, message, model, key, durationMs, requestId, retries } = {}) {
    const entry = {
        at: new Date(now()).toISOString(),
        status: Number.isFinite(Number(status)) ? Number(status) : 500,
        code: String(code || "internal_error"),
        message: formatErrorMessage(message, Number(retries) || 0)
    };
    if (model) entry.model = String(model);
    if (key) entry.key = maskKey(key);
    if (Number.isFinite(Number(durationMs))) entry.durationMs = Math.max(0, Math.round(Number(durationMs)));
    if (requestId) entry.requestId = String(requestId);
    if (entry.key) noteFailure(entry.key);
    recentErrors.push(entry);
    while (recentErrors.length > RECENT_ERROR_LIMIT) {
        recentErrors.shift();
        recentErrorsDropped += 1;
    }
    return entry;
}

/** 把一次失败交给调用方的同时落一条：顶层 catch 与两条流式 catch 共用 */
function recordFailure(error, context, fallback) {
    const ctx = context || {};
    const base = fallback || {};
    recordError({
        status: (error && error.status) || base.status || 502,
        code: (error && error.code) || base.code || "internal_error",
        message: (error && error.message) || base.message || "生成失败",
        model: ctx.model,
        key: ctx.apiKey,
        durationMs: now() - (ctx.startedAt || now()),
        requestId: ctx.requestId,
        retries: ctx.retries
    });
}

/** 每个 HTTP 请求一份错误上下文：顶层 catch 靠它补 model / key / 耗时 / requestId */
function requestErrorContext(res) {
    if (!res.pgErrorContext) {
        res.pgErrorContext = { startedAt: now(), apiKey: "", model: "", requestId: "", retries: 0 };
    }
    return res.pgErrorContext;
}

/* ═══════════════════ 按 Key 的用量统计（进程内，重启清空） ═══════════════════
 * 只累计数字与模型名计数：不存 prompt 正文、不存完整 Key、不写盘。
 */

const USAGE_MODEL_LIMIT = 20;
const usageByKey = new Map();
const usageStartedAt = new Date().toISOString();

function usageBucket(keyHint) {
    let bucket = usageByKey.get(keyHint);
    if (!bucket) {
        bucket = {
            key: keyHint,
            requests: 0,
            streams: 0,
            failures: 0,
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            cachedTokens: 0,
            firstAt: new Date(now()).toISOString(),
            lastAt: "",
            models: {}
        };
        usageByKey.set(keyHint, bucket);
    }
    return bucket;
}

/** 请求入口记一笔；模型名只留计数，超过 20 个就丢最少用的 */
function noteRequest(apiKey, model, stream) {
    const bucket = usageBucket(maskKey(apiKey));
    bucket.requests += 1;
    if (stream) bucket.streams += 1;
    bucket.lastAt = new Date(now()).toISOString();
    const name = String(model || "?");
    bucket.models[name] = (bucket.models[name] || 0) + 1;
    const names = Object.keys(bucket.models);
    if (names.length > USAGE_MODEL_LIMIT) {
        names.sort((a, b) => bucket.models[a] - bucket.models[b]);
        for (const stale of names.slice(0, names.length - USAGE_MODEL_LIMIT)) delete bucket.models[stale];
    }
}

/** token 用量：输入 / 输出（含推理）/ 推理 / 缓存命中 */
function noteUsage(apiKey, usage) {
    if (!usage) return;
    const bucket = usageBucket(maskKey(apiKey));
    bucket.promptTokens += Number(usage.inputTokens) || 0;
    bucket.completionTokens += Number(usage.outputTokens) || 0;
    bucket.reasoningTokens += Number(usage.reasoningTokens) || 0;
    bucket.cachedTokens += Number(usage.cachedTokens) || 0;
}

/** 失败只计数（明细在 /admin/errors） */
function noteFailure(keyHint) {
    usageBucket(keyHint).failures += 1;
}

function usageFeed() {
    const keys = [...usageByKey.values()].map((bucket) => ({ ...bucket, models: { ...bucket.models } }));
    keys.sort((a, b) => b.promptTokens + b.completionTokens - (a.promptTokens + a.completionTokens));
    const totals = { requests: 0, streams: 0, failures: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 };
    for (const bucket of keys) {
        for (const field of Object.keys(totals)) totals[field] += bucket[field];
    }
    return { since: usageStartedAt, keys, totals };
}

/** limit 解析失败 → 默认 200；越界夹到 1..200，不报错 */
function clampErrorLimit(value) {
    const n = Number.parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(n)) return RECENT_ERROR_LIMIT;
    return Math.min(RECENT_ERROR_LIMIT, Math.max(1, n));
}

/** 新 → 旧，最多 limit 条 */
function recentErrorFeed(limit) {
    const size = clampErrorLimit(limit);
    return {
        limit: size,
        dropped: recentErrorsDropped,
        items: recentErrors.slice(-size).reverse()
    };
}

/* ═══════════════════════ WebSocket 服务端实现 ═══════════════════════
 * 仅实现执行器协议需要的能力：文本帧收发、分片重组、ping/pong、close。
 * 大消息（响应体）可能到几十 MB，因此不做 64KB 分片限制。
 */

const WS_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class WebSocketConnection {
    constructor(socket, head) {
        this.socket = socket;
        this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
        this.closed = false;
        this.lastPongAt = Date.now();
        this.closeCode = 0;
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.fragmentBytes = 0;
        this.onmessage = null;
        this.onclose = null;
        this.remoteAddress = socket.remoteAddress || "";
        socket.setNoDelay(true);
        socket.setTimeout(0);
        socket.on("data", (chunk) => this.feed(chunk));
        socket.on("error", () => this.terminate());
        socket.on("close", () => this.finish(1006, "socket closed"));
    }

    feed(chunk) {
        if (this.closed) return;
        this.buffer = this.buffer.length ? Buffer.concat([ this.buffer, chunk ]) : chunk;
        try {
            this.parseFrames();
        } catch (error) {
            log("websocket 解析失败：", error && error.message);
            this.close(1002, "protocol error");
        }
    }

    parseFrames() {
        for (;;) {
            if (this.buffer.length < 2) return;
            const b0 = this.buffer[0];
            const b1 = this.buffer[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let length = b1 & 0x7f;
            let offset = 2;
            if (length === 126) {
                if (this.buffer.length < 4) return;
                length = this.buffer.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (this.buffer.length < 10) return;
                const high = this.buffer.readUInt32BE(2);
                const low = this.buffer.readUInt32BE(6);
                length = high * 2 ** 32 + low;
                offset = 10;
            }
            if (length > WS_MAX_MESSAGE_BYTES) {
                this.close(1009, "message too big");
                return;
            }
            let mask = null;
            if (masked) {
                if (this.buffer.length < offset + 4) return;
                mask = this.buffer.subarray(offset, offset + 4);
                offset += 4;
            }
            if (this.buffer.length < offset + length) return;
            const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
            if (mask) {
                for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
            }
            this.buffer = this.buffer.subarray(offset + length);

            if (opcode === 0x8) {
                const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
                const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
                this.sendFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
                this.finish(code, reason);
                return;
            }
            if (opcode === 0x9) {
                this.sendFrame(0xa, payload);
                continue;
            }
            if (opcode === 0xa) { this.lastPongAt = Date.now(); continue; }
            if (opcode === 0x0) {
                if (!this.fragmentOpcode) {
                    this.close(1002, "unexpected continuation");
                    return;
                }
                this.fragmentBytes += payload.length;
                if (this.fragmentBytes > WS_MAX_MESSAGE_BYTES) {
                    this.close(1009, "message too big");
                    return;
                }
                this.fragments.push(payload);
                if (fin) {
                    const full = Buffer.concat(this.fragments);
                    const op = this.fragmentOpcode;
                    this.fragments = [];
                    this.fragmentOpcode = 0;
                    this.fragmentBytes = 0;
                    this.dispatch(op, full);
                }
                continue;
            }
            if (opcode === 0x1 || opcode === 0x2) {
                if (fin) {
                    this.dispatch(opcode, payload);
                } else {
                    this.fragmentOpcode = opcode;
                    this.fragments = [ payload ];
                    this.fragmentBytes = payload.length;
                }
                continue;
            }
            this.close(1002, `unknown opcode ${opcode}`);
            return;
        }
    }

    dispatch(opcode, payload) {
        if (this.closed) return;
        const text = opcode === 0x2 ? payload.toString("utf8") : payload.toString("utf8");
        if (this.onmessage) this.onmessage(text);
    }

    sendFrame(opcode, payload) {
        if (this.closed || this.socket.destroyed) return;
        const length = payload.length;
        let header;
        if (length < 126) {
            header = Buffer.from([ 0x80 | opcode, length ]);
        } else if (length < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x80 | opcode;
            header[1] = 126;
            header.writeUInt16BE(length, 2);
        } else {
            header = Buffer.alloc(10);
            header[0] = 0x80 | opcode;
            header[1] = 127;
            header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
            header.writeUInt32BE(length >>> 0, 6);
        }
        try {
            this.socket.write(Buffer.concat([ header, payload ]));
        } catch (_) {
            this.terminate();
        }
    }

    sendText(text) {
        if (this.closed) return false;
        this.sendFrame(0x1, Buffer.from(text, "utf8"));
        return true;
    }

    ping() {
        this.sendFrame(0x9, Buffer.alloc(0));
    }

    close(code, reason) {
        if (this.closed) return;
        let payload = Buffer.alloc(0);
        if (code) {
            const reasonBuf = Buffer.from(String(reason || "").slice(0, 123), "utf8");
            payload = Buffer.alloc(2 + reasonBuf.length);
            payload.writeUInt16BE(code, 0);
            reasonBuf.copy(payload, 2);
        }
        this.sendFrame(0x8, payload);
        this.finish(code || 1000, String(reason || ""));
        try { this.socket.end(); } catch (_) {}
        setTimeout(() => this.terminate(), 2000).unref?.();
    }

    terminate() {
        try { this.socket.destroy(); } catch (_) {}
        this.finish(1006, "terminated");
    }

    finish(code, reason) {
        if (this.rawClosed) return;
        this.rawClosed = true;
        this.closed = true;
        this.closeCode = code;
        if (this.onclose) this.onclose(code, reason);
    }
}

function acceptWebSocket(req, socket, head, onOpen) {
    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    if (upgrade !== "websocket" || !key || req.headers["sec-websocket-version"] !== "13") {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    const accept = crypto
        .createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
    socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const connection = new WebSocketConnection(socket, head);
    onOpen(connection);
}

/* ═══════════════════════════ 执行器注册表 ═══════════════════════════ */

/** apiKey → Executor[]：同一个 Key 允许多条执行器连接并存 */
const executors = new Map();
/** requestId → PendingRequest */
const pendingRequests = new Map();
/** apiKey → 正在处理的请求数 */
const pendingCount = new Map();

class Executor {
    constructor(connection, info) {
        this.connection = connection;
        this.apiKey = info.apiKey;
        this.clientVersion = info.clientVersion;
        this.kind = info.kind;
        this.remoteAddress = info.remoteAddress;
        this.connectedAt = now();
        this.lastSeenAt = now();
        this.requestsServed = 0;
        this.requestsFailed = 0;
        this.accounts = null;
    }

    send(payload) {
        return this.connection.sendText(JSON.stringify(payload));
    }

    close(code, reason) {
        this.connection.close(code, reason);
    }

    describe() {
        return {
            apiKey: maskKey(this.apiKey),
            clientVersion: this.clientVersion,
            kind: this.kind,
            connectedAt: this.connectedAt,
            connectedSeconds: Math.round((now() - this.connectedAt) / 1000),
            requestsServed: this.requestsServed,
            requestsFailed: this.requestsFailed,
            accounts: this.accounts
        };
    }
}

/* 并存模式下同一个 Key 可能挂着多条连接（多个标签页、重连前后的新旧两条）。
 * 注册表按列表用：新连接只追加，不再顶掉旧连接。 */
function executorsOf(apiKey) {
    const list = executors.get(apiKey);
    return Array.isArray(list) ? list : [];
}

function addExecutor(executor) {
    const list = executorsOf(executor.apiKey);
    list.push(executor);
    executors.set(executor.apiKey, list);
}

function removeExecutor(executor) {
    const list = executorsOf(executor.apiKey);
    const index = list.indexOf(executor);
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) executors.delete(executor.apiKey);
    dropModelReport(executor);
    return true;
}

function liveExecutors(apiKey) {
    return executorsOf(apiKey).filter((executor) => !executor.connection.closed);
}

function allExecutors() {
    const out = [];
    for (const list of executors.values()) out.push(...list);
    return out;
}

/** 挑一条活着的连接：在跑的请求最少的优先，并列时取最早接入的 */
function pickExecutor(apiKey) {
    const live = liveExecutors(apiKey);
    if (live.length === 0) return null;
    const load = new Map();
    for (const request of pendingRequests.values()) {
        if (request.executor) load.set(request.executor, (load.get(request.executor) || 0) + 1);
    }
    let best = live[0];
    for (const candidate of live) {
        const candidateLoad = load.get(candidate) || 0;
        const bestLoad = load.get(best) || 0;
        const earlier = candidate.connectedAt < best.connectedAt;
        if (candidateLoad < bestLoad || (candidateLoad === bestLoad && earlier)) best = candidate;
    }
    return best;
}

/* 账号池的封禁表，键是 key×model —— 同一个账号 4h 的日额度空了，4a 往往还能用，所以不能整号封。 */
const poolBlocks = new Map();
let poolStateTimer = null;
let poolStateWarned = false;
// 换号交接：执行器在切之前/切不动的时候回一句，服务端不用干等 ACCOUNT_SWITCH_WAIT_MS。
const accountSwitchNotes = new Map();

function poolBlockKey(apiKey, model) {
    return String(apiKey) + "|" + normalizeModelName(model);
}

function poolBlockOf(apiKey, model) {
    const key = poolBlockKey(apiKey, model);
    const entry = poolBlocks.get(key);
    if (!entry) return null;
    if (entry.until <= now()) {
        poolBlocks.delete(key);
        schedulePoolStateSave();
        return null;
    }
    return entry;
}

/** 上游 429 里的「多久后再试」：retryDelay:"3600s" / retry in 41m13s / after 30 seconds */
function parseRetryHintMs(raw) {
    const text = String(raw || "");
    if (!text) return 0;
    let hit = text.match(/retry_?delay"?\s*[:=]\s*"?\s*(\d+(?:\.\d+)?)\s*s/i);
    if (hit) return Math.ceil(Number(hit[1]) * 1000);
    hit = text.match(/retry in\s+(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+(?:\.\d+)?)m)?\s*(?:(\d+(?:\.\d+)?)s)?/i);
    if (hit && (hit[1] || hit[2] || hit[3])) {
        return Math.ceil((Number(hit[1] || 0) * 3600 + Number(hit[2] || 0) * 60 + Number(hit[3] || 0)) * 1000);
    }
    hit = text.match(/after\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s)\b/i);
    if (hit) return Math.ceil(Number(hit[1]) * 1000);
    return 0;
}

/** Google 的每日额度按太平洋时间零点重置：算到下一个太平洋零点还有多久 */
function nextPacificMidnightMs() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    }).formatToParts(new Date(now()));
    const at = (type, fallback) => {
        const part = parts.find((item) => item.type === type);
        return part ? Number(part.value) : fallback;
    };
    const hour = at("hour", 0) % 24;
    const minute = at("minute", 0);
    const second = at("second", 0);
    return ((24 - hour) * 3600 - minute * 60 - second) * 1000 + 1000;
}

/** 额度类封禁时长：优先听上游的 retry 提示，没有就记到太平洋次日零点，夹在 1 分钟到 24 小时之间 */
function quotaBlockMs(raw) {
    const ms = parseRetryHintMs(raw) || nextPacificMidnightMs();
    return Math.min(24 * 3600 * 1000, Math.max(60 * 1000, ms));
}

function blockPoolMember(apiKey, model, kind, reason, msOverride) {
    if (kind === "busy") return;
    const custom = Number(msOverride);
    const ms = custom > 0 ? custom
        : kind === "minute" ? POOL_MINUTE_COOLDOWN_MS
        : kind === "auth" ? POOL_AUTH_COOLDOWN_MS
        : kind === "transient" ? POOL_TRANSIENT_COOLDOWN_MS
        : POOL_QUOTA_COOLDOWN_MS;
    const key = poolBlockKey(apiKey, model);
    const from = now();
    const until = from + Math.max(1000, ms);
    const prev = poolBlocks.get(key);
    const kept = prev && prev.until > until ? prev.until : until;
    poolBlocks.set(key, {
        until: kept,
        kind,
        reason: String(reason || "").slice(0, 160),
        at: from
    });
    log("账号封禁 key=" + maskKey(apiKey) + " model=" + normalizeModelName(model) + " 原因=" + kind
        + " 恢复=" + new Date(kept).toISOString().slice(11, 19) + "Z 时长=" + Math.round((kept - from) / 1000) + "s "
        + String(reason || "").slice(0, 80));
    schedulePoolStateSave();
}

/* 落盘只写「key 哈希|模型」：密钥本身不落到磁盘上。 */
function poolBlockFileKey(apiKey, model) {
    return crypto.createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 16) + "|" + normalizeModelName(model);
}

function poolStateBlocks() {
    const stamp = now();
    const out = {};
    for (const [key, entry] of poolBlocks) {
        if (!entry || !(Number(entry.until) > stamp)) continue;
        const split = key.indexOf("|");
        if (split <= 0) continue;
        out[poolBlockFileKey(key.slice(0, split), key.slice(split + 1))] = {
            until: Number(entry.until), kind: String(entry.kind || ""), reason: String(entry.reason || ""), at: Number(entry.at) || stamp
        };
    }
    return out;
}

function savePoolState() {
    if (!POOL_STATE_PATH) return false;
    try {
        const body = JSON.stringify({ savedAt: now(), blocks: poolStateBlocks() });
        fs.writeFileSync(POOL_STATE_PATH + ".tmp", body);
        fs.renameSync(POOL_STATE_PATH + ".tmp", POOL_STATE_PATH);
        return true;
    } catch (error) {
        if (!poolStateWarned) {
            poolStateWarned = true;
            log("封禁表落盘失败（之后不再提示）：" + ((error && error.message) || error));
        }
        return false;
    }
}

function schedulePoolStateSave() {
    if (!POOL_STATE_PATH || poolStateTimer) return;
    poolStateTimer = setTimeout(() => {
        poolStateTimer = null;
        savePoolState();
    }, 500);
    if (typeof poolStateTimer.unref === "function") poolStateTimer.unref();
}

/** 启动时把还没到期的封禁读回来；认不出 key 的（换了 API_KEYS）直接丢 */
function loadPoolState() {
    if (!POOL_STATE_PATH) return 0;
    let text = "";
    try {
        text = fs.readFileSync(POOL_STATE_PATH, "utf8");
    } catch (error) {
        if (error && error.code !== "ENOENT") log("封禁表读取失败：" + error.message);
        return 0;
    }
    let data = null;
    try {
        data = JSON.parse(text);
    } catch (error) {
        log("封禁表文件已损坏，忽略：" + POOL_STATE_PATH);
        return 0;
    }
    const blocks = data && typeof data.blocks === "object" && data.blocks ? data.blocks : {};
    const byHash = new Map();
    for (const key of config.apiKeys) {
        byHash.set(crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 16), key);
    }
    const stamp = now();
    let loaded = 0;
    for (const fileKey of Object.keys(blocks)) {
        const split = fileKey.indexOf("|");
        if (split <= 0) continue;
        const apiKey = byHash.get(fileKey.slice(0, split));
        if (!apiKey) continue;
        const entry = blocks[fileKey];
        if (!entry || !(Number(entry.until) > stamp)) continue;
        poolBlocks.set(poolBlockKey(apiKey, fileKey.slice(split + 1)), {
            until: Number(entry.until),
            kind: String(entry.kind || "quota"),
            reason: String(entry.reason || ""),
            at: Number(entry.at) || stamp
        });
        loaded += 1;
    }
    log("封禁表已恢复 " + loaded + " 条冷却记录（" + POOL_STATE_PATH + "）");
    return loaded;
}

function poolSnapshot() {
    const stamp = now();
    const members = [];
    for (const executor of allExecutors()) {
        if (executor.connection.closed) continue;
        const blocks = [];
        for (const [key, entry] of poolBlocks) {
            if (entry.until <= stamp) continue;
            const split = key.indexOf("|");
            if (key.slice(0, split) !== executor.apiKey) continue;
            blocks.push({ model: key.slice(split + 1), kind: entry.kind, secondsLeft: Math.round((entry.until - stamp) / 1000) });
        }
        members.push({ apiKey: maskKey(executor.apiKey), blocks });
    }
    return { enabled: POOL_ENABLED, maxAttempts: POOL_MAX_ATTEMPTS, members };
}

/** 池内挑连接：先排除被封的 key×model，再按 key 聚合负载（在跑 + 排队）取最轻的 */
// 一把 key 只服务它自己的页面：绝不把这条请求派给别的 key 的执行器。
function pickPoolExecutor(apiKey, model, excludeKeys) {
    const candidates = allExecutors().filter((executor) => {
        if (executor.connection.closed) return false;
        if (!keyAllowed(executor.apiKey)) return false;
        if (apiKey && executor.apiKey !== apiKey) return false;
        if (excludeKeys && excludeKeys.has(executor.apiKey)) return false;
        return true;
    });
    if (candidates.length === 0) return null;
    const free = candidates.filter((executor) => !poolBlockOf(executor.apiKey, model));
    // 全被封时退回「最早恢复」的那批，宁可试一次也别直接 429。
    const pool = free.length ? free : candidates;
    if (!free.length) log("池内账号都在冷却，退回冷却中最轻的一个 model=" + normalizeModelName(model));
    const load = new Map();
    for (const request of pendingRequests.values()) {
        if (!request.executor) continue;
        const key = request.executor.apiKey;
        load.set(key, (load.get(key) || 0) + 1);
    }
    const loadOf = (apiKey) => (load.get(apiKey) || 0) + (executorQueueDepth.get(apiKey) || 0);
    let best = pool[0];
    for (const candidate of pool) {
        const candidateLoad = loadOf(candidate.apiKey);
        const bestLoad = loadOf(best.apiKey);
        if (candidateLoad < bestLoad) { best = candidate; continue; }
        if (candidateLoad > bestLoad) continue;
        // 负载相同就挑「累计服务次数少」的账号，把两边的额度一起用起来。
        const candidateServed = Number(candidate.requestsServed) || 0;
        const bestServed = Number(best.requestsServed) || 0;
        if (candidateServed < bestServed) { best = candidate; continue; }
        if (candidateServed === bestServed && candidate.connectedAt < best.connectedAt) best = candidate;
    }
    return best;
}

/** 上游失败归类：额度类要换号，限速类短冷却，权限类短冷却 */
function poolFailureOf(response) {
    if (!response) return null;
    const status = Number(response.status) || 0;
    if (status < 400) return null;
    const raw = String(response.raw || "");
    // 只有额度类 429 值得换号：每分钟限速等它 60 秒就够了，换号要整页跳转十几秒。
    if (status === 429) {
        const minute = /per\s*minute|per-minute/i.test(raw);
        return minute
            ? { kind: "minute", reason: "每分钟限速", switchable: false }
            : { kind: "quota", reason: "额度耗尽", switchable: true };
    }
    // 其余错误换号也没用（权限、没这个模型、上游抖动），记一下冷却就直接把真实错误回给客户端。
    if (status === 401) return { kind: "auth", reason: "上游 401", switchable: false };
    if (status === 403) return { kind: "auth", reason: /permission/i.test(raw) ? "账号无该模型权限" : "上游 403", switchable: false };
    if (status === 404 && /not found/i.test(raw)) return { kind: "auth", reason: "该账号没有这个模型", switchable: false };
    if (status === 503) return { kind: "busy", reason: "模型繁忙", switchable: false };
    if (status === 502) return { kind: "transient", reason: "上游 502", switchable: false };
    return null;
}

/** 页面报上来的 Google 账号下标（0..5）；不是数组就当未知，退回老行为 */
function sanitizeAccounts(list) {
    if (!Array.isArray(list)) return null;
    const clean = list.filter((n) => Number.isInteger(n) && n >= 0 && n <= 5);
    if (!clean.length) return null;
    return Array.from(new Set(clean)).sort((a, b) => a - b);
}

/** 除了 excludeKeys，这把 key 自己还有没有在线的执行器可换（别的 key 一律不算） */
function poolHasCandidate(apiKey, model, excludeKeys) {
    const excluded = excludeKeys && typeof excludeKeys.has === "function" ? excludeKeys : new Set();
    return allExecutors().some((executor) => !executor.connection.closed && keyAllowed(executor.apiKey)
        && (!apiKey || executor.apiKey === apiKey) && !excluded.has(executor.apiKey));
}

/** 一把 key = 一个页面：换号就是让这个页面切到本浏览器里的另一个 Google 账号 */
const ACCOUNT_SWITCH_WAIT_MS = Number(process.env.ACCOUNT_SWITCH_WAIT_MS || 45000);

function executorOfKey(apiKey) {
    const list = allExecutors().filter((executor) => !executor.connection.closed && executor.apiKey === apiKey);
    if (!list.length) return null;
    list.sort((a, b) => (Number(b.connectedAt) || 0) - (Number(a.connectedAt) || 0));
    return list[0];
}

/** 通知这把 key 的页面换 Google 账号，并等它重新连回来（成功返回 true） */
async function switchAccountFor(apiKey, model, failure) {
    if (!POOL_ENABLED) return false;
    const executor = executorOfKey(apiKey);
    if (!executor) return false;
    // 页面已经报过「本浏览器只有 1 个 Google 账号」：换过去也没号可用，别白等那几十秒。
    if (Array.isArray(executor.accounts) && executor.accounts.length < 2) {
        log("只登了 1 个账号，跳过换号 key=" + maskKey(apiKey) + " model=" + normalizeModelName(model));
        return false;
    }
    const since = now();
    try {
        executor.send({ type: "switch-account", reason: (failure && failure.reason) || "" });
    } catch (_) {
        return false;
    }
    log("通知执行器换号 key=" + maskKey(apiKey) + " model=" + normalizeModelName(model) + " 原因=" + ((failure && failure.reason) || "-"));
    const deadline = since + ACCOUNT_SWITCH_WAIT_MS;
    while (now() < deadline) {
        const note = accountSwitchNotes.get(apiKey);
        if (note && note.at >= since && note.ok === false) {
            log("执行器没有可换的账号 key=" + maskKey(apiKey) + " 原因=" + (note.reason || "-"));
            return false;
        }
        const back = allExecutors().some((executor2) => !executor2.connection.closed
            && executor2.apiKey === apiKey && (Number(executor2.connectedAt) || 0) > since);
        if (back) {
            log("换号后执行器已重连 key=" + maskKey(apiKey) + " 用时=" + (now() - since) + "ms");
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    log("通知换号后执行器没有回来 key=" + maskKey(apiKey) + " 等待=" + ACCOUNT_SWITCH_WAIT_MS + "ms");
    return false;
}

/** 执行器把上游 4xx/5xx 当错误帧抛回来（settle ok:false → promise 拒绝），折成伪响应交给 poolFailureOf */
function poolFailureResponseOf(error) {
    const status = Number(error && error.status) || 0;
    if (!status) return null;
    const detail = error.detail && typeof error.detail === "object" ? error.detail : {};
    return { status, raw: String(detail.body || error.message || "") };
}

/* 后台「请求」页的数据源：只留元信息，不留正文 / 图片 / 完整 Key。 */
const RECENT_REQUEST_LIMIT = 200;
const recentRequests = [];
let recentRequestsDropped = 0;
let totalServed = 0;
let totalFailed = 0;

function recordRequest(entry) {
    if (entry.ok) totalServed += 1; else totalFailed += 1;
    recentRequests.push(entry);
    while (recentRequests.length > RECENT_REQUEST_LIMIT) {
        recentRequests.shift();
        recentRequestsDropped += 1;
    }
    return entry;
}

// 生成耗时短于这个值就没法算速度（WAA 会让正文在最后一次性到达，跨度接近 0）。
const REQUEST_TPS_MIN_MS = 200;

/** 请求落环之后补输出量：首字、生成耗时、TPS 都由 createdAt / ms / 首块时间推出来。 */
function annotateRequest(request, extra) {
    const record = request && request.record;
    if (!record) return;
    const chars = Math.max(0, Math.round(Number(extra && extra.chars) || 0));
    const tokens = Math.max(0, Math.round(Number(extra && extra.tokens) || 0));
    const firstTextAt = Number(extra && extra.firstTextAt) || 0;
    const total = Math.max(0, Number(record.ms) || 0);
    record.chars = chars;
    record.tokens = tokens;
    record.salvage = String((extra && extra.salvage) || "");
    // 首字：拿到第一段正文的时刻；拿不到（整包返回）就退回整条请求的耗时。
    const ttft = firstTextAt > 0 ? Math.max(0, Math.round(firstTextAt - request.createdAt)) : total;
    record.ttftMs = Math.min(ttft, total);
    record.genMs = Math.max(0, total - record.ttftMs);
    const span = record.genMs >= REQUEST_TPS_MIN_MS ? record.genMs : total;
    record.tps = tokens > 0 && span >= REQUEST_TPS_MIN_MS
        ? Math.round((tokens / (span / 1000)) * 10) / 10
        : 0;
}

/** 汇总桶：平均首字 / 平均生成耗时 / 平均 TPS 只统计成功且带 tokens 的请求。 */
function requestStatBucket(rows) {
    const bucket = { count: 0, okCount: 0, failed: 0, salvaged: 0, avgTtftMs: 0, avgGenMs: 0, avgMs: 0, avgTps: 0, tokens: 0, chars: 0 };
    let ttftSum = 0;
    let ttftN = 0;
    let genSum = 0;
    let genN = 0;
    let msSum = 0;
    let tpsSum = 0;
    let tpsN = 0;
    for (const row of rows) {
        bucket.count += 1;
        const ms = Math.max(0, Number(row.ms) || 0);
        msSum += ms;
        bucket.tokens += Math.max(0, Number(row.tokens) || 0);
        bucket.chars += Math.max(0, Number(row.chars) || 0);
        if (row.salvage) bucket.salvaged += 1;
        if (!row.ok) {
            bucket.failed += 1;
            continue;
        }
        bucket.okCount += 1;
        if (Number.isFinite(Number(row.ttftMs)) && row.ttftMs !== undefined && row.ttftMs !== null) {
            ttftSum += Math.max(0, Number(row.ttftMs));
            ttftN += 1;
        }
        if (row.genMs !== undefined && row.genMs !== null && Number.isFinite(Number(row.genMs))) {
            genSum += Math.max(0, Number(row.genMs));
            genN += 1;
        }
        if (Number(row.tps) > 0) {
            tpsSum += Number(row.tps);
            tpsN += 1;
        }
    }
    bucket.avgTtftMs = ttftN ? Math.round(ttftSum / ttftN) : 0;
    bucket.avgGenMs = genN ? Math.round(genSum / genN) : 0;
    bucket.avgMs = bucket.count ? Math.round(msSum / bucket.count) : 0;
    bucket.avgTps = tpsN ? Math.round((tpsSum / tpsN) * 10) / 10 : 0;
    return bucket;
}

/** 请求页统计：整体一份，再按模型各一份（按条数降序）。 */
function requestStats(rows) {
    const overall = requestStatBucket(rows);
    const perModel = new Map();
    for (const row of rows) {
        const key = String(row.model || "-") || "-";
        let list = perModel.get(key);
        if (!list) {
            list = [];
            perModel.set(key, list);
        }
        list.push(row);
    }
    const byModel = [...perModel.entries()]
        .map(([model, list]) => Object.assign({ model }, requestStatBucket(list)))
        .sort((a, b) => b.count - a.count);
    return { window: rows.length, overall, byModel };
}

class PendingRequest {
    constructor({ requestId, apiKey, executor, stream, timeoutMs, model }) {
        this.model = model ? String(model) : "";
        this.requestId = requestId;
        this.apiKey = apiKey;
        this.executor = executor;
        this.stream = stream;
        this.raw = "";
        this.chunks = 0;
        this.finished = false;
        this.onChunk = null;
        this.createdAt = now();
        this.firstChunkAt = 0;
        this.lastChunkAt = 0;
        // settle 之后用来回填输出量（首字 / 生成耗时 / TPS）。
        this.record = null;
        this.promise = new Promise((resolve, reject) => {
            this._resolve = resolve;
            this._reject = reject;
        });
        this.timeoutMs = timeoutMs > 0 ? timeoutMs : config.requestTimeoutMs;
        // 超时按「多久没动静」算，不按总时长算：流式回复一直在出字，就不该被总时长掐断。
        this.armTimer = () => {
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                if (this.finished) return;
                try { this.executor.send({ type: "cancel", requestId: this.requestId }); } catch (_) {}
                this.settle({
                    ok: false,
                    status: 504,
                    error: {
                        code: "executor_timeout",
                        message: "执行器超时未返回结果"
                    }
                });
            }, this.timeoutMs);
            this.timer.unref?.();
        };
        this.armTimer();
    }

    addChunk(text) {
        if (this.finished) return;
        this.armTimer();
        const at = now();
        if (!this.firstChunkAt) this.firstChunkAt = at;
        this.lastChunkAt = at;
        this.chunks += 1;
        this.raw += text;
        if (this.onChunk) {
            try { this.onChunk(text); } catch (error) { log("chunk 回调异常：", error && error.message); }
        }
    }

    settle(result) {
        if (this.finished) return;
        this.finished = true;
        clearTimeout(this.timer);
        pendingRequests.delete(this.requestId);
        const count = Math.max(0, (pendingCount.get(this.apiKey) || 1) - 1);
        if (count) pendingCount.set(this.apiKey, count); else pendingCount.delete(this.apiKey);
        this.record = recordRequest({
            at: new Date(this.createdAt).toISOString(),
            key: maskKey(this.apiKey),
            model: this.model,
            stream: Boolean(this.stream),
            ok: Boolean(result.ok),
            status: Number(result.status) || (result.ok ? 200 : 502),
            code: result.ok ? "" : String((result.error && result.error.code) || ""),
            ms: Math.max(0, Math.round(now() - this.createdAt)),
            bytes: this.raw ? this.raw.length : 0,
            chunks: this.chunks,
            waitMs: this.firstChunkAt ? Math.max(0, this.firstChunkAt - this.createdAt) : 0,
            salvage: ""
        });
        if (result.ok) {
            this.executor.requestsServed += 1;
            this._resolve(result);
        } else {
            this.executor.requestsFailed += 1;
            this._reject(Object.assign(httpError(result.status || 502, result.error?.code, result.error?.message), {
                detail: result.error || {}
            }));
        }
    }
}

/* ═══════════════════════════ WAA 直连上游 ═══════════════════════════
 * UPSTREAM=waa 时不再经过浏览器执行器：Cookie 从 data/waa-cookies.json 读，
 * waa-signer（SpiderMonkey 的 BotGuard VM）现签 proof，再由这边直连 Google 发 GenerateContent。
 * 请求在出口处伪装成执行器请求（同样的 settle 形态），所以池、封禁、流式切片都不用改。
 *   wire[1] 原样作为 wireContents 交给签名器算 digest，签名器返回 proof 与配套请求头。
 */

const WAA_MODE = String(process.env.UPSTREAM || "page").trim().toLowerCase() === "waa";
const WAA_SIGNER_PATH = (process.env.WAA_SIGNER_PATH || "/app/waa-signer/waa-signer").trim();
const WAA_COOKIES_PATH = (process.env.WAA_COOKIES_PATH || "").trim();
const WAA_MODELS_PATH = (process.env.WAA_MODELS_PATH || "").trim();
const WAA_PROXY = (process.env.WAA_PROXY || "").trim();
const WAA_AUTH_USER = (process.env.WAA_AUTH_USER || "0").trim();
const WAA_TIER = (process.env.WAA_TIER || "TIER1").trim();
const WAA_MINT_TIMEOUT_MS = toInt(process.env.WAA_MINT_TIMEOUT_MS, 45000);
// 签名器内部 Worker 最长 6 小时回收，这边提前一点重建，免得撞上冷启动。
const WAA_WORKER_AGE_MS = toInt(process.env.WAA_WORKER_AGE_MS, 5 * 3600 * 1000);
const WAA_UPSTREAM_ORIGIN = "https://aistudio.google.com";
const WAA_GENERATE_URL = "https://alkalimakersuite-pa.clients6.google.com"
    + "/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent";

// 多个 Google 账号：每个号一份 Cookie，请求按顺序挑可用的号；额度/权限被拒就临时跳过它换下一个。
const WAA_ACCOUNTS_PATH = (process.env.WAA_ACCOUNTS_PATH || (WAA_COOKIES_PATH ? path.join(path.dirname(WAA_COOKIES_PATH), "waa-accounts.json") : "")).trim();
const WAA_INBOX_PATH = (process.env.WAA_INBOX_PATH || (WAA_COOKIES_PATH ? path.join(path.dirname(WAA_COOKIES_PATH), "waa-inbox.json") : "")).trim();
// 浏览器那份登录态在宿主上每 5 分钟导出一份到 inbox，relay 自动并进公共池，不用人手点导入。
const WAA_INBOX_SYNC_MS = Math.max(60000, toInt(process.env.WAA_INBOX_SYNC_MS, 5 * 60 * 1000));
// 快照太旧就别再往池里塞：浏览器多半关了或者采集挂了，塞进来只会是个很快就死的号。
const WAA_INBOX_MAX_AGE_MS = Math.max(60000, toInt(process.env.WAA_INBOX_MAX_AGE_MS, 30 * 60 * 1000));
// 一个浏览器 profile 只能对应一个号：宿主挂第二台 Chrome 时，各自写 waa-inbox.json / waa-inbox-2.json。
const WAA_INBOX_DIR = WAA_INBOX_PATH ? path.dirname(WAA_INBOX_PATH) : "";
const WAA_INBOX_FILE_RE = /^waa-inbox(?:-(\d+))?\.json$/;
const WAA_AUTH_BLOCK_MS = Math.max(10000, toInt(process.env.WAA_AUTH_BLOCK_MS, 10 * 60 * 1000));
const WAA_QUOTA_BLOCK_MS = Math.max(60000, toInt(process.env.WAA_QUOTA_BLOCK_MS, 60 * 60 * 1000));
const WAA_MAX_ACCOUNT_TRIES = Math.max(1, toInt(process.env.WAA_MAX_ACCOUNT_TRIES, 3));

// 当前生效账号的 Cookie 快照，healthz 与老调用点都读它。
let waaCookies = { header: "", count: 0, loadedAt: 0 };
const waaAccounts = { list: [], activeId: "", activeByOwner: {} };
const waaAccountBlocks = new Map(); // id -> Map(scope "*" 或模型名 -> { until, kind })
const waaAccountStats = new Map();  // id -> { served, failed, lastError, lastErrorAt }

function waaAccountCookies(account) {
    const list = Array.isArray(account && account.cookies) ? account.cookies : [];
    return list.filter((item) => item && item.name && item.value);
}
function waaCookieHeaderOf(account) {
    return waaAccountCookies(account).map((item) => item.name + "=" + item.value).join("; ");
}
function waaCookieMapOf(account) {
    const map = new Map();
    for (const item of waaAccountCookies(account)) map.set(String(item.name).trim(), String(item.value).trim());
    return map;
}
// 续期能不能真的换到会话票，取决于导出里有没有 accounts.google.com 的账号级 Cookie。
// 实测：只有 __Secure-1PSIDTS 时，RotateCookies 回 200 但只给 SIDCC，PSIDTS 一个字节不动；
// 带上 LSID / __Host-1PLSID / __Host-3PLSID 才回新的 __Secure-1PSIDTS。所以这三个才是 seed。
const WAA_ROTATE_SEEDS = [ "LSID", "__Host-1PLSID", "__Host-3PLSID" ];
function waaHasRotateSeed(map) {
    return WAA_ROTATE_SEEDS.some((name) => Boolean(map.get(name)));
}
function waaAccountNames(account) {
    return new Set(waaAccountCookies(account).map((item) => String(item.name).trim()));
}
function waaStatsOf(account) {
    if (!waaAccountStats.has(account.id)) waaAccountStats.set(account.id, { served: 0, failed: 0, lastError: "", lastErrorAt: 0 });
    return waaAccountStats.get(account.id);
}
/** 全局快照用的号：公共池的当前号，没有就退到任意一个能用的号。 */
function waaActiveAccount() {
    return waaPoolActiveAccount("") || waaAccounts.list.find((item) => !item.disabled) || null;
}
function waaFindAccount(id) {
    return waaAccounts.list.find((item) => item.id === id) || null;
}
function waaRefreshActiveCookies() {
    const account = waaActiveAccount();
    const header = waaCookieHeaderOf(account);
    waaCookies = { header, count: waaAccountCookies(account).length, loadedAt: header ? Date.now() : 0 };
}
function waaCookieHeader() {
    if (!waaCookies.header) waaRefreshActiveCookies();
    return waaCookies.header;
}
function waaNewAccountId() {
    return "acc_" + crypto.randomBytes(4).toString("hex");
}

/** 账号归属："" 是公共池，否则是 API Key 的短哈希——盘上不落明文 Key。 */
function waaOwnerHash(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key) return "";
    return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}
function waaOwnerMask(apiKey) {
    const key = String(apiKey || "").trim();
    return key ? maskKey(key) : "";
}
function waaAccountOwner(account) {
    return String((account && account.owner) || "");
}
function waaPoolLabel(account) {
    return waaAccountOwner(account) ? "私有" : "公共";
}
function waaPoolAccounts(owner) {
    const key = String(owner || "");
    return waaAccounts.list.filter((account) => waaAccountOwner(account) === key);
}
function waaPoolActiveId(owner) {
    const key = String(owner || "");
    if (!key) return waaAccounts.activeId;
    return String((waaAccounts.activeByOwner && waaAccounts.activeByOwner[key]) || "");
}
function waaPoolActiveAccount(owner) {
    const key = String(owner || "");
    const pool = waaPoolAccounts(key);
    const id = waaPoolActiveId(key);
    return pool.find((account) => account.id === id && !account.disabled)
        || pool.find((account) => !account.disabled)
        || null;
}
function waaSetPoolActive(account) {
    const owner = waaAccountOwner(account);
    if (!owner) {
        waaAccounts.activeId = account.id;
        return;
    }
    if (!waaAccounts.activeByOwner || typeof waaAccounts.activeByOwner !== "object") waaAccounts.activeByOwner = {};
    waaAccounts.activeByOwner[owner] = account.id;
}
/** 每个 Key 一个池；后台要能看到配了哪些 Key，以及它们有没有号。 */
function waaPoolViews() {
    const at = Date.now();
    const describe = (pool, owner) => {
        const active = waaPoolActiveAccount(owner);
        return {
            count: pool.length,
            usable: pool.filter((account) => waaAccountUsable(account, "", at)).length,
            blocked: pool.filter((account) => waaAccountBlockList(account, at).length).length,
            invalid: pool.filter((account) => Number(account.sessionInvalidAt) > 0).length,
            activeId: active ? active.id : "",
            activeLabel: active ? active.label : ""
        };
    };
    const owners = [];
    for (const account of waaAccounts.list) {
        const owner = waaAccountOwner(account);
        if (!owner || owners.includes(owner)) continue;
        owners.push(owner);
    }
    const byKey = config.apiKeys.map((key) => {
        const owner = waaOwnerHash(key);
        const pool = waaPoolAccounts(owner);
        return Object.assign({ hash: owner, mask: waaOwnerMask(key) }, describe(pool, owner));
    });
    const known = new Set(byKey.map((item) => item.hash));
    for (const owner of owners) {
        if (known.has(owner)) continue;
        const pool = waaPoolAccounts(owner);
        const sample = pool.find((account) => account.ownerMask);
        byKey.push(Object.assign({ hash: owner, mask: sample ? String(sample.ownerMask) : "", orphan: true }, describe(pool, owner)));
    }
    return { shared: describe(waaPoolAccounts(""), ""), keys: byKey };
}

function waaBlockAccount(id, scope, kind, seconds) {
    const key = String(scope || "*");
    let blocks = waaAccountBlocks.get(id);
    if (!blocks) {
        blocks = new Map();
        waaAccountBlocks.set(id, blocks);
    }
    const until = Date.now() + Math.max(1, Number(seconds) || 0) * 1000;
    const existing = blocks.get(key);
    if (existing && existing.until > until) return;
    blocks.set(key, { until, kind: String(kind || "blocked") });
}

/** 顺手清掉已经过期的冷却记录，返回还生效的那些。 */
function waaAccountBlockList(account, at) {
    const out = [];
    if (!account) return out;
    const blocks = waaAccountBlocks.get(account.id);
    if (!blocks) return out;
    const stamp = Number(at) || Date.now();
    for (const [ scope, entry ] of Array.from(blocks.entries())) {
        if (!entry || Number(entry.until) <= stamp) {
            blocks.delete(scope);
            continue;
        }
        out.push({ scope, kind: String(entry.kind || "blocked"), until: Number(entry.until), secondsLeft: Math.round((Number(entry.until) - stamp) / 1000) });
    }
    if (!blocks.size) waaAccountBlocks.delete(account.id);
    return out;
}

function waaAccountUsable(account, model, at) {
    if (!account || account.disabled) return false;
    if (!waaAccountCookies(account).length) return false;
    const blocks = waaAccountBlockList(account, at);
    if (!blocks.length) return true;
    const name = normalizeModelName(model);
    return !blocks.some((item) => item.scope === "*" || item.scope === name);
}

/** 私有池优先、公共池兜底：先本 Key 的号（池内当前号优先），再公共池（同样当前号优先）。 */
function waaNextAccount(apiKey, model, tried) {
    const used = new Set(tried || []);
    const at = Date.now();
    const owner = waaOwnerHash(apiKey);
    const pools = [[owner ? waaPoolAccounts(owner) : [], owner]];
    if (publicPoolAllowed(apiKey)) pools.push([waaPoolAccounts(""), ""]);
    for (const [pool, poolOwner] of pools) {
        if (!pool.length) continue;
        const active = waaPoolActiveAccount(poolOwner);
        const ordered = active ? [active].concat(pool.filter((item) => item.id !== active.id)) : pool;
        for (const account of ordered) {
            if (used.has(account.id)) continue;
            if (!waaAccountUsable(account, model, at)) continue;
            return account;
        }
    }
    return null;
}

function waaAccountView(account) {
    const cookies = waaAccountCookies(account);
    const names = waaAccountNames(account);
    const stats = waaStatsOf(account);
    const owner = waaAccountOwner(account);
    const active = waaPoolActiveAccount(owner);
    return {
        id: account.id,
        label: account.label,
        email: account.email || "",
        owner,
        ownerMask: String(account.ownerMask || ""),
        shared: !owner,
        poolLabel: owner ? (String(account.ownerMask || "") || "私有" ) : "公共",
        disabled: Boolean(account.disabled),
        active: Boolean(active && active.id === account.id),
        cookieCount: cookies.length,
        hasPsid: names.has("__Secure-1PSID") || names.has("__Secure-3PSID") || names.has("SID"),
        hasSapisid: names.has("SAPISID") || names.has("__Secure-1PAPISID") || names.has("__Secure-3PAPISID"),
        hasRotateSeed: waaHasRotateSeed(waaCookieMapOf(account)),
        rotateNoSeedAt: Number(account.rotateNoSeedAt) || 0,
        createdAt: Number(account.createdAt) || 0,
        updatedAt: Number(account.updatedAt) || 0,
        blocks: waaAccountBlockList(account),
        served: stats.served,
        failed: stats.failed,
        lastError: stats.lastError || "",
        lastErrorAt: stats.lastErrorAt || 0,
        sessionInvalidAt: Number(account.sessionInvalidAt) || 0,
        rotateAttempts: Number(account.rotateAttempts) || 0,
        rotateChanged: Number(account.rotateChanged) || 0,
        psidtsHits: Number(account.psidtsHits) || 0,
        rotateLastAt: Number(account.rotateLastAt) || 0,
        probeAt: Number(account.probeAt) || 0,
        probeStatus: String(account.probeStatus || ""),
        probeCode: Number(account.probeCode) || 0,
        probeError: String(account.probeError || ""),
        cookieGen: Number(account.cookieGen) || 0,
        tier: String(account.tier || ""),
        tierCheckedAt: Number(account.tierCheckedAt) || 0
    };
}

function waaAccountsSummary() {
    const at = Date.now();
    const blocked = waaAccounts.list.filter((account) => waaAccountBlockList(account, at).length).length;
    const usable = waaAccounts.list.filter((account) => waaAccountUsable(account, "", at)).length;
    const active = waaPoolActiveAccount("");
    const sharedCount = waaPoolAccounts("").length;
    return {
        count: waaAccounts.list.length,
        usable,
        blocked,
        sharedCount,
        privateCount: waaAccounts.list.length - sharedCount,
        pools: waaPoolViews(),
        activeId: active ? active.id : "",
        activeLabel: active ? active.label : "",
        file: WAA_ACCOUNTS_PATH ? path.basename(WAA_ACCOUNTS_PATH) : "",
        fileFound: Boolean(WAA_ACCOUNTS_PATH && fs.existsSync(WAA_ACCOUNTS_PATH)),
        invalid: waaAccounts.list.filter((account) => Number(account.sessionInvalidAt) > 0).length,
        noSeed: waaAccounts.list.filter((account) => !account.disabled && !waaHasRotateSeed(waaCookieMapOf(account))).length,
        authBlockMinutes: Math.round(WAA_AUTH_BLOCK_MS / 60000),
        quotaBlockMinutes: Math.round(WAA_QUOTA_BLOCK_MS / 60000),
        rotateMinutes: Math.round(rotateCheckMs() / 60000),
        probeMinutes: Math.round(WAA_PROBE_MS / 60000),
        rotateMinAgeMinutes: Math.round(rotateMinAgeMs() / 60000),
        rotateBackoffMinutes: Math.round(WAA_ROTATE_BACKOFF_MS / 60000),
        tierHours: Math.round(WAA_TIER_MS / 3600000),
        alertWebhook: Boolean(alertWebhook()),
        alertMinutes: alertRepeatMinutes(),
        maxTries: WAA_MAX_ACCOUNT_TRIES
    };
}

/** 后台粘进来的 Cookie 可能是 Cookie-Editor 导出、裸数组、{cookies:[…]} 或一整条 Cookie 头。 */
function waaParseCookieInput(input) {
    let value = input;
    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return [];
        if (text[0] === "[" || text[0] === "{") {
            try {
                value = JSON.parse(text);
            } catch (error) {
                throw httpError(400, "cookies_invalid", "这段看起来是 JSON，但解析失败：" + String((error && error.message) || ""));
            }
        } else {
            return text.split(";").map((piece) => {
                const cut = piece.indexOf("=");
                if (cut <= 0) return null;
                return { name: piece.slice(0, cut).trim(), value: piece.slice(cut + 1).trim() };
            }).filter((item) => item && item.name && item.value);
        }
    }
    let list = value;
    if (list && !Array.isArray(list) && Array.isArray(list.cookies)) list = list.cookies;
    if (!Array.isArray(list)) throw httpError(400, "cookies_invalid", "Cookie 应该是数组或一整条 Cookie 头");
    const out = [];
    for (const item of list) {
        if (!item) continue;
        if (typeof item === "string") {
            const cut = item.indexOf("=");
            if (cut <= 0) continue;
            out.push({ name: item.slice(0, cut).trim(), value: item.slice(cut + 1).trim() });
            continue;
        }
        const name = String(item.name || item.key || "").trim();
        const cookieValue = String(item.value == null ? "" : item.value).trim();
        if (!name || !cookieValue) continue;
        out.push({ name, value: cookieValue });
    }
    return out;
}

function waaAccountsSave(reason) {
    if (!WAA_ACCOUNTS_PATH) return false;
    try {
        fs.mkdirSync(path.dirname(WAA_ACCOUNTS_PATH), { recursive: true });
        fs.writeFileSync(WAA_ACCOUNTS_PATH, JSON.stringify({
            savedAt: Date.now(),
            activeId: waaAccounts.activeId,
            activeByOwner: waaAccounts.activeByOwner || {},
            accounts: waaAccounts.list
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (error) {
        log("WAA 账号落盘失败 " + WAA_ACCOUNTS_PATH + " " + (error && error.message) + "（" + (reason || "改动") + "）");
        return false;
    }
}

/** 旧部署只有一个 Cookie 文件，此时把它接管成 1 号账号。 */
function waaMigrateFromCookiesFile() {
    if (!WAA_COOKIES_PATH) return false;
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(WAA_COOKIES_PATH, "utf8"));
    } catch (error) {
        if (error && error.code !== "ENOENT") log("WAA Cookie 读取失败 " + WAA_COOKIES_PATH + " " + error.message);
        return false;
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.cookies) ? parsed.cookies : [];
    const cookies = list.filter((item) => item && item.name && item.value).map((item) => ({ name: String(item.name), value: String(item.value) }));
    if (!cookies.length) return false;
    const account = { id: waaNewAccountId(), label: "账号 1", email: "", disabled: false, createdAt: Date.now(), updatedAt: Date.now(), cookieRotatedAt: Date.now(), cookieGen: 1, cookies };
    waaAccounts.list = [ account ];
    waaAccounts.activeId = account.id;
    waaRefreshActiveCookies();
    return true;
}

function waaAccountsLoad() {
    let parsed = null;
    if (WAA_ACCOUNTS_PATH) {
        try {
            parsed = JSON.parse(fs.readFileSync(WAA_ACCOUNTS_PATH, "utf8"));
        } catch (error) {
            if (error && error.code !== "ENOENT") log("WAA 账号文件读取失败 " + WAA_ACCOUNTS_PATH + " " + error.message);
        }
    }
    const list = Array.isArray(parsed && parsed.accounts) ? parsed.accounts : [];
    waaAccounts.list = list.filter((item) => item && typeof item === "object").map((item) => ({
        id: String(item.id || waaNewAccountId()),
        label: String(item.label || "未命名账号"),
        email: String(item.email || ""),
        owner: String(item.owner || ""),
        ownerMask: String(item.ownerMask || ""),
        disabled: Boolean(item.disabled),
        createdAt: Number(item.createdAt) || Date.now(),
        updatedAt: Number(item.updatedAt) || 0,
        cookies: Array.isArray(item.cookies) ? item.cookies.filter((one) => one && one.name && one.value) : [],
        // 探针/签名器留下的登录态判定要跨重启留住，否则面板每次重启都显示成正常。
        sessionInvalidAt: Number(item.sessionInvalidAt) || 0,
        probeAt: Number(item.probeAt) || 0,
        probeStatus: String(item.probeStatus || ""),
        probeCode: Number(item.probeCode) || 0,
        probeError: String(item.probeError || ""),
        probeDeadStreak: Number(item.probeDeadStreak) || 0,
        cookieRotatedAt: Number(item.cookieRotatedAt) || 0,
        // 代际：每次重传/导入 +1，用来丢弃「算的时候还是旧 Cookie」的续期结果。
        cookieGen: Number(item.cookieGen) || 0,
        rotateBackoffUntil: Number(item.rotateBackoffUntil) || 0,
        rotateAttempts: Number(item.rotateAttempts) || 0,
        rotateChanged: Number(item.rotateChanged) || 0,
        psidtsHits: Number(item.psidtsHits) || 0,
        rotateLastAt: Number(item.rotateLastAt) || 0,
        tier: String(item.tier || ""),
        tierCheckedAt: Number(item.tierCheckedAt) || 0
    }));
    waaAccounts.activeId = String((parsed && parsed.activeId) || "");
    const byOwner = parsed && parsed.activeByOwner && typeof parsed.activeByOwner === "object" ? parsed.activeByOwner : {};
    waaAccounts.activeByOwner = {};
    for (const [owner, id] of Object.entries(byOwner)) {
        if (!owner || !id) continue;
        if (!waaAccounts.list.some((account) => account.id === String(id))) continue;
        waaAccounts.activeByOwner[String(owner)] = String(id);
    }
    if (waaAccounts.list.length) {
        waaRefreshActiveCookies();
        log("WAA 账号已加载 数量=" + waaAccounts.list.length + " 当前=" + ((waaActiveAccount() || {}).label || "-") + " 文件=" + WAA_ACCOUNTS_PATH);
        return waaAccounts.list.length;
    }
    if (waaMigrateFromCookiesFile()) {
        waaAccountsSave("迁移");
        log("WAA 账号由旧 Cookie 文件迁移 数量=1 文件=" + WAA_COOKIES_PATH);
    }
    return waaAccounts.list.length;
}

// 滚动 Cookie 续期：RotateCookies 会下发新的 __Secure-*PSIDTS / SIDCC，续上就能长期不靠浏览器。
const WAA_ROTATE_URL = "https://accounts.google.com/RotateCookies";
// 续期/探针的 UA 跟签名器宿主一致：签名器是 SpiderMonkey + Firefox 152 宿主，外层请求头与 Proof
// 声明的客户端环境不一致，比「Cookie 是从哪个浏览器导出的」更容易被判异常会话。（对照 aistudio-api：
// 它全程报 Firefox 152，理由就是这个。）
const WAA_ROTATE_UA = (process.env.WAA_USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0").trim();
const WAA_ROTATE_MS_ENV = Math.max(60000, toInt(process.env.WAA_COOKIE_ROTATE_MS, 10 * 60 * 1000));
// 自适应节奏：检查照旧每 rotateCheckMs() 跑一次，但同一个号的 Cookie 刚写过就不再写，
// 免得比 Google 自己刷 PSIDTS 还勤——轮换越频繁，越像异常会话。
// 后台「配置 → 续期」可以把最少间隔设成 0，那就退回「每次检查都续」。
const WAA_ROTATE_MIN_AGE_ENV = Math.max(0, toInt(process.env.WAA_ROTATE_MIN_AGE_MS, 30 * 60 * 1000));
// RotateCookies 被限流后这个号先歇一会：连续猛打只会让 Google 更认死这个会话。
const WAA_ROTATE_BACKOFF_MS = Math.max(10000, toInt(process.env.WAA_ROTATE_BACKOFF_MS, 120000));
const WAA_KEEPALIVE_PATH = (process.env.WAA_KEEPALIVE_PATH || (WAA_ACCOUNTS_PATH ? path.join(path.dirname(WAA_ACCOUNTS_PATH), "keepalive.json") : "")).trim();
// 面板覆盖值，没设就是 0 / -1（最少间隔允许 0，等于关掉自适应，所以不能用 0 当「没设」）。
const keepaliveSettings = { rotateMinutes: 0, minAgeMinutes: -1, updatedAt: 0 };
let waaRotateTimer = null;

/* 两条入口各自独立：/v1/* 走 WAA 直连，/page/v1/* 走浏览器执行器，一条腿没号就按原样报错。 */
function normalizeRouteName(value) {
    const text = String(value || "").trim().toLowerCase();
    if (text === "waa") return "waa";
    if (text === "executor" || text === "page" || text === "browser") return "executor";
    return "";
}

function modeFromRequest(req) {
    return req && req.pgMode === "executor" ? "executor" : "waa";
}

function executorsOnlineCount() {
    let total = 0;
    for (const list of executors.values()) total += Array.isArray(list) ? list.length : 0;
    return total;
}

function rotateCheckMs() {
    const minutes = Number(keepaliveSettings.rotateMinutes) || 0;
    return minutes > 0 ? Math.max(60000, Math.round(minutes * 60000)) : WAA_ROTATE_MS_ENV;
}

function rotateMinAgeMs() {
    const minutes = Number(keepaliveSettings.minAgeMinutes);
    return minutes >= 0 ? Math.round(minutes * 60000) : WAA_ROTATE_MIN_AGE_ENV;
}

function rotateSource() {
    return keepaliveSettings.rotateMinutes > 0 || keepaliveSettings.minAgeMinutes >= 0 ? "panel" : "env";
}

function loadKeepaliveSettings() {
    if (!WAA_KEEPALIVE_PATH) return;
    try {
        const raw = JSON.parse(fs.readFileSync(WAA_KEEPALIVE_PATH, "utf8"));
        keepaliveSettings.rotateMinutes = Math.max(0, Number(raw && raw.rotateMinutes) || 0);
        keepaliveSettings.minAgeMinutes = Number.isFinite(Number(raw && raw.minAgeMinutes)) ? Math.max(0, Number(raw.minAgeMinutes)) : -1;
        keepaliveSettings.updatedAt = Number(raw && raw.updatedAt) || 0;
        log("WAA 续期节奏已加载 检查间隔=" + Math.round(rotateCheckMs() / 60000) + " 分钟 最少间隔="
            + Math.round(rotateMinAgeMs() / 60000) + " 分钟 来源=" + rotateSource() + " 文件=" + WAA_KEEPALIVE_PATH);
    } catch (_) {}
}

function saveKeepaliveSettings() {
    if (!WAA_KEEPALIVE_PATH) return false;
    try {
        fs.mkdirSync(path.dirname(WAA_KEEPALIVE_PATH), { recursive: true });
        fs.writeFileSync(WAA_KEEPALIVE_PATH, JSON.stringify({
            rotateMinutes: keepaliveSettings.rotateMinutes,
            minAgeMinutes: keepaliveSettings.minAgeMinutes,
            updatedAt: keepaliveSettings.updatedAt
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (error) {
        log("WAA 续期节奏写盘失败 " + (error && error.message));
        return false;
    }
}

// 失败调用救援的三档开关：reply（reply 类工具调用把正文并进 content）、notools（客户端没声明工具时
// 把调用体当正文）、malformed（上游回 Malformed function call 时把正文捞出来）。
// 面板值优先，没设就跟随环境变量，两个都没有就是开——默认行为与加开关之前一致。
const PG_FEATURES_PATH = (process.env.PG_FEATURES_PATH || (WAA_ACCOUNTS_PATH ? path.join(path.dirname(WAA_ACCOUNTS_PATH), "features.json") : "")).trim();
const SALVAGE_BRANCHES = ["reply", "notools", "malformed"];
const salvageSettings = { reply: null, notools: null, malformed: null, updatedAt: 0 };
const SALVAGE_ENV = {
    reply: parseSalvageFlag(process.env.PG_SALVAGE_REPLY),
    notools: parseSalvageFlag(process.env.PG_SALVAGE_NOTOOLS),
    malformed: parseSalvageFlag(process.env.PG_SALVAGE_MALFORMED)
};

/** on/off/true/false/1/0 → true/false，其它（含空）→ null，表示「这一档没设」。 */
function parseSalvageFlag(value) {
    const text = String(value == null ? "" : value).trim().toLowerCase();
    if (!text) return null;
    if (text === "1" || text === "on" || text === "true" || text === "yes") return true;
    if (text === "0" || text === "off" || text === "false" || text === "no") return false;
    return null;
}

/** 一档的生效值：面板 → 环境变量 → 开。 */
function salvageEnabled(branch) {
    const panel = salvageSettings[branch];
    if (panel === true || panel === false) return panel;
    const env = SALVAGE_ENV[branch];
    return env === true || env === false ? env : true;
}

function salvageEffective() {
    const out = {};
    for (const branch of SALVAGE_BRANCHES) out[branch] = salvageEnabled(branch);
    return out;
}

function salvageSource() {
    for (const branch of SALVAGE_BRANCHES) {
        if (salvageSettings[branch] === true || salvageSettings[branch] === false) return "panel";
    }
    for (const branch of SALVAGE_BRANCHES) {
        if (SALVAGE_ENV[branch] === true || SALVAGE_ENV[branch] === false) return "env";
    }
    return "default";
}

function salvageLabel() {
    return SALVAGE_BRANCHES.map((branch) => branch + "=" + (salvageEnabled(branch) ? "开" : "关")).join(" ");
}

function loadSalvageSettings() {
    if (!PG_FEATURES_PATH) return;
    try {
        const raw = JSON.parse(fs.readFileSync(PG_FEATURES_PATH, "utf8"));
        const salvage = (raw && raw.salvage) || {};
        for (const branch of SALVAGE_BRANCHES) salvageSettings[branch] = parseSalvageFlag(salvage[branch]);
        salvageSettings.updatedAt = Number(raw && raw.updatedAt) || 0;
        log("失败调用救援已加载 " + salvageLabel() + " 来源=" + salvageSource() + " 文件=" + PG_FEATURES_PATH);
    } catch (_) {}
}

/** 只写面板值：null 留在文件里表示「跟随环境变量」，别把 env 的生效值固化成面板覆盖。 */
function saveSalvageSettings() {
    if (!PG_FEATURES_PATH) return false;
    try {
        fs.mkdirSync(path.dirname(PG_FEATURES_PATH), { recursive: true });
        fs.writeFileSync(PG_FEATURES_PATH, JSON.stringify({
            salvage: { reply: salvageSettings.reply, notools: salvageSettings.notools, malformed: salvageSettings.malformed },
            updatedAt: salvageSettings.updatedAt
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (error) {
        log("失败调用救援开关写盘失败 " + (error && error.message));
        return false;
    }
}

/**
 * 给一个号续滚动 Cookie。返回 { changed, status, psidtsBefore, psidtsAfter, stale }：
 * 「续期成功」证明不了号还活着（死号照样下发新 Cookie），调用方要靠 status 和 PSIDTS 有没有
 * 变来怀疑会话已死，所以不能只回一个变更条数。
 */
async function waaRotateAccountCookies(account, reason) {
    const map = waaCookieMapOf(account);
    if (!map.size) return { changed: 0, status: 0 };
    // 没有账号级 seed 就别去打 Google 了：换不到会话票，白记一次「可疑」，还多一次异常触碰。
    if (!waaHasRotateSeed(map)) {
        account.rotateNoSeedAt = Date.now();
        return { changed: 0, status: 0, noSeed: true };
    }
    const gen = Number(account.cookieGen) || 0;
    const psidtsBefore = String(map.get("__Secure-1PSIDTS") || "");
    let sent;
    try {
        sent = await waaPost({
            url: WAA_ROTATE_URL,
            headers: {
                "content-type": "application/json",
                "origin": "https://accounts.google.com",
                "referer": "https://accounts.google.com/",
                "user-agent": WAA_ROTATE_UA,
                "cookie": waaCookieHeaderOf(account),
                "x-same-domain": "1"
            },
            body: '[null,"-1234567890",0]',
            timeoutMs: 20000
        });
    } catch (error) {
        log("WAA Cookie 续期失败 账号=" + account.label + "（" + (reason || "定时") + "）" + (error && error.message));
        return { changed: 0, status: 0 };
    }
    await waaCollect(sent.stream).catch(() => "");
    // 这中间可能有人重传了同一把号（代际 +1）：手里这份是上一代 Cookie 算出来的，写回去就把新登录态顶掉了。
    if ((Number(account.cookieGen) || 0) !== gen) {
        log("WAA 续期结果已过期，丢弃 账号=" + account.label + "（" + (reason || "定时") + "）");
        return { changed: 0, status: sent.status, stale: true };
    }
    let changed = 0;
    const rotated = [];
    for (const line of sent.headers || []) {
        if (!/^set-cookie:/i.test(line)) continue;
        const pair = line.replace(/^set-cookie:\s*/i, "").split(";")[0];
        const cut = pair.indexOf("=");
        if (cut <= 0) continue;
        const name = pair.slice(0, cut).trim();
        const value = pair.slice(cut + 1).trim();
        if (!name || !value) continue;
        if (map.get(name) !== value) changed += 1;
        map.set(name, value);
        rotated.push([ name, value ]);
    }
    const psidtsAfter = String(map.get("__Secure-1PSIDTS") || "");
    // 记账：面板上要看得出「续了这么多次，到底有没有换到那张真正的会话票」。
    account.rotateAttempts = (Number(account.rotateAttempts) || 0) + 1;
    account.rotateChanged = (Number(account.rotateChanged) || 0) + changed;
    account.psidtsHits = (Number(account.psidtsHits) || 0) + (psidtsAfter && psidtsAfter !== psidtsBefore ? 1 : 0);
    account.rotateLastAt = Date.now();
    if (changed) {
        account.cookies = Array.from(map.entries()).map(([ name, value ]) => ({ name, value }));
        account.updatedAt = now();
        account.cookieRotatedAt = Date.now();
        const active = waaActiveAccount();
        if (active && active.id === account.id) waaRefreshActiveCookies();
        // 同源兄弟号（同一个 __Secure-1PSID）共用一份会话：一起更新，免得它们手里的旧 PSIDTS
        // 在下一次请求时被 Google 判成异常会话。
        const anchor = waaSessionValue(account.cookies);
        if (anchor) {
            let siblings = 0;
            for (const other of waaAccounts.list) {
                if (other.id === account.id || other.disabled) continue;
                if (waaSessionValue(other.cookies) !== anchor) continue;
                const otherMap = waaCookieMapOf(other);
                let touched = false;
                for (const [ name, value ] of rotated) {
                    if (otherMap.get(name) === value) continue;
                    otherMap.set(name, value);
                    touched = true;
                }
                if (!touched) continue;
                other.cookies = Array.from(otherMap.entries()).map(([ name, value ]) => ({ name, value }));
                other.updatedAt = now();
                other.cookieRotatedAt = Date.now();
                siblings += 1;
            }
            if (siblings) log("WAA 同源账号一起更新 账号=" + account.label + " 兄弟=" + siblings + " 个");
        }
    }
    return { changed, status: sent.status, psidtsBefore, psidtsAfter };
}

async function waaRotateCookies(reason) {
    let changed = 0;
    let touched = 0;
    let skipped = 0;
    let backedOff = 0;
    let attempted = 0;
    let noSeed = 0;
    const at = Date.now();
    // 同一把 __Secure-1PSID 只续一次：同源账号共用一份会话，续两遍等于让 Google 看见
    // 同一个会话在两处同时刷 Cookie，反而更像异常。
    const seen = new Set();
    for (const account of waaAccounts.list.filter((item) => !item.disabled)) {
        if (Number(account.rotateBackoffUntil) > Date.now()) { backedOff += 1; continue; }
        // 门限看「上一次真正碰过 Google 的时间」：续期 200 但什么都没换到时也照样算一次，
        // 否则坏号会每一轮检查都被碰一次，正好是自适应想避免的那种频繁触碰。
        const last = Math.max(Number(account.cookieRotatedAt) || 0, Number(account.rotateLastAt) || 0);
        const minAgeMs = rotateMinAgeMs();
        if (minAgeMs > 0 && last && at - last < minAgeMs) { skipped += 1; continue; }
        const anchor = waaSessionValue(account.cookies);
        if (anchor) {
            if (seen.has(anchor)) { skipped += 1; continue; }
            seen.add(anchor);
        }
        const res = await waaRotateAccountCookies(account, reason);
        if (res.stale) continue;
        if (res.noSeed) { noSeed += 1; continue; }
        attempted += 1;
        if (res.changed) { changed += res.changed; touched += 1; }
        if (res.status === 429) {
            account.rotateBackoffUntil = Date.now() + WAA_ROTATE_BACKOFF_MS;
            backedOff += 1;
            log("WAA 续期被限流，先停 " + Math.round(WAA_ROTATE_BACKOFF_MS / 1000) + " 秒 账号=" + account.label);
            continue;
        }
        // 401 一定是会话没了；200 但 PSIDTS 一点没变也可疑（活号每次都会滚动一条新的）。
        if (res.status === 401 || (res.status === 200 && res.psidtsBefore && res.psidtsBefore === res.psidtsAfter)) {
            const verdict = await waaProbeAccount(account);
            log("WAA 续期结果可疑，已探站 账号=" + account.label + " status=" + res.status
                + " 判定=" + (verdict || "unknown") + "（" + (reason || "定时") + "）");
        }
    }
    // 记账要落盘：这一轮哪怕一条 Cookie 都没换成，计数本身也是要看的数据。
    if (attempted) waaAccountsSave("续期记账");
    if (!changed) {
        if (skipped && reason === "启动") {
            log("WAA 续期跳过=" + skipped + " 个（Cookie 写入不到 " + Math.round(rotateMinAgeMs() / 60000) + " 分钟）");
        }
        if (backedOff) {
            log("WAA 续期退避中=" + backedOff + " 个（" + (reason || "定时") + "）");
        }
        if (noSeed) {
            log("WAA 续期未做=" + noSeed + " 个（导出里没有 LSID / __Host-1PLSID / __Host-3PLSID，"
                + "Google 不会给会话票续期；要从 accounts.google.com 重新导出）");
        }
        return false;
    }
    waaAccountsSave("续期");
    log("WAA Cookie 已续期 更新=" + changed + " 条 账号=" + touched + " 个"
        + (skipped ? " 跳过=" + skipped + " 个（不到 " + Math.round(rotateMinAgeMs() / 60000) + " 分钟）" : "")
        + (backedOff ? " 退避=" + backedOff + " 个" : "")
        + "（" + (reason || "定时") + "）");
    return true;
}

function waaStartCookieRotation(kick) {
    if (waaRotateTimer) return;
    waaRotateTimer = setInterval(() => { waaRotateCookies("定时").catch(() => {}); }, rotateCheckMs());
    waaRotateTimer.unref?.();
    // 启动后先续一次：以前要干等满一个间隔，每次部署都留一段没人续期的空窗。换挡时不补这一下。
    if (kick !== false) setTimeout(() => { waaRotateCookies("启动").catch(() => {}); }, 15000).unref?.();
    log("WAA Cookie 续期已排程 检查间隔=" + Math.round(rotateCheckMs() / 60000)
        + " 分钟 最少间隔=" + Math.round(rotateMinAgeMs() / 60000) + " 分钟");
}

/** 面板改了节奏就地换挡，不用重启：清掉旧 interval，按新间隔重排。 */
function waaRearmRotation(why) {
    if (waaRotateTimer) {
        clearInterval(waaRotateTimer);
        waaRotateTimer = null;
    }
    waaStartCookieRotation(false);
    log("WAA 续期节奏已更新 检查间隔=" + Math.round(rotateCheckMs() / 60000) + " 分钟 最少间隔="
        + Math.round(rotateMinAgeMs() / 60000) + " 分钟（" + (why || "面板") + "）");
    return true;
}

// 登录态探针：RotateCookies 对死号照样下发新 Cookie，「续期成功」证明不了号还活着。
// 每 10 分钟拿每把号问一次 AI Studio，掉登录的会 302 到 accounts.google.com。
const WAA_PROBE_MS = Math.max(60000, Number(process.env.WAA_PROBE_MS || 10 * 60 * 1000) || 10 * 60 * 1000);
const WAA_PROBE_URL = "https://aistudio.google.com/";
let waaProbeTimer = null;

/** 只读到响应头就断开：探针只关心状态码和 Location。 */
function waaFetchHead({ url, headers, timeoutMs }) {
    const target = new URL(url);
    const proxy = waaParseProxy(WAA_PROXY);
    return new Promise((resolve, reject) => {
        let socket = null;
        let settled = false;
        const timer = setTimeout(() => fail(new Error("probe_timeout")), timeoutMs > 0 ? timeoutMs : 15000);
        timer.unref?.();
        const fail = (why) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { if (socket) socket.destroy(); } catch (_) {}
            reject(why instanceof Error ? why : new Error(String(why)));
        };
        const done = (head) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { if (socket) socket.destroy(); } catch (_) {}
            const rows = String(head || "").split("\r\n");
            const status = Number((rows[0] || "").split(" ")[1]) || 0;
            const out = {};
            for (const row of rows.slice(1)) {
                const cut = row.indexOf(":");
                if (cut <= 0) continue;
                out[row.slice(0, cut).trim().toLowerCase()] = row.slice(cut + 1).trim();
            }
            resolve({ status, headers: out });
        };
        const onConnected = (tlsSocket) => {
            if (socket !== tlsSocket) { try { socket.setTimeout(0); } catch (_) {} }
            socket = tlsSocket;
            socket.setTimeout(0);
            const lines = [ "GET " + target.pathname + (target.search || "") + " HTTP/1.1", "Host: " + target.hostname ];
            for (const [ name, value ] of Object.entries(headers || {})) lines.push(name + ": " + value);
            lines.push("Connection: close");
            socket.write(lines.join("\r\n") + "\r\n\r\n");
            let head = "";
            socket.on("data", (chunk) => {
                head += chunk.toString("latin1");
                const cut = head.indexOf("\r\n\r\n");
                if (cut >= 0) done(head.slice(0, cut));
            });
            socket.on("error", (error) => fail(new Error("probe_error:" + (error && error.code))));
        };
        if (!proxy) {
            socket = net.connect(443, target.hostname);
            socket.once("error", (error) => fail(new Error("probe_error:" + (error && error.code))));
            socket.once("connect", () => onConnected(tls.connect({ socket, servername: target.hostname })));
            return;
        }
        socket = net.connect(proxy.port, proxy.host);
        socket.once("error", (error) => fail(new Error("proxy_error:" + (error && error.code))));
        socket.once("connect", () => socket.write("CONNECT " + target.hostname + ":443 HTTP/1.1\r\nHost: " + target.hostname + ":443\r\n\r\n"));
        let head = "";
        const onHead = (chunk) => {
            head += chunk.toString("latin1");
            const cut = head.indexOf("\r\n\r\n");
            if (cut < 0) return;
            socket.removeListener("data", onHead);
            const status = Number((head.split(" ")[1] || "").trim());
            if (status !== 200) { fail(new Error("proxy_connect_" + status)); return; }
            onConnected(tls.connect({ socket, servername: target.hostname }));
        };
        socket.on("data", onHead);
    });
}

// 实测（2026-12-04，线上四把号）：活号 GET / 直接 200；掉登录的三个号一律 302 到
// aistudio.google.com/welcome（有的会话是 302 到 accounts.google.com 登录页）。所以任何 3xx 都算掉登录，
// 但要不要停用看连续次数——一次可能是 consent/locale 的临时跳转。
function waaProbeVerdict(status) {
    if (status >= 200 && status < 300) return "alive";
    if (status >= 300 && status < 400) return "dead";
    return "unknown";
}

/** 一个号问一次；连续两次判死才自动停用，避免一次误报就把还能用的号关掉。 */
async function waaProbeAccount(account) {
    const cookie = waaCookieHeaderOf(account);
    if (!cookie) return "unknown";
    let res;
    try {
        res = await waaFetchHead({
            url: WAA_PROBE_URL,
            headers: { "user-agent": WAA_ROTATE_UA, "cookie": cookie, "accept": "text/html,application/xhtml+xml" },
            timeoutMs: 20000
        });
    } catch (error) {
        account.probeAt = now();
        account.probeStatus = "error";
        account.probeError = String((error && error.message) || error).slice(0, 120);
        return "error";
    }
    const verdict = waaProbeVerdict(res.status);
    account.probeAt = now();
    account.probeStatus = verdict;
    account.probeCode = res.status;
    account.probeError = "";
    if (verdict === "dead") {
        account.probeDeadStreak = (Number(account.probeDeadStreak) || 0) + 1;
        if (!account.sessionInvalidAt) account.sessionInvalidAt = now();
        if (!account.disabled && account.probeDeadStreak >= 2) {
            account.disabled = true;
            waaBlockAccount(account.id, "*", "auth", Math.round(WAA_AUTH_BLOCK_MS / 1000));
            log("WAA 账号登录态失效（探针）账号=" + account.label + " 池=" + waaPoolLabel(account) + " status=" + res.status + "，已自动停用");
        } else {
            log("WAA 账号探针判定掉登录 账号=" + account.label + " 池=" + waaPoolLabel(account) + " status=" + res.status + " 连续=" + account.probeDeadStreak);
        }
        return "dead";
    }
    account.probeDeadStreak = 0;
    if (verdict === "alive" && account.sessionInvalidAt) {
        account.sessionInvalidAt = 0;
        log("WAA 账号登录态恢复 账号=" + account.label + " 池=" + waaPoolLabel(account));
    }
    return verdict;
}

async function waaProbeAccounts(reason) {
    const targets = waaAccounts.list.filter((account) => !account.disabled);
    if (!targets.length) {
        await waaCheckPoolHealth(reason || "探针").catch(() => {});
        return false;
    }
    let dead = 0;
    for (const account of targets) {
        const verdict = await waaProbeAccount(account).catch(() => "error");
        if (verdict === "dead") dead += 1;
    }
    waaAccountsSave("登录态探针");
    if (dead) log("WAA 登录态探针（" + (reason || "定时") + "）检查=" + targets.length + " 掉登录=" + dead);
    await waaCheckPoolHealth(reason || "探针").catch(() => {});
    return Boolean(dead);
}

function waaStartAccountProbe() {
    if (waaProbeTimer) return;
    waaProbeTimer = setInterval(() => { waaProbeAccounts("定时").catch(() => {}); }, WAA_PROBE_MS);
    waaProbeTimer.unref?.();
    setTimeout(() => { waaProbeAccounts("启动").catch(() => {}); }, 25000).unref?.();
    log("WAA 登录态探针已排程 间隔=" + Math.round(WAA_PROBE_MS / 60000) + " 分钟");
}

// 订阅等级巡检：面板上看不出一个号是 Free 还是 Pro，而被限流时这两者差别很大
// （Free 更容易 429）。等级只随时间变，没必要勤查，一天两遍足够。
const WAA_TIER_URL = "https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetAiStudioBenefitTier";
const WAA_TIER_MS = Math.max(600000, toInt(process.env.WAA_TIER_MS, 12 * 60 * 60 * 1000));
const WAA_TIER_NAMES = { 0: "Free", 1: "Pro", 2: "Ultra", 3: "Plus" };
let waaTierTimer = null;
let waaInboxTimer = null;

function waaTierNameOf(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value || "");
    return WAA_TIER_NAMES[n] || ("Tier " + n);
}

/** GetAiStudioBenefitTier 回的是 )]}' 开头的 JSON 数组，里面可能带 null 空洞（[,...] 不是合法 JSON）。 */
function parseWaaTier(text) {
    let body = String(text || "").trim();
    if (!body) return null;
    if (body.startsWith(")]}'")) body = body.slice(4).trim();
    body = body.split("[,").join("[null,");
    let data;
    try {
        data = JSON.parse(body);
    } catch (_) {
        return null;
    }
    const queue = [ data ];
    while (queue.length) {
        const item = queue.shift();
        if (typeof item === "number") return item;
        if (typeof item === "string" && item && String(Number(item)) === item) return Number(item);
        if (Array.isArray(item)) {
            for (const child of item) queue.push(child);
        }
    }
    return null;
}

async function waaProbeTier(account) {
    const cookies = waaCookieHeaderOf(account);
    if (!cookies) return "";
    let mint;
    try {
        mint = await waaMintProof({ cookies, model: "gemini-2.5-flash", prompt: "", contents: [ [ [ "", "" ] ] ], timeoutMs: 45000 });
    } catch (error) {
        log("WAA 订阅等级查询失败（签名）账号=" + account.label + " " + String(error && error.message || error));
        return "";
    }
    if (!mint || mint.ok === false) {
        log("WAA 订阅等级查询失败（签名）账号=" + account.label + " " + String(mint && (mint.error || mint.message) || "未知原因"));
        return "";
    }
    const headers = Object.assign({}, mint.headers || {});
    headers["Content-Type"] = "application/json+protobuf";
    headers["Origin"] = WAA_UPSTREAM_ORIGIN;
    headers["Referer"] = WAA_UPSTREAM_ORIGIN + "/";
    let sent;
    try {
        sent = await waaPost({ url: WAA_TIER_URL, headers, body: "[]", timeoutMs: 20000 });
    } catch (error) {
        log("WAA 订阅等级查询失败 账号=" + account.label + " " + String(error && error.message || error));
        return "";
    }
    const text = await waaCollect(sent.stream).catch(() => "");
    if (sent.status !== 200) {
        log("WAA 订阅等级查询失败 账号=" + account.label + " status=" + sent.status);
        return "";
    }
    const value = parseWaaTier(text);
    if (value === null) {
        log("WAA 订阅等级无法解析 账号=" + account.label + " 长度=" + text.length);
        return "";
    }
    const name = waaTierNameOf(value);
    const before = String(account.tier || "");
    account.tier = name;
    account.tierCheckedAt = Date.now();
    if (before !== name) log("WAA 账号订阅等级 账号=" + account.label + " " + (before || "未知") + " → " + name);
    return name;
}

async function waaProbeTiers(reason) {
    const at = Date.now();
    const targets = waaAccounts.list.filter((item) => !item.disabled
        && (!Number(item.tierCheckedAt) || at - Number(item.tierCheckedAt) >= WAA_TIER_MS));
    if (!targets.length) return false;
    let found = 0;
    for (const account of targets) {
        const name = await waaProbeTier(account);
        if (name) found += 1;
    }
    waaAccountsSave("订阅等级");
    log("WAA 订阅等级巡检 检查=" + targets.length + " 拿到=" + found + "（" + (reason || "定时") + "）");
    return found > 0;
}

function waaStartTierProbe() {
    if (waaTierTimer) return;
    waaTierTimer = setInterval(() => { waaProbeTiers("定时").catch(() => {}); }, WAA_TIER_MS);
    waaTierTimer.unref?.();
    // 启动就查会跟签名器冷启动撞在一起，等一分钟。
    setTimeout(() => { waaProbeTiers("启动").catch(() => {}); }, 60000).unref?.();
    log("WAA 订阅等级巡检已排程 间隔=" + Math.round(WAA_TIER_MS / 3600000) + " 小时");
}

// 掉号告警：某个池一个可用号都不剩时推一条 Webhook，没恢复就每 N 分钟提醒一次。
// Webhook 地址是凭据，优先用后台面板里填的（落盘 alerts.json），没填才回落到环境变量；两者都没有就只写日志。
const WAA_ALERT_PATH = (process.env.WAA_ALERT_PATH || (WAA_ACCOUNTS_PATH ? path.join(path.dirname(WAA_ACCOUNTS_PATH), "alerts.json") : "")).trim();
const WAA_ALERT_WEBHOOK_ENV = (process.env.WAA_ALERT_WEBHOOK || "").trim();
const WAA_ALERT_REPEAT_MS = Math.max(60000, toInt(process.env.WAA_ALERT_REPEAT_MS, 30 * 60 * 1000));
const WAA_ALERT_TIMEOUT_MS = Math.max(2000, toInt(process.env.WAA_ALERT_TIMEOUT_MS, 10000));
const alertSettings = { webhook: "", repeatMinutes: 0, updatedAt: 0 };
const waaAlertState = new Map(); // 池 key -> { at, count }

function loadAlertSettings() {
    if (!WAA_ALERT_PATH) return;
    try {
        const raw = JSON.parse(fs.readFileSync(WAA_ALERT_PATH, "utf8"));
        alertSettings.webhook = String((raw && raw.webhook) || "").trim();
        alertSettings.repeatMinutes = Number(raw && raw.repeatMinutes) || 0;
        alertSettings.updatedAt = Number(raw && raw.updatedAt) || 0;
        if (alertSettings.webhook) log("掉号告警已加载 Webhook=" + maskWebhook(alertSettings.webhook) + " 提醒间隔=" + alertRepeatMinutes() + " 分钟 文件=" + WAA_ALERT_PATH);
    } catch (_) {}
}

/** 只打 origin + 路径前缀，Webhook 的 token 不进日志、不回给浏览器。 */
function maskWebhook(url) {
    const text = String(url || "");
    if (!text) return "";
    try {
        const parsed = new URL(text);
        const tail = parsed.pathname.replace(/^\/+/, "").slice(0, 8);
        return parsed.origin + "/" + tail + (tail.length < parsed.pathname.replace(/^\/+/, "").length ? "…" : "");
    } catch (_) {
        return text.slice(0, 12) + "…";
    }
}

function saveAlertSettings() {
    if (!WAA_ALERT_PATH) return false;
    try {
        fs.mkdirSync(path.dirname(WAA_ALERT_PATH), { recursive: true });
        fs.writeFileSync(WAA_ALERT_PATH, JSON.stringify({
            webhook: alertSettings.webhook,
            repeatMinutes: alertSettings.repeatMinutes,
            updatedAt: alertSettings.updatedAt
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (error) {
        log("掉号告警配置写盘失败 " + (error && error.message));
        return false;
    }
}

/** 生效的 Webhook：面板里填的优先，其次环境变量。 */
function alertWebhook() {
    return alertSettings.webhook || WAA_ALERT_WEBHOOK_ENV;
}

function alertRepeatMs() {
    const minutes = Number(alertSettings.repeatMinutes) || 0;
    return minutes > 0 ? Math.max(60000, Math.round(minutes * 60000)) : WAA_ALERT_REPEAT_MS;
}

function alertRepeatMinutes() {
    return Math.round(alertRepeatMs() / 60000);
}

/** 每个池的可用情况：公共池 + 每个 Key 的私有池（含已经不在 API_KEYS 里的孤儿池）。 */
function waaPoolHealthRows() {
    const views = waaPoolViews();
    const rows = [ { key: "shared", label: "公共池", count: views.shared.count, usable: views.shared.usable } ];
    for (const item of views.keys) {
        rows.push({
            key: "key:" + item.hash,
            label: (item.mask || String(item.hash).slice(0, 6)) + " 的私有池",
            count: item.count,
            usable: item.usable
        });
    }
    return rows;
}

function waaAlertSummary() {
    const rows = waaPoolHealthRows();
    return {
        webhook: Boolean(alertWebhook()),
        repeatMinutes: alertRepeatMinutes(),
        source: alertSettings.webhook ? "panel" : (WAA_ALERT_WEBHOOK_ENV ? "env" : ""),
        mask: maskWebhook(alertWebhook()),
        down: rows.filter((row) => row.count > 0 && row.usable === 0).map((row) => row.label)
    };
}

/** 后台「掉号告警」面板的数据：配置状态 + 每个池的可用数。 */
function adminAlertsPayload() {
    const rows = waaPoolHealthRows();
    return {
        has: Boolean(alertWebhook()),
        source: alertSettings.webhook ? "panel" : (WAA_ALERT_WEBHOOK_ENV ? "env" : ""),
        mask: maskWebhook(alertWebhook()),
        repeatMinutes: alertRepeatMinutes(),
        updatedAt: Number(alertSettings.updatedAt) || 0,
        file: WAA_ALERT_PATH ? path.basename(WAA_ALERT_PATH) : "",
        down: rows.filter((row) => row.count > 0 && row.usable === 0).map((row) => row.label),
        pools: rows.map((row) => ({ label: row.label, count: row.count, usable: row.usable }))
    };
}

/** Webhook 走和上游同一条隧道（Discord 直连打不通）；content 和 text 都带，Discord / Slack 都认。 */
async function waaSendAlert(text) {
    const webhook = alertWebhook();
    if (!webhook) return false;
    try {
        const sent = await waaPost({
            url: webhook,
            headers: { "content-type": "application/json", "user-agent": "pg-relay-alert/1.0" },
            body: JSON.stringify({ content: text, text }),
            timeoutMs: WAA_ALERT_TIMEOUT_MS
        });
        await waaCollect(sent.stream).catch(() => "");
        if (sent.status >= 300) {
            log("WAA 告警推送失败 status=" + sent.status);
            return false;
        }
        return true;
    } catch (error) {
        log("WAA 告警推送失败 " + (error && error.message));
        return false;
    }
}

async function waaCheckPoolHealth(reason) {
    const at = Date.now();
    const rows = waaPoolHealthRows();
    const down = new Set();
    let pushed = 0;
    for (const row of rows) {
        if (!(row.count > 0 && row.usable === 0)) continue;
        down.add(row.key);
        const state = waaAlertState.get(row.key) || { at: 0, count: 0 };
        if (state.at && at - state.at < alertRepeatMs()) continue;
        state.at = at;
        state.count += 1;
        waaAlertState.set(row.key, state);
        log("WAA 掉号告警 " + row.label + " 共=" + row.count + " 可用=0 第 " + state.count + " 次（" + (reason || "定时") + "）"
            + (alertWebhook() ? "" : "，没有配 Webhook，只写日志"));
        const text = "PG 反代：" + row.label + " 没有可用账号（共 " + row.count + " 个，全部在冷却 / 停用 / 掉登录），"
            + "打这个池的请求会失败。去后台「上游账号」补一份 Cookie。第 " + state.count + " 次提醒。";
        if (await waaSendAlert(text)) pushed += 1;
    }
    for (const [ key, state ] of Array.from(waaAlertState.entries())) {
        if (down.has(key)) continue;
        waaAlertState.delete(key);
        const row = rows.find((item) => item.key === key);
        if (!row || !state.count) continue;
        log("WAA 掉号恢复 " + row.label + " 可用=" + row.usable + "/" + row.count);
        await waaSendAlert("PG 反代：" + row.label + " 恢复可用（可用 " + row.usable + "/" + row.count + "）。");
    }
    return pushed > 0;
}

// WAA 模式没有执行器上报模型清单，用落盘的一份兜底（页面模式抓一次即可）。
function loadWaaModels() {
    const file = WAA_MODELS_PATH || (WAA_COOKIES_PATH ? path.join(path.dirname(WAA_COOKIES_PATH), "waa-models.json") : "");
    if (!file) return 0;
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        if (error && error.code !== "ENOENT") log("WAA 模型清单读取失败 " + file + " " + error.message);
        return 0;
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.models) ? parsed.models : [];
    const names = list.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
    if (!names.length) return 0;
    config.models = names;
    log("WAA 模型清单已加载 count=" + names.length + " 文件=" + file);
    return names.length;
}

// 签名器客户端：一次 spawn，NDJSON 一问一答；进程挂了下次自动重启。
const waaSigner = {
    child: null,
    ready: false,
    buffer: "",
    seq: 0,
    startedAt: 0,
    restarts: 0,
    waiters: new Map()
};

function waaSignerFailWaiters(reason) {
    for (const waiter of waaSigner.waiters.values()) {
        clearTimeout(waiter.timer);
        try { waiter.reject(httpError(502, "waa_signer_down", reason)); } catch (_) {}
    }
    waaSigner.waiters.clear();
}

function waaSignerHandleLine(line) {
    let message;
    try { message = JSON.parse(line); } catch (_) { return; }
    if (!message || typeof message !== "object") return;
    if (message.event === "ready") {
        waaSigner.ready = true;
        log("WAA 签名进程就绪 engine=" + String(message.engine || ""));
        return;
    }
    if (message.id == null) return;
    const waiter = waaSigner.waiters.get(message.id);
    if (!waiter) return;
    waaSigner.waiters.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
}

function waaSignerStart() {
    if (waaSigner.child && !waaSigner.child.killed) return;
    if (waaSigner.startedAt) waaSigner.restarts += 1;
    let child;
    try {
        const args = [];
        if (WAA_PROXY) args.push("-proxy", WAA_PROXY);
        child = spawn(WAA_SIGNER_PATH, args, { stdio: [ "pipe", "pipe", "pipe" ] });
    } catch (error) {
        log("WAA 签名进程启动失败 " + (error && error.message));
        return;
    }
    waaSigner.child = child;
    waaSigner.ready = false;
    waaSigner.buffer = "";
    waaSigner.startedAt = Date.now();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
        waaSigner.buffer += text;
        for (;;) {
            const cut = waaSigner.buffer.indexOf("\n");
            if (cut < 0) break;
            const line = waaSigner.buffer.slice(0, cut).trim();
            waaSigner.buffer = waaSigner.buffer.slice(cut + 1);
            if (line) waaSignerHandleLine(line);
        }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => {
        for (const line of String(text).split("\n")) {
            const trimmed = line.trim();
            if (trimmed) log("WAA signer: " + trimmed);
        }
    });
    child.on("error", (error) => {
        log("WAA 签名进程异常 " + (error && error.message));
        waaSigner.child = null;
        waaSigner.ready = false;
        waaSignerFailWaiters("签名进程异常：" + (error && error.message));
    });
    child.on("exit", (code, signal) => {
        log("WAA 签名进程退出 code=" + code + " signal=" + signal);
        waaSigner.child = null;
        waaSigner.ready = false;
        waaSignerFailWaiters("签名进程已退出");
    });
}

function waaSignerStop(reason) {
    const child = waaSigner.child;
    waaSigner.child = null;
    waaSigner.ready = false;
    if (!child) return;
    try { child.kill("SIGKILL"); } catch (_) {}
    log("WAA 签名进程回收 " + (reason || ""));
}

async function waaSignerEnsure(timeoutMs) {
    if (waaSigner.child && !waaSigner.child.killed) {
        if (waaSigner.ready) {
            if (WAA_WORKER_AGE_MS > 0 && Date.now() - waaSigner.startedAt > WAA_WORKER_AGE_MS) {
                waaSignerStop("Worker 到龄");
            } else {
                return;
            }
        }
    }
    if (!waaSigner.child || waaSigner.child.killed) waaSignerStart();
    const deadline = now() + (timeoutMs > 0 ? timeoutMs : WAA_MINT_TIMEOUT_MS);
    while (!waaSigner.ready) {
        if (!waaSigner.child) throw httpError(502, "waa_signer_down", "WAA 签名进程启动失败");
        if (now() > deadline) throw httpError(504, "waa_signer_timeout", "WAA 签名进程没有就绪");
        await sleepMs(50);
    }
}

// 按页面 computeDigestFromWire 的规则拼 digest：内容全量 join（文字 / 图片 base64 / 其余空串）。
// 必须自己给：签名器在 prompt 非空时只用首段文字算哈希，多轮对话和带图片都会和上游对不上，直接被 BotGuard 判 403。
function waaDigestOf(contents) {
    const partsOut = [];
    for (const content of (Array.isArray(contents) ? contents : [])) {
        const parts = Array.isArray(content) ? content[0] : null;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
            if (!Array.isArray(part)) {
                partsOut.push("");
                continue;
            }
            if (typeof part[1] === "string") {
                partsOut.push(part[1]);
            } else if (Array.isArray(part[2])) {
                partsOut.push(part[2][1] != null ? String(part[2][1]) : "");
            } else if (Array.isArray(part[8])) {
                partsOut.push(part[8][1] != null ? String(part[8][1]) : "");
            } else if (Array.isArray(part[9])) {
                partsOut.push(part[9][1] != null ? String(part[9][1]) : "");
            } else {
                partsOut.push("");
            }
        }
    }
    return crypto.createHash("sha256").update(partsOut.join(" "), "utf8").digest("hex");
}

async function waaMintProof({ cookies, model, prompt, contents, timeoutMs }) {
    await waaSignerEnsure(timeoutMs);
    const id = ++waaSigner.seq;
    const params = {
        cookies,
        authUser: /^\d+$/.test(WAA_AUTH_USER) ? Number(WAA_AUTH_USER) : WAA_AUTH_USER,
        g1Tier: WAA_TIER,
        model: "models/" + normalizeModelName(model),
        prompt: String(prompt || ""),
        wireContents: contents
    };
    // 一律自己给 digest，不留给签名器猜：它只会拿首段文字算哈希。
    params.digest = waaDigestOf(contents);
    if (WAA_PROXY) params.proxy = WAA_PROXY;
    const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            waaSigner.waiters.delete(id);
            reject(httpError(504, "waa_mint_timeout", "WAA 签名超时"));
        }, timeoutMs > 0 ? timeoutMs : WAA_MINT_TIMEOUT_MS);
        timer.unref?.();
        waaSigner.waiters.set(id, { resolve, reject, timer });
    });
    const payload = JSON.stringify({ id, method: "proof.mint", params }) + "\n";
    try {
        waaSigner.child.stdin.write(payload);
    } catch (error) {
        throw httpError(502, "waa_signer_down", "无法向签名进程写入请求：" + (error && error.message));
    }
    return promise;
}

// 分块传输解码：Google 这里是 server-streaming，正文按 chunked 一块块下来。
function waaChunkDecoder() {
    return {
        buffer: Buffer.alloc(0),
        remaining: -1,
        needCrlf: false,
        done: false,
        push(chunk) {
            this.buffer = this.buffer.length ? Buffer.concat([ this.buffer, chunk ]) : chunk;
            const out = [];
            for (;;) {
                if (this.done) break;
                if (this.needCrlf) {
                    if (this.buffer.length < 2) break;
                    this.buffer = this.buffer.slice(2);
                    this.needCrlf = false;
                }
                if (this.remaining < 0) {
                    const cut = this.buffer.indexOf("\r\n");
                    if (cut < 0) break;
                    const size = parseInt(this.buffer.slice(0, cut).toString("latin1").split(";")[0].trim(), 16);
                    this.buffer = this.buffer.slice(cut + 2);
                    if (!Number.isFinite(size) || size <= 0) {
                        this.done = true;
                        break;
                    }
                    this.remaining = size;
                }
                if (this.buffer.length < this.remaining) break;
                out.push(this.buffer.slice(0, this.remaining));
                this.buffer = this.buffer.slice(this.remaining);
                this.remaining = -1;
                this.needCrlf = true;
            }
            return out;
        }
    };
}

function waaParseProxy(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
    try {
        const url = new URL(text.includes("://") ? text : "http://" + text);
        return { host: url.hostname, port: Number(url.port) || 8080 };
    } catch (_) {
        return null;
    }
}

// 走 HTTP CONNECT 隧道直连上游（relay 在 bridge 网络里，出网必须借宿主的 Clash）。
function waaPost({ url, headers, body, request, timeoutMs }) {
    const target = new URL(url);
    const proxy = waaParseProxy(WAA_PROXY);
    // Webhook 可以是 http 也可以是 https：明文目标不能再套 TLS（对着纯 HTTP 服务做握手只会 ECONNRESET）。
    const secure = target.protocol !== "http:";
    const port = Number(target.port) || (secure ? 443 : 80);
    return new Promise((resolve, reject) => {
        let socket = null;
        let stream = null;
        let settled = false;
        const fail = (why) => {
            if (settled) return;
            settled = true;
            try { if (stream) stream.destroy(); } catch (_) {}
            try { if (socket) socket.destroy(); } catch (_) {}
            reject(why instanceof Error ? why : new Error(String(why)));
        };
        const connect = () => {
            socket = net.connect(port, target.hostname);
            socket.setTimeout(timeoutMs > 0 ? timeoutMs : 30000, () => fail(new Error("connect_timeout")));
            socket.once("error", (error) => fail(new Error("connect_error:" + (error && error.code))));
            if (!secure) {
                socket.once("connect", () => onConnected(socket));
                return;
            }
            const tlsSocket = tls.connect({ socket, servername: target.hostname }, () => onConnected(tlsSocket));
            tlsSocket.once("error", (error) => fail(new Error("tls_error:" + (error && error.code))));
        };
        const viaProxy = () => {
            socket = net.connect(proxy.port, proxy.host);
            socket.setTimeout(timeoutMs > 0 ? timeoutMs : 30000, () => fail(new Error("proxy_timeout")));
            socket.once("error", (error) => fail(new Error("proxy_error:" + (error && error.code))));
            socket.once("connect", () => {
                socket.write("CONNECT " + target.hostname + ":" + port + " HTTP/1.1\r\nHost: " + target.hostname + ":" + port + "\r\n\r\n");
            });
            let head = "";
            const onHead = (chunk) => {
                head += chunk.toString("latin1");
                const cut = head.indexOf("\r\n\r\n");
                if (cut < 0) return;
                socket.removeListener("data", onHead);
                const status = Number((head.split(" ")[1] || "").trim());
                if (status !== 200) {
                    fail(new Error("proxy_connect_" + status));
                    return;
                }
                if (!secure) {
                    onConnected(socket);
                    return;
                }
                const tlsSocket = tls.connect({ socket, servername: target.hostname }, () => onConnected(tlsSocket));
                tlsSocket.once("error", (error) => fail(new Error("tls_error:" + (error && error.code))));
            };
            socket.on("data", onHead);
        };
        const onConnected = (tlsSocket) => {
            // 隧道已建立：原始 net.Socket 上的建连看门狗要一起停掉。
            // 只清 tls 那层时，底层 socket 的空闲定时器仍会在慢请求上按时把隧道掐成 502 proxy_timeout。
            if (socket !== tlsSocket) {
                try { socket.setTimeout(0); } catch (_) {}
            }
            socket = tlsSocket;
            socket.setTimeout(0);
            const lines = [ "POST " + target.pathname + (target.search || "") + " HTTP/1.1", "Host: " + target.host ];
            for (const [ name, value ] of Object.entries(headers || {})) lines.push(name + ": " + value);
            lines.push("Content-Length: " + Buffer.byteLength(body));
            lines.push("Connection: close");
            socket.write(lines.join("\r\n") + "\r\n\r\n" + body);
            let head = "";
            let opened = false;
            const decoder = waaChunkDecoder();
            const onData = (chunk) => {
                if (!opened) {
                    head += chunk.toString("latin1");
                    const cut = head.indexOf("\r\n\r\n");
                    if (cut < 0) return;
                    const rawHead = head.slice(0, cut);
                    const status = Number((rawHead.split(" ")[1] || "").trim()) || 0;
                    const headerText = rawHead.toLowerCase();
                    const rest = Buffer.from(head.slice(cut + 4), "latin1");
                    head = "";
                    opened = true;
                    settled = true;
                    stream = new (require("node:stream").Readable)({ read() {} });
                    resolve({ status, stream, headers: rawHead.split("\r\n").slice(1) });
                    if (headerText.includes("transfer-encoding: chunked")) {
                        for (const piece of decoder.push(rest)) stream.push(piece);
                    } else if (rest.length) {
                        stream.push(rest);
                    }
                    return;
                }
                if (!stream) return;
                for (const piece of decoder.push(chunk)) {
                    if (piece.length) stream.push(piece);
                }
            };
            socket.on("data", onData);
            socket.on("close", () => { if (stream) stream.push(null); });
            socket.on("end", () => { if (stream) stream.push(null); });
            socket.on("error", (error) => {
                if (stream) stream.destroy(error instanceof Error ? error : new Error(String(error)));
                else fail(error);
            });
        };
        if (proxy) viaProxy(); else connect();
        if (request) {
            const watchdog = setInterval(() => {
                if (request.finished && socket) {
                    clearInterval(watchdog);
                    try { socket.destroy(); } catch (_) {}
                }
            }, 500);
            watchdog.unref?.();
        }
    });
}

function waaWireOf(requestBody) {
    if (Array.isArray(requestBody)) return JSON.parse(JSON.stringify(requestBody));
    const text = String(requestBody || "").trim();
    if (!text) throw httpError(400, "wire_required", "WAA 模式缺少 wire 数组");
    try {
        return JSON.parse(text);
    } catch (error) {
        throw httpError(400, "wire_invalid", "wire 不是合法 JSON：" + (error && error.message));
    }
}

async function waaCollect(stream) {
    let text = "";
    for await (const chunk of stream) text += chunk.toString("utf8");
    return text;
}

/** 上游的失败归成三类：额度用尽、没权限、其它。前两类换号重试，其它直接回。 */
function waaClassifyUpstream(status, text) {
    const raw = String(text || "");
    if (status === 429 || /\[,\s*\[8,/.test(raw) || /usage limit|quota exceeded|rate limit/i.test(raw)) return "quota";
    if (status === 401 || status === 403 || /\[,\s*\[7,/.test(raw) || /PERMISSION_DENIED|UNAUTHENTICATED/i.test(raw)) return "auth";
    return "other";
}

/** 从上游文案里抠「resets in 8 hours, 31 minutes」这种剩余时间，抠不到就用默认值。 */
function waaQuotaSeconds(text) {
    const raw = String(text || "");
    let seconds = 0;
    const hours = raw.match(/resets? in\s+(\d+)\s*hour/i);
    const minutes = raw.match(/resets? in[^)]*?(\d+)\s*minute/i);
    if (hours) seconds += Number(hours[1]) * 3600;
    if (minutes) seconds += Number(minutes[1]) * 60;
    if (!seconds) return Math.round(WAA_QUOTA_BLOCK_MS / 1000);
    return Math.min(12 * 3600, Math.max(60, seconds));
}

function waaNoteUpstreamFailure(account, model, kind, text, status) {
    const stats = waaStatsOf(account);
    stats.failed += 1;
    stats.lastError = String(text || "").slice(0, 200);
    stats.lastErrorAt = now();
    if (kind === "quota") {
        const seconds = waaQuotaSeconds(text);
        waaBlockAccount(account.id, normalizeModelName(model), "quota", seconds);
        log("WAA 账号额度用尽 账号=" + account.label + " model=" + normalizeModelName(model) + " 恢复=" + seconds + "s");
        return;
    }
    if (kind === "auth") {
        waaBlockAccount(account.id, "*", "auth", Math.round(WAA_AUTH_BLOCK_MS / 1000));
        log("WAA 账号被判无权限 账号=" + account.label + " status=" + status + " 冷却=" + Math.round(WAA_AUTH_BLOCK_MS / 1000) + "s");
    }
}

/** 签名器报「隔离登录态失效」这类错，说明这号的 Cookie 已经不被 Google 认了，换号而不是把 502 抛给客户端。 */
function waaMintMeansBadSession(text) {
    return /登录态失效|ServiceLogin|accountchooser|UNAUTHENTICATED|signin/i.test(String(text || ""));
}

function waaNoteSessionBroken(account, text) {
    const stats = waaStatsOf(account);
    stats.failed += 1;
    stats.lastError = String(text || "").slice(0, 200);
    stats.lastErrorAt = now();
    // 签名器已经明确说登录态失效：探针之外也要留住这个判定，面板才看得见。
    account.sessionInvalidAt = now();
    account.probeStatus = "dead";
    waaBlockAccount(account.id, "*", "auth", Math.round(WAA_AUTH_BLOCK_MS / 1000));
    log("WAA 账号登录态失效 账号=" + account.label + " 冷却=" + Math.round(WAA_AUTH_BLOCK_MS / 1000) + "s 换号重试");
}

function waaNoteSuccess(account, model) {
    const stats = waaStatsOf(account);
    stats.served += 1;
    const blocks = waaAccountBlocks.get(account.id);
    if (blocks) {
        blocks.delete("*");
        blocks.delete(normalizeModelName(model));
    }
}

function runOnWaa({ apiKey, model, requestBody, stream, onChunk, timeoutMs }) {
    const requestId = crypto.randomUUID();
    const stub = { apiKey, send: () => false, requestsServed: 0, requestsFailed: 0 };
    const request = new PendingRequest({ requestId, apiKey, executor: stub, stream: Boolean(stream), timeoutMs, model });
    request.onChunk = onChunk || null;
    const startedAt = now();
    (async () => {
        const wire = waaWireOf(requestBody);
        if (!waaAccounts.list.length) {
            throw httpError(503, "waa_cookies_missing", "WAA 模式还没有账号，请在后台「账号」里添加");
        }
        const contents = wire[1];
        const prompt = (() => {
            try {
                const first = contents[0][0][0];
                return String(first && first[1] || "");
            } catch (_) {
                return "";
            }
        })();
        const tried = [];
        let lastFailure = null;
        for (let attempt = 0; attempt < WAA_MAX_ACCOUNT_TRIES; attempt += 1) {
            const account = waaNextAccount(apiKey, model, tried);
            if (!account) break;
            tried.push(account.id);
            const cookies = waaCookieHeaderOf(account);
            if (!cookies) continue;
            let mint;
            try {
                mint = await waaMintProof({ cookies, model, prompt, contents, timeoutMs });
            } catch (error) {
                const message = String(error && error.message || error);
                if (waaMintMeansBadSession(message) && attempt < WAA_MAX_ACCOUNT_TRIES - 1) {
                    waaNoteSessionBroken(account, message);
                    lastFailure = { status: 502, text: "账号「" + account.label + "」登录态失效：" + message.slice(0, 160) };
                    continue;
                }
                throw error;
            }
            if (!mint || mint.ok === false) {
                const reason = String(mint && (mint.error || mint.message) || "未知原因");
                if (waaMintMeansBadSession(reason) && attempt < WAA_MAX_ACCOUNT_TRIES - 1) {
                    waaNoteSessionBroken(account, reason);
                    lastFailure = { status: 502, text: "账号「" + account.label + "」登录态失效：" + reason.slice(0, 160) };
                    continue;
                }
                throw httpError(502, "waa_mint_failed", "WAA 签名失败：" + reason);
            }
            const attemptWire = wire.slice();
            attemptWire[4] = mint.proof;
            const headers = Object.assign({}, mint.headers || {});
            headers["Content-Type"] = "application/json+protobuf";
            headers["Origin"] = WAA_UPSTREAM_ORIGIN;
            headers["Referer"] = WAA_UPSTREAM_ORIGIN + "/";
            const sent = await waaPost({ url: WAA_GENERATE_URL, headers, body: JSON.stringify(attemptWire), request, timeoutMs });
            if (sent.status >= 400) {
                const text = await waaCollect(sent.stream).catch(() => "");
                const kind = waaClassifyUpstream(sent.status, text);
                waaNoteUpstreamFailure(account, model, kind, text, sent.status);
                lastFailure = { status: sent.status, text: text || ("上游返回 " + sent.status) };
                log("WAA 上游拒绝 账号=" + account.label + " 池=" + waaPoolLabel(account) + " model=" + normalizeModelName(model) + " status=" + sent.status + " 类型=" + kind
                    + (kind === "other" ? "" : " 换号重试"));
                if (kind === "other") break;
                continue;
            }
            let chunks = 0;
            for await (const chunk of sent.stream) {
                if (request.finished) return;
                const text = chunk.toString("utf8");
                if (!text) continue;
                chunks += 1;
                request.addChunk(text);
            }
            waaNoteSuccess(account, model);
            log("WAA 直连完成 model=" + normalizeModelName(model) + " 账号=" + account.label + " 池=" + waaPoolLabel(account) + " 分片=" + chunks + " 用时=" + (now() - startedAt) + "ms");
            request.settle({ ok: true, kind: stream ? "stream" : "response", status: sent.status, raw: request.raw });
            return;
        }
        const gated = !publicPoolAllowed(apiKey) && waaPoolAccounts("").length > 0;
        const failure = lastFailure || (gated
            ? { status: 503, text: "公共账号池只对公共池 Key 开放，这个 Key 没有自己的可用账号（可到用户面板上传自己的 Cookie）" }
            : { status: 503, text: "没有可用账号（本 Key 的池与公共池都在冷却或已停用）" });
        // 这条腿明确是「没号可用」（池空 / 全冷却 / 全停用）：按原样报错，不再换浏览器执行器。
        request.settle({
            ok: false,
            status: failure.status || 502,
            error: {
                code: Number(failure.status) === 429 ? "upstream_quota" : "upstream_http_error",
                message: failure.text || ("上游返回 " + failure.status)
            }
        });
    })().catch((error) => {
        if (request.finished) return;
        const status = Number(error && error.status) || 502;
        log("WAA 直连失败 model=" + normalizeModelName(model) + " " + status + " " + String(error && error.message || error).slice(0, 200));
        request.settle({
            ok: false,
            status,
            error: { code: (error && error.code) || "waa_error", message: String(error && error.message || error) }
        });
    });
    return request;
}

// 出口由入口路径决定：/v1/* 是 WAA，/page/v1/* 是浏览器执行器。其余代码只认这一个函数。
function dispatchRequest(options) {
    const route = normalizeRouteName(options && options.route) || "waa";
    if (route === "executor") return runOnExecutor(options);
    return runOnWaa(options);
}

function failPendingForExecutor(executor, reason) {
    for (const request of [ ...pendingRequests.values() ]) {
        if (request.executor !== executor) continue;
        request.settle({
            ok: false,
            status: 502,
            error: {
                code: "executor_disconnected",
                message: reason || "执行器连接已断开"
            }
        });
    }
}

function handleExecutorConnection(connection, req) {
    let executor = null;
    let registered = false;
    const pingTimer = setInterval(() => {
        if (connection.closed) return;
        // 浏览器收到 ping 会自动回 pong；连续十次（300 秒）没回音就当这条连接已经死了。
        // 并存模式下没有「新连接顶掉旧连接」这道保险，半开连接必须靠心跳自己清掉。
        // 阈值不能太短：执行器在生成一条长回复时回 pong 会被拖慢，90 秒会误杀在途请求。
        if (Date.now() - connection.lastPongAt > 300000) {
            log(`执行器心跳超时 key=${maskKey(executor ? executor.apiKey : "")}`);
            connection.terminate();
            return;
        }
        connection.ping();
    }, 30000);
    pingTimer.unref?.();

    connection.onclose = (code, reason) => {
        clearInterval(pingTimer);
        if (executor && removeExecutor(executor)) {
            log(`执行器下线 key=${maskKey(executor.apiKey)} code=${code} reason=${reason || "-"}`);
        }
        if (executor) failPendingForExecutor(executor, `执行器连接已断开（${code}）`);
    };

    connection.onmessage = (text) => {
        let message = null;
        try {
            message = JSON.parse(text);
        } catch (_) {
            return;
        }
        if (!message || typeof message !== "object") return;
        if (message.type === "register") {
            if (registered) return;
            registered = true;
            const apiKey = String(message.apiKey || "").trim();
            const clientVersion = String(message.clientVersion || "").trim();
            const kind = String(message.kind || "playground").trim();
            if (!apiKey) {
                recordError({ status: 401, code: "api_key_required", message: "缺少 API Key" });
                connection.sendText(JSON.stringify({ type: "error", code: "api_key_required", message: "缺少 API Key" }));
                connection.close(1008, "api key required");
                return;
            }
            if (!keyAllowed(apiKey)) {
                recordError({ status: 401, code: "api_key_rejected", message: "API Key 无效", key: apiKey });
                connection.sendText(JSON.stringify({ type: "error", code: "api_key_rejected", message: "API Key 无效" }));
                connection.close(1008, "api key rejected");
                return;
            }
            if (compareVersions(clientVersion, config.minClientVersion) < 0) {
                recordError({
                    status: 426,
                    code: "client_version_outdated",
                    message: `客户端版本过低（${clientVersion || "未知"}），请更新到 ${config.minClientVersion} 或更高版本。`,
                    key: apiKey
                });
                connection.sendText(JSON.stringify({
                    type: "error",
                    code: "client_version_outdated",
                    message: `客户端版本过低（${clientVersion || "未知"}），请更新到 ${config.minClientVersion} 或更高版本。`
                }));
                connection.close(1008, "client version outdated");
                return;
            }
            executor = new Executor(connection, {
                apiKey,
                clientVersion,
                kind,
                remoteAddress: req.socket.remoteAddress || ""
            });
            addExecutor(executor);
            executor.accounts = sanitizeAccounts(message.accounts);
            setExecutorQueuePreference(apiKey, message.queue);
            connection.sendText(JSON.stringify({ type: "registered" }));
            const peers = liveExecutors(apiKey).length;
            log(`执行器上线 key=${maskKey(apiKey)} version=${clientVersion} kind=${kind}` + (peers > 1 ? ` 并存连接=${peers}` : ""));
            return;
        }
        if (!executor) return;
        executor.lastSeenAt = now();
        // 执行器回报换号进展：start 表示已经跳转，failed 表示没有别的账号可换，别让服务端白等。
        if (message.type === "switch-account-start" || message.type === "switch-account-failed") {
            const ok = message.type === "switch-account-start";
            accountSwitchNotes.set(executor.apiKey, { at: now(), ok, reason: String(message.reason || message.index || "") });
            log((ok ? "执行器开始换号" : "执行器换号失败") + " key=" + maskKey(executor.apiKey)
                + (ok ? " 目标账号=" + String(message.index) : " 原因=" + String(message.reason || "-")));
            return;
        }
        // 面板上拨「排队」开关：队列里已经有别的请求时，新请求是等还是直接并发。
        if (message.type === "options") {
            setExecutorQueuePreference(executor.apiKey, message.queue);
            return;
        }
        // 页面回报本浏览器登了哪几个 Google 账号：只有一个号时换号一定白等，直接跳过。
        if (message.type === "accounts") {
            executor.accounts = sanitizeAccounts(message.list);
            log("执行器账号数 key=" + maskKey(executor.apiKey) + " accounts=" + (executor.accounts ? executor.accounts.join("/") : "未知"));
            return;
        }
        // 执行器面板上的「上传账号」：把这个浏览器里登录的 Google 账号整包塞进「上游账号」。
        if (message.type === "account-upload") {
            const uploadId = String(message.id || "");
            const reply = (payload) => connection.sendText(JSON.stringify(Object.assign({ type: "account-upload-result", id: uploadId }, payload)));
            try {
                const cookies = waaRequireLoginCookies(waaParseCookieInput(message.cookies));
                const shared = Boolean(message.shared);
                const added = waaAddAccount({
                    label: message.label || message.email || "",
                    email: message.email || "",
                    cookies,
                    owner: shared ? "" : waaOwnerHash(executor.apiKey),
                    ownerMask: shared ? "" : waaOwnerMask(executor.apiKey)
                });
                const account = added.account;
                log("执行器上传账号 key=" + maskKey(executor.apiKey) + " 标签=" + account.label + " Cookie=" + cookies.length + " 条 池="
                    + (shared ? "公共" : "私有") + (added.merged ? "（同一登录态，已更新）" : "") + " 总数=" + waaAccounts.list.length);
                reply({ ok: true, accountId: account.id, label: account.label, cookieCount: cookies.length, shared, merged: added.merged });
            } catch (error) {
                const code = error && error.code ? String(error.code) : "account_upload_failed";
                const text = error && error.message ? String(error.message) : "账号没存下来";
                log("执行器上传账号失败 key=" + maskKey(executor.apiKey) + " code=" + code + " message=" + text);
                reply({ ok: false, code, message: text });
            }
            return;
        }
        // 用户脚本上报的模型清单（注册后立刻发一次，之后由 /admin/models/refresh 触发）。
        // 只存不用来拦截：转发路径不看这份名单。
        if (message.type === "models") {
            const names = cleanModelNames(message.models);
            if (names.length) {
                const changed = recordModelReport(executor, names, message.sources, message.probe);
                log(`模型清单上报 count=${names.length} key=${maskKey(executor.apiKey)} changed=${changed ? "yes" : "no"} merged=${reportedModelNames().length} sources=${JSON.stringify(message.sources || {})}`);
            } else {
                log(`模型清单上报为空 key=${maskKey(executor.apiKey)}，继续用 .env 的 ${config.models.length} 个`);
            }
            return;
        }
        const requestId = String(message.requestId || "");
        const request = requestId ? pendingRequests.get(requestId) : null;
        if (!request || request.executor !== executor) return;
        if (message.type === "stream-chunk") {
            request.addChunk(String(message.chunkBody ?? ""));
            return;
        }
        if (message.type === "stream-end") {
            request.settle({ ok: true, kind: "stream", status: Number(message.status) || 200, raw: request.raw });
            return;
        }
        if (message.type === "response") {
            const body = String(message.responseBody ?? "");
            request.raw = body;
            request.settle({ ok: true, kind: "response", status: Number(message.status) || 200, raw: body });
            return;
        }
        if (message.type === "stream-error" || message.type === "error") {
            const error = message.error && typeof message.error === "object" ? message.error : {};
            request.settle({
                ok: false,
                status: Number(message.status) || 502,
                error: {
                    code: String(error.code || "executor_error"),
                    message: String(error.message || "执行器返回错误"),
                    body: String(error.body || "")
                }
            });
        }
    };
}

/** apiKey → 队尾：同一个浏览器页面同一时刻只跑一条生成，撞车会吞掉「点发送」 */
const executorQueues = new Map();
/** apiKey → 排队中 + 正在跑的请求数 */
const executorQueueDepth = new Map();
/** apiKey → 执行器面板上报的选项；排队默认开 */
const executorOptions = new Map();

/** 面板上的「排队」开关；没上报过就当开 */
function queueEnabledFor(apiKey) {
    const options = executorOptions.get(apiKey);
    return !options || options.queue !== false;
}

/** 记下排队开关；只有真的变了才写日志 */
function setExecutorQueuePreference(apiKey, value) {
    if (!apiKey || value === undefined || value === null || value === "") return;
    const queue = !(value === false || value === "false" || value === 0 || value === "0");
    const before = queueEnabledFor(apiKey);
    const options = executorOptions.get(apiKey) || {};
    options.queue = queue;
    executorOptions.set(apiKey, options);
    if (before !== queue) {
        log("执行器排队开关 key=" + maskKey(apiKey) + " queue=" + (queue ? "on" : "off"));
    }
}

function releasePendingCount(apiKey) {
    const left = Math.max(0, (pendingCount.get(apiKey) || 1) - 1);
    if (left) pendingCount.set(apiKey, left); else pendingCount.delete(apiKey);
}

/**
 * 占住某个执行器的执行位：前一条请求结算后才轮到下一条。
 * 返回的 release 只能调用一次；队列空了顺手把表项清掉。
 */
function acquireExecutorSlot(apiKey) {
    const tail = executorQueues.get(apiKey) || Promise.resolve();
    let releaseSlot = null;
    const gate = new Promise((resolve) => { releaseSlot = resolve; });
    const next = tail.then(() => gate);
    executorQueues.set(apiKey, next);
    executorQueueDepth.set(apiKey, (executorQueueDepth.get(apiKey) || 0) + 1);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        releaseSlot();
        const depth = Math.max(0, (executorQueueDepth.get(apiKey) || 1) - 1);
        if (depth) {
            executorQueueDepth.set(apiKey, depth);
            return;
        }
        executorQueueDepth.delete(apiKey);
        executorQueues.delete(apiKey);
    };
    return tail.then(() => release);
}

/** 等执行位，等太久就 504，避免请求在队列里无限堆着 */
function waitExecutorSlot(apiKey) {
    const slot = acquireExecutorSlot(apiKey);
    return new Promise((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            reject(httpError(504, "executor_queue_timeout", "执行器排队超时"));
        }, config.requestTimeoutMs);
        timer.unref?.();
        slot.then((release) => {
            clearTimeout(timer);
            if (timedOut) { release(); return; }
            resolve(release);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

async function runOnExecutor({ apiKey, model, requestBody, stream, onChunk, timeoutMs, excludeKeys }) {
    // 池模式：客户端那把 key 只用来放行，具体落到哪个账号由池决定（该模型没被封、负载最低）。
    // excludeKeys 是「这条请求已经试过并失败的账号」，换号重试时由调用方累积。
    const executor = POOL_ENABLED ? pickPoolExecutor(apiKey, model, excludeKeys) : pickExecutor(apiKey);
    if (!executor) {
        if (POOL_ENABLED) {
            const online = allExecutors().filter((item) => !item.connection.closed && keyAllowed(item.apiKey));
            if (online.length > 0) {
                throw httpError(429, "pool_cooling", "池里没有可用账号：都在冷却（额度/限速）或已排除，请稍后重试");
            }
            throw httpError(503, "executor_offline", "没有在线的浏览器执行器，请先打开 AI Studio 临时聊天页并点击连接");
        }
        throw httpError(503, "executor_offline", "该 API Key 对应的浏览器执行器未连接，请先打开 AI Studio 临时聊天页并点击连接");
    }
    // 排队、在跑计数、日志都跟着「真正接单的账号」走，而不是客户端那把 key。
    const servingKey = executor.apiKey;
    const holding = pendingCount.get(servingKey) || 0;
    if (holding >= config.maxPendingPerKey) {
        throw httpError(429, "executor_busy", "执行器排队已满，请稍后重试");
    }
    pendingCount.set(servingKey, holding + 1);

    const queueOn = queueEnabledFor(servingKey);
    const queuedAt = now();
    // 排队关掉时不等执行位，也不占 executorQueueDepth：两条请求直接并发打到同一个页面。
    let release = () => {};
    try {
        if (queueOn) release = await waitExecutorSlot(servingKey);
    } catch (error) {
        releasePendingCount(servingKey);
        throw error;
    }
    const waited = now() - queuedAt;
    if (queueOn && waited > 1000) {
        log("执行器排队 " + waited + "ms key=" + maskKey(servingKey) + " model=" + normalizeModelName(model));
    } else if (!queueOn) {
        log("排队已关闭，直接并发 key=" + maskKey(servingKey) + " model=" + normalizeModelName(model));
    }

    // 排队期间这条连接可能断掉：把额度计数与队列位还回去，再换一个账号重排。
    if (executor.connection.closed) {
        release();
        releasePendingCount(servingKey);
        if (POOL_ENABLED) {
            const alternatives = new Set(excludeKeys || []);
            alternatives.add(servingKey);
            log("排队期间连接断开，改派其他账号 key=" + maskKey(servingKey) + " model=" + normalizeModelName(model));
            return runOnExecutor({ apiKey, model, requestBody, stream, onChunk, timeoutMs, excludeKeys: alternatives });
        }
        throw httpError(503, "executor_offline", "执行器连接在排队期间断开，请重试");
    }
    const liveExecutor = executor;
    const requestId = crypto.randomUUID();
    const request = new PendingRequest({ requestId, apiKey: servingKey, executor: liveExecutor, stream: Boolean(stream), timeoutMs, model });
    request.onChunk = onChunk || null;
    pendingRequests.set(requestId, request);
    const settleAndRelease = () => {
        if ((executorQueueDepth.get(servingKey) || 0) <= 1) {
            release();
            return;
        }
        const timer = setTimeout(release, config.executorCooldownMs);
        timer.unref?.();
    };
    request.promise.then(settleAndRelease, settleAndRelease);
    const payload = {
        type: "request",
        requestId,
        model: String(model || ""),
        requestBody: typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody),
        stream: Boolean(stream)
    };
    if (!liveExecutor.send(payload)) {
        request.settle({
            ok: false,
            status: 502,
            error: { code: "executor_unreachable", message: "无法向执行器发送请求" }
        });
    }
    return request;
}

/* ═══════════════════════════ wire 与响应解析 ═══════════════════════════
 * AI Studio 内部 GenerateContent 使用 application/json+protobuf，请求体是数组：
 *   wire[0] = "models/<model>"
 *   wire[1] = contents: [ [ parts, role ], ... ]，parts = [ [ null, "文本" ], ... ]
 *   wire[3] = generation_config：1 stop / 3 max_output_tokens / 4 temperature / 5 top_p
 *   wire[4] = 由页面 BotGuard 生成的签名（用户脚本负责填写）
 * 因此这里只构造 0/1 两个位置，2..4 留 null 由用户脚本补齐。
 */

function normalizeModelName(model) {
    const text = String(model || "").trim();
    if (!text) return config.models[0] || "gemini-3.8-flash";
    return text.replace(/^models\//, "");
}

function fakeStreamAlias(model) {
    const text = normalizeModelName(model);
    return text.startsWith(FAKE_STREAM_PREFIX) ? text.slice(FAKE_STREAM_PREFIX.length).trim() : "";
}

function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 把整段正文切成「增量 + 帧间等待」的发送计划。
 * 按 FAKE_STREAM_RHYTHM 选实现：real 拟真节奏（默认），fixed 老版恒定节拍。
 * 两种实现都必须满足：拼回去与原文逐字相同。
 */
function fakeStreamSlices(text) {
    return FAKE_STREAM_RHYTHM === "fixed" ? fakeStreamSlicesFixed(text) : fakeStreamSlicesReal(text);
}

/**
 * 老版固定节拍：帧数按字数取整（每帧约 25 字）、夹在 12-80；帧间延迟 = 4000 / 帧数。
 */
function fakeStreamSlicesFixed(text) {
    const full = String(text || "");
    if (!full) return [];
    const frames = Math.max(
        FAKE_STREAM_MIN_FRAMES,
        Math.min(FAKE_STREAM_MAX_FRAMES, Math.ceil(full.length / FAKE_STREAM_CHARS_PER_FRAME))
    );
    const waitMs = Math.max(20, Math.round(FAKE_STREAM_TARGET_MS / frames));
    const plan = [];
    let shown = 0;
    for (let i = 1; i <= frames; i += 1) {
        const upto = i === frames ? full.length : Math.round((full.length * i) / frames);
        if (upto <= shown) continue;
        plan.push({ delta: full.slice(shown, upto), waitMs });
        shown = upto;
    }
    if (plan.length) plan[plan.length - 1].waitMs = 0;
    return plan;
}

/**
 * 拟真节奏：照着真流式的样子重排——首帧只吐 1-3 字（模型刚开口），
 * 之后每帧按帧预算做 0.45-1.55 倍浮动、尽量收在标点后面；
 * 帧间隔带对数抖动，句末再加一点停顿，末尾偶尔插一次换段停顿；
 * 整段总时长按字数估（1.8-6 秒），再把抖动按比例归一回去，避免"恒定 50ms"的节拍感。
 */
function fakeStreamSlicesReal(text) {
    const full = String(text || "");
    if (!full) return [];
    const frames = Math.max(
        FAKE_STREAM_REAL_MIN_FRAMES,
        Math.min(FAKE_STREAM_REAL_MAX_FRAMES, Math.ceil(full.length / FAKE_STREAM_REAL_CHARS_PER_FRAME))
    );
    const targetSize = full.length / frames;
    const plan = [];
    let shown = 0;
    while (shown < full.length && plan.length < frames - 1) {
        const first = plan.length === 0;
        // 每帧长度按「剩余字数 / 剩余帧数」浮动，末段不会被并成一大坨。
        const perFrame = (full.length - shown) / Math.max(1, frames - plan.length);
        let size = first
            ? 1 + Math.floor(Math.random() * 3)
            : Math.round(perFrame * (0.45 + Math.random() * 1.1));
        size = Math.max(1, Math.min(size, full.length - shown));
        let end = shown + size;
        if (end < full.length && FAKE_STREAM_STOP_CHARS.indexOf(full[end - 1]) < 0) {
            for (let k = 0; k < 4 && end + k < full.length; k += 1) {
                if (FAKE_STREAM_STOP_CHARS.indexOf(full[end + k]) >= 0) { end = end + k + 1; break; }
            }
        }
        plan.push({ delta: full.slice(shown, end), waitMs: 0 });
        shown = end;
    }
    if (shown < full.length) plan.push({ delta: full.slice(shown), waitMs: 0 });
    const totalMs = Math.max(
        FAKE_STREAM_REAL_MIN_MS,
        Math.min(FAKE_STREAM_REAL_MAX_MS, Math.round(full.length * FAKE_STREAM_REAL_MS_PER_CHAR))
    );
    const gaps = plan.map((step, index) => {
        if (index === plan.length - 1) return 0;
        let gap = 22 * Math.exp((Math.random() - 0.5) * 0.9);
        if (FAKE_STREAM_STOP_CHARS.indexOf(step.delta[step.delta.length - 1]) >= 0) gap += 30 + Math.random() * 90;
        // 换段停顿只在长回复里出现：短回复里插半秒静默反而更可疑。
        if (plan.length >= 30 && Math.random() < 0.03) gap += 150 + Math.random() * 350;
        return Math.min(gap, 200);
    });
    const sum = gaps.reduce((acc, gap) => acc + gap, 0);
    const scale = sum > 0 ? totalMs / sum : 0;
    for (let i = 0; i < plan.length; i += 1) {
        plan[i].waitMs = i === plan.length - 1 ? 0 : Math.max(0, Math.round(gaps[i] * scale));
    }
    return plan;
}

// 临时诊断：RAW_DUMP=1 时把每条非流式/流式的原始响应落到容器内 /tmp，用来摸 part 结构。
function dumpRaw(kind, model, raw) {
    if (String(process.env.RAW_DUMP || "") !== "1") return;
    try {
        const name = "/tmp/raw-" + kind + "-" + Date.now() + ".json";
        require("node:fs").writeFileSync(name, String(raw || ""));
        log("原始响应落盘 " + name + " kind=" + kind + " model=" + model + " bytes=" + String(raw || "").length);
    } catch (error) {
        log("原始响应落盘失败：" + (error && error.message));
    }
}

// 临时诊断：把一次「空正文」的原始响应落到容器内 /tmp，方便离线摸结构。
function dumpEmptyRaw(model, raw) {
    try {
        const name = "/tmp/relay-empty-" + Date.now() + ".json";
        require("node:fs").writeFileSync(name, String(raw || ""));
        log("空正文落盘 " + name + " model=" + model + " bytes=" + String(raw || "").length);
    } catch (error) {
        log("空正文落盘失败：" + (error && error.message));
    }
}

function messageText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : ""))
            .join("");
    }
    if (content && typeof content.text === "string") return content.text;
    return "";
}

/**
 * 图片 part（实测形状，来自 AI Studio 页面自己发出的原始请求）：
 *   [null, null, [mimeType, base64, null, null, null, fileName]]
 * mime 在 [0]、纯 base64（无 data: 前缀）在 [1]、文件名在 [5]。
 * 上游是 OpenAI 形状的 { type: "image_url", image_url: { url: "data:..." } }，这里做形状转换。
 */
const MAX_WIRE_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 7000000;
const MAX_WIRE_JSON_CHARS = 20000000;

const WIRE_IMAGE_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif"
};

/**
 * 解析 data URL：只认 data:<mime>;base64,<payload>。
 * 成功返回 { mime, ext, base64 }；失败返回 { error: 原因 }。
 */
function parseImageDataUrl(url) {
    const text = typeof url === "string" ? url : "";
    if (!text) return { error: "image_url 为空" };
    const match = /^data:([^,;]*);base64,([\s\S]*)$/i.exec(text);
    if (!match) return { error: "不是 data:<mime>;base64,<payload> 形式" };
    const mime = match[1].trim().toLowerCase();
    const ext = WIRE_IMAGE_EXT[mime];
    if (!ext) return { error: `不支持的图片类型 ${mime || "(空)"}` };
    const base64 = match[2].replace(/\s+/g, "");
    if (!base64) return { error: "base64 内容为空" };
    if (base64.length > MAX_IMAGE_BASE64_CHARS) {
        return { error: `base64 长度 ${base64.length} 超过上限 ${MAX_IMAGE_BASE64_CHARS}` };
    }
    return { mime: mime === "image/jpg" ? "image/jpeg" : mime, ext, base64 };
}

/** 把 OpenAI 的 image_url part 转成 Gemini 的图片 part；不合规/超限就返回 null 并记一行日志。 */
function buildImagePart(part, state) {
    const raw = part && part.image_url !== undefined ? part.image_url : part && part.url;
    const url = raw && typeof raw === "object" ? raw.url : raw;
    const parsed = parseImageDataUrl(url);
    if (parsed.error) {
        log(`model=${state.model} 跳过图片：${parsed.error}`);
        return null;
    }
    if (state.images >= MAX_WIRE_IMAGES) {
        log(`model=${state.model} 跳过图片：本次请求最多 ${MAX_WIRE_IMAGES} 张，已丢弃后续图片。`);
        return null;
    }
    state.images += 1;
    const fileName = `image-${state.images}.${parsed.ext}`;
    return [ null, null, [ parsed.mime, parsed.base64, null, null, null, fileName ] ];
}

/**
 * 单个 message.content → wire parts。
 * 文本仍由 messageText 统一取出并合成为一个 [null, 文本] part（与旧版逐字相同）；
 * 图片按出现顺序追加在后面。纯图（文本为空）时不塞空文本 part。
 */
function buildContentParts(content, state) {
    const images = [];
    if (state.imagesEnabled && Array.isArray(content)) {
        for (const part of content) {
            if (!part || typeof part !== "object" || Array.isArray(part)) continue;
            if (part.image_url === undefined && part.type !== "image_url") continue;
            const imagePart = buildImagePart(part, state);
            if (imagePart) images.push(imagePart);
        }
    }
    const text = messageText(content);
    const parts = text || !images.length ? [ [ null, text ] ] : [];
    return parts.concat(images);
}

/**
 * 请求里的 tools 在这条链路上没有对应的线缆字段（AI Studio 的请求体里没有工具定义），
 * 旧版直接把它丢掉：context 模式下整份上下文都装在工具 description 里，
 * 丢掉 tools 等于让模型在完全空白的世界观里自己编（线上表现就是「生成一篇跟上下文无关的小说」）。
 * 这里把工具定义原样折成一段文本，放到 contents 最前面当系统上下文用。
 */
function toolsPreamble(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return "";
    const blocks = [];
    for (const tool of tools) {
        const fn = tool && tool.function ? tool.function : null;
        if (!fn || typeof fn.name !== "string" || !fn.name) continue;
        const lines = ["工具 " + fn.name + "："];
        if (typeof fn.description === "string" && fn.description) lines.push(fn.description);
        let params = "";
        try {
            params = fn.parameters ? JSON.stringify(fn.parameters) : "";
        } catch (_) {
            params = "";
        }
        if (params) lines.push("参数：" + params);
        blocks.push(lines.join("\n"));
    }
    if (blocks.length === 0) return "";
    return "【本轮随请求附带的工具定义与上下文】\n" + blocks.join("\n\n");
}

/** JSON Schema 的 type 在位置编码里是整数枚举 */
const SCHEMA_TYPES = { STRING: 1, NUMBER: 2, INTEGER: 3, BOOLEAN: 4, ARRAY: 5, OBJECT: 6, NULL: 7 };

/**
 * OpenAI tools[].function.parameters（JSON Schema）-> 上游 Schema 的位置编码。
 * 实测下标：0 type / 1 format / 2 description / 3 nullable / 4 enum / 5 items / 6 properties / 7 required，
 * properties 是 [[键, Schema]] 的映射表。发得出真 Schema，模型就不会把参数写成空对象。
 */
function schemaOf(json) {
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const arr = [];
    const type = SCHEMA_TYPES[String(json.type || "").toUpperCase()];
    if (type) arr[0] = type;
    // 下标 2 才是 description；下标 4 是 enum（把描述塞进 enum 会让模型把它当成唯一允许的取值照抄）。
    if (typeof json.description === "string" && json.description) arr[2] = json.description;
    if (json.items) {
        const items = schemaOf(json.items);
        if (items) arr[5] = items;
    }
    if (json.properties && typeof json.properties === "object" && !Array.isArray(json.properties)) {
        const entries = [];
        for (const key of Object.keys(json.properties)) {
            const child = schemaOf(json.properties[key]);
            if (child) entries.push([key, child]);
        }
        if (entries.length) {
            arr[6] = entries;
            if (Array.isArray(json.required) && json.required.length) {
                const required = json.required.filter((key) => typeof key === "string");
                if (required.length) arr[7] = required;
            }
        }
    }
    if (arr.length === 0) return null;
    return arr;
}

// 客户端按 OpenAI 形状声明内置工具（{"type":"google_search"}），上游对应的是 Tool 的另一个下标。
// 模板取自上游协议表（Google 搜索 = [null, null, null, [null, [[]]]]），与自定义函数可以同时存在。
const SEARCH_TOOL_TYPES = [ "google_search", "google_search_retrieval", "web_search", "google_search_preview" ];
const SEARCH_TOOL_WIRE = () => [ null, null, null, [ null, [ [] ] ] ];

function builtinToolName(tool) {
    if (!tool || typeof tool !== "object") return "";
    const raw = typeof tool.type === "string" ? tool.type : (typeof tool.name === "string" ? tool.name : "");
    return raw.trim().toLowerCase();
}

function searchToolRequested(tools) {
    if (!Array.isArray(tools)) return false;
    return tools.some((tool) => SEARCH_TOOL_TYPES.indexOf(builtinToolName(tool)) >= 0);
}

function hasFunctionTools(tools) {
    if (!Array.isArray(tools)) return false;
    return tools.some((tool) => tool && tool.function && typeof tool.function.name === "string" && tool.function.name);
}

/**
 * 上游的限制：内置工具和函数工具同时出现时会被 400 顶回来——
 * 「Please enable tool_config.include_server_side_tool_invocations to use Built-in tools with Function calling.」
 * 那个开关在 wire 里还没找到槽位（7~21 都试过），所以两者并存时保住函数工具（机器人靠它出正文），丢掉搜索。
 */
function searchWillBeSent(tools) {
    return searchToolRequested(tools) && !hasFunctionTools(tools);
}

const SEARCH_FN_NAME = "google_search";
const SEARCH_FN_LABEL = "联网搜索：需要最新信息、实时新闻、今天或最近发生的事、任何你不确定的当下事实时调用。哪怕你觉得那件事还没发生或不确定日期，也先查一次再回答。参数 query 是要搜的问题。";

function searchFnDeclared(tools) {
    if (!Array.isArray(tools)) return false;
    return tools.some((tool) => tool && tool.function && tool.function.name === SEARCH_FN_NAME);
}

/** 预设正文就装在工具 description 里，所以「工具表或 system 里出现 google_search」= 预设点名了它 */
function presetNamesSearch(tools, messages) {
    try {
        if (JSON.stringify(tools || []).indexOf(SEARCH_FN_NAME) >= 0) return true;
    } catch (_) {}
    return (Array.isArray(messages) ? messages : []).some((message) => message && message.role === "system" && typeof message.content === "string" && message.content.indexOf(SEARCH_FN_NAME) >= 0);
}

function withSearchFn(tools) {
    const list = Array.isArray(tools) ? tools.slice() : [];
    if (searchFnDeclared(list)) return list;
    list.push({
        type: "function",
        function: {
            name: SEARCH_FN_NAME,
            description: SEARCH_FN_LABEL + "今天是" + searchDateLabel() + "。",
            parameters: {
                type: "object",
                properties: { query: { type: "string", description: "要搜的问题" } },
                required: [ "query" ]
            }
        }
    });
    log("预设点名联网搜索，已补函数工具 " + SEARCH_FN_NAME);
    return list;
}

function searchQueryOf(argumentsJson) {
    const raw = String(argumentsJson || "").trim();
    if (!raw) return "";
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of [ "query", "q", "search", "keyword", "keywords", "question", "input" ]) {
            const value = parsed[key];
            if (typeof value === "string" && value.trim()) return value.trim();
        }
        for (const value of Object.values(parsed)) {
            if (typeof value === "string" && value.trim()) return value.trim();
        }
    }
    if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    return raw;
}

/** 今天的日期（默认 UTC+8）：模型经常不确定「今天是哪天」，搜索提示里先把它钉住 */
const SEARCH_DATE_TZ = process.env.SEARCH_DATE_TZ || "Asia/Shanghai";

function searchDateLabel() {
    try {
        const text = new Intl.DateTimeFormat("en-CA", { timeZone: SEARCH_DATE_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        const parts = String(text).split("-");
        return Number(parts[0]) + "年" + Number(parts[1]) + "月" + Number(parts[2]) + "日";
    } catch (_) {
        const now = new Date(Date.now() + 8 * 3600 * 1000);
        return now.getUTCFullYear() + "年" + (now.getUTCMonth() + 1) + "月" + now.getUTCDate() + "日";
    }
}

/** 单独一趟「只有内置搜索」的上游请求：这条路不能带函数工具，否则上游 400 */
async function searchPassText(apiKey, model, query, context) {
    const started = Date.now();
    const today = searchDateLabel();
    const ask = "今天是" + today + "。" + query + "\n\n请只回答事实本身：先给两三句结论，再列要点；不要寒暄，不要反问。";
    const requestBody = [ "models/" + model, [ [ [ [ null, ask ] ], "user" ] ], null, null, null, null, [ SEARCH_TOOL_WIRE() ] ];
    const request = await dispatchRequest({ apiKey, model, requestBody, stream: false });
    context.requestId = request.requestId;
    const response = await request.promise;
    if (response.status >= 400) {
        log("联网搜索失败 status=" + response.status + " query=" + query.slice(0, 60));
        return "";
    }
    const text = extractResponseText(response.raw);
    const sources = searchSources(response.raw, text);
    const foot = sources.length === 0 ? "" : "\n\n参考来源：\n" + sources.map((item) => "- " + (item.domain ? item.domain + " " : "") + item.url).join("\n");
    log("联网搜索 日期=" + today + " query=" + query.slice(0, 60) + " chars=" + text.length + " 来源=" + sources.length + " ms=" + (Date.now() - started));
    return (text + foot).trim();
}

/**
 * 模型自己调了 google_search 时：先替它搜一次，再把结果当工具结果回灌，让它接着把这一轮写完。
 * 只走一趟，回灌后若它又要搜就直接把这个调用摘掉，免得自问自答转圈。
 */
async function resolveSearchTurn(options) {
    const { apiKey, model, messages, tools, params, response, shape, context } = options;
    if (!shape || !Array.isArray(shape.calls)) return { response, shape };
    const call = shape.calls.find((item) => item && item.name === SEARCH_FN_NAME);
    if (!call) return { response, shape };
    const query = searchQueryOf(call.arguments);
    if (!query) return { response, shape };
    const found = await searchPassText(apiKey, model, query, context);
    if (!found) return { response, shape };
    context.searched = true;
    const nextMessages = messages.concat([
        { role: "tool", name: SEARCH_FN_NAME, content: found },
        { role: "user", content: "请据此继续完成本轮回复：不要重复搜索结果，按设定交付正文。" }
    ]);
    const request = await dispatchRequest({ apiKey, model, requestBody: buildWire(model, nextMessages, tools, params), stream: false });
    context.requestId = request.requestId;
    const next = await request.promise;
    if (next.status >= 400) {
        log("联网搜索后续生成失败 status=" + next.status);
        return { response, shape };
    }
    const nextShape = replyShape(next.raw, tools.length > 0);
    nextShape.calls = nextShape.calls.filter((item) => item.name !== SEARCH_FN_NAME);
    if (!nextShape.text && nextShape.calls.length === 0) {
        log("联网搜索后续生成空正文，回退第一段");
        return { response, shape };
    }
    log("联网搜索后续生成 text=" + nextShape.text.length + " calls=" + nextShape.calls.map((item) => item.name).join(","));
    return { response: next, shape: nextShape };
}

const URL_FN_NAME = "read_url";
const URL_FN_LABEL = "读网页：用户贴了链接、问这个链接讲了什么时，先调用本工具把页面读下来；需要文章、公告、价格、文档的具体内容时也用它。参数 url 是要读的地址，只能 http/https。不要用搜索代替读页面。";
const URL_READ_MAX_CHARS = 6000;
const URL_READ_TIMEOUT_MS = config.urlReadTimeoutMs;
const URL_READ_MAX_BYTES = 2 * 1024 * 1024;
const URL_READ_MAX_PAGES = 2;
const URL_THIN_CHARS = 600;

function urlFnDeclared(tools) {
    if (!Array.isArray(tools)) return false;
    return tools.some((tool) => tool && tool.function && tool.function.name === URL_FN_NAME);
}

function presetNamesUrl(tools, messages) {
    try {
        if (JSON.stringify(tools || []).indexOf(URL_FN_NAME) >= 0) return true;
    } catch (_) {}
    return (Array.isArray(messages) ? messages : []).some((message) => message && message.role === "system" && typeof message.content === "string" && message.content.indexOf(URL_FN_NAME) >= 0);
}

function withUrlFn(tools) {
    const list = Array.isArray(tools) ? tools.slice() : [];
    if (urlFnDeclared(list)) return list;
    list.push({
        type: "function",
        function: {
            name: URL_FN_NAME,
            description: URL_FN_LABEL,
            parameters: {
                type: "object",
                properties: { url: { type: "string", description: "要读的 http/https 地址" } },
                required: [ "url" ]
            }
        }
    });
    log("补函数工具 " + URL_FN_NAME);
    return list;
}

/** 一条消息里出现的 http(s) 链接（去掉句末标点与中文标点，最长 3 条） */
function urlsInText(text) {
    const source = String(text || "");
    const found = [];
    const scan = /https?:\/\/[^\s<>"'）】\]]+/g;
    let hit = scan.exec(source);
    while (hit && found.length < 3) {
        const url = hit[0].replace(/[),.;，。；：！？、"']+$/, "");
        if (url && found.indexOf(url) < 0) found.push(url);
        hit = scan.exec(source);
    }
    return found;
}

/** 只看最近一条用户消息：历史里的旧链接不该每轮都触发抓取 */
function lastUserUrls(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const message = list[index];
        if (!message || message.role !== "user") continue;
        const text = typeof message.content === "string" ? message.content : "";
        return urlsInText(text);
    }
    return [];
}

/** 请求里任何地方出现的链接：消息正文、system、工具描述（上下文工具模式下用户原话在 tool description 里） */
function payloadUrlsOf(messages, tools) {
    const found = [];
    const push = (list) => {
        for (const url of list) if (found.indexOf(url) < 0 && found.length < 3) found.push(url);
    };
    try { push(urlsInText(JSON.stringify(messages || []))); } catch (_) {}
    try { push(urlsInText(JSON.stringify(tools || []))); } catch (_) {}
    return found;
}

function urlArgOf(argumentsJson) {
    const raw = String(argumentsJson || "").trim();
    if (!raw) return "";
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of [ "url", "link", "href", "address", "target", "u" ]) {
            const value = parsed[key];
            if (typeof value === "string" && value.trim()) return value.trim();
        }
        for (const value of Object.values(parsed)) {
            if (typeof value === "string" && value.trim()) return value.trim();
        }
    }
    if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    return /^https?:\/\//i.test(raw) ? raw : "";
}

function blockedHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    if (!host) return true;
    if (host === "localhost" || host.endsWith(".localhost")) return true;
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
    const wide = /^172\.(\d{1,3})\./.exec(host);
    if (wide && Number(wide[1]) >= 16 && Number(wide[1]) <= 31) return true;
    if (host === "::1" || host === "[::1]" || host.endsWith(".internal") || host === "0.0.0.0") return true;
    return false;
}

function htmlToText(html) {
    let text = String(html || "");
    text = text.replace(/<script[\s\S]*?<\/script>/gi, " ");
    text = text.replace(/<style[\s\S]*?<\/style>/gi, " ");
    text = text.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
    text = text.replace(/<!--[\s\S]*?-->/g, " ");
    text = text.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, "\n");
    text = text.replace(/<br\s*\/?>/gi, "\n");
    text = text.replace(/<[^>]+>/g, " ");
    text = text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    text = text.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    text = text.replace(/[ \t\f\v]+/g, " ");
    text = text.replace(/\n{3,}/g, "\n\n");
    return text.trim();
}

async function fetchUrlText(target) {
    const started = Date.now();
    let parsed = null;
    try { parsed = new URL(target); } catch (_) { return ""; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (blockedHost(parsed.hostname)) {
        log("读网页被拒（内网地址） url=" + target.slice(0, 90));
        return "";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), URL_READ_TIMEOUT_MS);
    try {
        const res = await fetch(target, {
            redirect: "follow",
            signal: controller.signal,
            headers: {
                "user-agent": "Mozilla/5.0 (compatible; aistudio-playground-api/1.0)",
                accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5"
            }
        });
        if (res.status >= 400) {
            log("读网页失败 status=" + res.status + " url=" + target.slice(0, 90));
            return "";
        }
        const type = String(res.headers.get("content-type") || "").toLowerCase();
        const raw = await res.text();
        const body = raw.length > URL_READ_MAX_BYTES ? raw.slice(0, URL_READ_MAX_BYTES) : raw;
        const text = type.indexOf("json") >= 0 ? body.replace(/\s+/g, " ").trim() : htmlToText(body);
        const clipped = text.length > URL_READ_MAX_CHARS ? text.slice(0, URL_READ_MAX_CHARS) + "…（已截断）" : text;
        log("读网页 url=" + target.slice(0, 90) + " type=" + (type.split(";")[0] || "-") + " chars=" + clipped.length + " ms=" + (Date.now() - started));
        return clipped;
    } catch (error) {
        log("读网页异常 url=" + target.slice(0, 90) + " " + String(error && error.message ? error.message : error));
        return "";
    } finally {
        clearTimeout(timer);
    }
}

/** 一次读最多两页，拼成一段工具结果 */
async function urlPassText(urls) {
    const parts = [];
    for (const url of urls.slice(0, URL_READ_MAX_PAGES)) {
        const text = await fetchUrlText(url);
        if (text) parts.push("【" + url + "】\n" + text);
    }
    const joined = parts.join("\n\n");
    // 视频站、文档站多是前端渲染，HTML 壳里只有几百字导航文本——直说抓不到，别让模型把壳当正文。
    if (joined && joined.length < 300) {
        log("读网页正文过少 chars=" + joined.length);
        return joined + "\n\n（只抓到这一小段，页面多半由脚本渲染，正文抓不到；需要事实就改用联网搜索。）";
    }
    return joined;
}

/**
 * 模型调了 read_url 时：中继自己去抓页面，把正文当工具结果回灌，让它接着把这一轮写完。
 * 与搜索同一套两趟流程；回灌后若它还要读，直接把这个调用摘掉，免得连环抓。
 */
async function resolveUrlTurn(options) {
    const { apiKey, model, messages, tools, params, response, shape, context } = options;
    if (!shape || !Array.isArray(shape.calls)) return { response, shape };
    const call = shape.calls.find((item) => item && item.name === URL_FN_NAME);
    if (!call) return { response, shape };
    const url = urlArgOf(call.arguments);
    if (!url) return { response, shape };
    const pages = new Map();
    const readPage = async (target) => {
        if (!pages.has(target)) pages.set(target, await urlPassText([ target ]));
        return pages.get(target);
    };
    const found = await readPage(url);
    if (!found) return { response, shape };
    let nextMessages = messages.concat([
        { role: "tool", name: URL_FN_NAME, content: found },
        { role: "user", content: "请据此继续完成本轮回复：页面内容只当参考，按设定交付正文，不要转述抓取过程。" }
    ]);
    // 视频站、文档站多是前端渲染，HTML 壳里只有几百字。抓不到正文时别让模型自己纠结要不要搜——
    // 直接把这条地址搜一遍，两段结果一起回灌，省一轮来回，也免得它把壳子当正文。
    if (found.length < URL_THIN_CHARS && !context.searched) {
        const searched = await searchPassText(apiKey, model, url, context);
        if (searched) {
            context.searched = true;
            nextMessages = nextMessages.concat([
                { role: "tool", name: SEARCH_FN_NAME, content: searched },
                { role: "user", content: "搜索结果已给出。请据此继续完成本轮回复，不要重复搜索结果，按设定交付正文。" }
            ]);
        }
    }
    let next = null;
    let nextShape = null;
    for (let round = 0; round < 3; round += 1) {
        const request = await dispatchRequest({ apiKey, model, requestBody: buildWire(model, nextMessages, tools, params), stream: false });
        context.requestId = request.requestId;
        next = await request.promise;
        if (next.status >= 400) {
            log("读网页后续生成失败 status=" + next.status);
            break;
        }
        nextShape = replyShape(next.raw, tools.length > 0);
        const again = nextShape.calls.find((item) => item && item.name === URL_FN_NAME);
        const searchCall = nextShape.calls.find((item) => item && item.name === SEARCH_FN_NAME);
        if (again && round < 2) {
            const target = urlArgOf(again.arguments) || url;
            const text = await readPage(target);
            log("读网页后续生成又读一次 url=" + target.slice(0, 90));
            nextMessages = nextMessages.concat([
                { role: "tool", name: URL_FN_NAME, content: text || "（这个地址读不到内容）" },
                { role: "user", content: "页面结果已给出。请据此继续完成本轮回复，按设定交付正文。" }
            ]);
            nextShape = null;
            continue;
        }
        if (searchCall && round < 2) {
            const query = searchQueryOf(searchCall.arguments);
            const foundSearch = await searchPassText(apiKey, model, query, context);
            if (foundSearch) {
                context.searched = true;
                log("读网页后续生成改问搜索 query=" + query.slice(0, 60));
                nextMessages = nextMessages.concat([
                    { role: "tool", name: SEARCH_FN_NAME, content: foundSearch },
                    { role: "user", content: "搜索结果已给出。请据此继续完成本轮回复，不要重复搜索结果，按设定交付正文。" }
                ]);
                nextShape = null;
                continue;
            }
        }
        break;
    }
    if (!nextShape) return { response, shape };
    nextShape.calls = nextShape.calls.filter((item) => item.name !== URL_FN_NAME && item.name !== SEARCH_FN_NAME);
    if (!nextShape.text && nextShape.calls.length === 0) {
        log("读网页后续生成空正文，回退为空");
        return { response: next, shape: { ...nextShape, text: "", calls: [] } };
    }
    log("读网页后续生成 text=" + nextShape.text.length + " calls=" + nextShape.calls.map((item) => item.name).join(","));
    return { response: next, shape: nextShape };
}

function wireTools(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return null;
    const decls = [];
    for (const tool of tools) {
        const fn = tool && tool.function ? tool.function : null;
        if (!fn || typeof fn.name !== "string" || !fn.name) continue;
        const label = typeof fn.description === "string" ? fn.description : "";
        const schema = schemaOf(fn.parameters);
        decls.push(schema ? [ fn.name, label, schema ] : [ fn.name, label ]);
    }
    const wire = [];
    if (decls.length > 0) wire.push([ null, decls ]);
    if (searchToolRequested(tools)) {
        if (decls.length > 0) log("内置工具与函数工具不能并存，本轮只发函数工具（上游要求 include_server_side_tool_invocations）");
        else wire.push(SEARCH_TOOL_WIRE());
    }
    if (wire.length === 0) return null;
    // 实测：wire 的第 7 槽（下标 6）才是 tools；Tool 的位置编码是 [null, FunctionDeclaration...]，
    // FunctionDeclaration 是 [name, description, Schema]——参数说明只放在 Schema 里，不重复进描述。
    return wire;
}

/**
 * 带 tools 之后模型会把正文包成 JSON（content 字段，有时外面还套三层反引号围栏）。
 * 这里把它解包回纯正文；解不出东西就原样返回，绝不丢内容。
 */
const JSON_REPLY_KEYS = ["content", "text", "game_content", "extra", "reply", "message", "output", "tool_calls", "calls", "function_call"];
const FENCE = String.fromCharCode(96, 96, 96);

function jsonReplyText(value, depth) {
    if (depth > 4 || value == null) return "";
    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return "";
        if (text.startsWith("{") && text.endsWith("}")) {
            const nested = jsonReplyText(text, depth + 1);
            if (nested) return nested;
        }
        return value;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = jsonReplyText(item, depth + 1);
            if (found) return found;
        }
        return "";
    }
    if (typeof value !== "object") return "";
    for (const key of JSON_REPLY_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const found = jsonReplyText(value[key], depth + 1);
        if (found) return found;
    }
    for (const key of ["function", "arguments", "parameters", "args", "input"]) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const found = jsonReplyText(value[key], depth + 1);
        if (found) return found;
    }
    return "";
}

function unwrapJsonReply(text) {
    const original = String(text || "").trim();
    let body = original;
    if (!body) return text;
    if (body.startsWith(FENCE)) {
        const inner = body.slice(FENCE.length).trim();
        const lang = /^[A-Za-z0-9_-]+/.exec(inner);
        let rest = lang ? inner.slice(lang[0].length) : inner;
        rest = rest.trim();
        if (rest.endsWith(FENCE)) rest = rest.slice(0, -FENCE.length).trim();
        body = rest;
    }
    if (!body.startsWith("{") || !body.endsWith("}")) return body === original ? text : body;
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (_) { return text; }
    const found = jsonReplyText(parsed, 0);
    if (!found) return text;
    return found;
}
const MOVE_CONTEXT_MIN_CHARS = 2000;

/** 工具结果的 Part：实测下标 11 是 functionResponse，形状 [name, [[[键, [null, null, 值]]]]] */
function functionResponsePart(name, content) {
    const part = new Array(16).fill(null);
    part[11] = [ name, [ [ [ "result", [ null, null, String(content == null ? "" : content) ] ] ] ] ];
    return part;
}

/**
 * 工具调用的 Part：实测下标 10 是 functionCall，形状 [name, [[[键, [null, null, 值]]]]]，
 * 与 functionResponse 同一套位置编码。下标 14 留给 thoughtSignature（由调用方填）。
 * 参数值非字符串时按 JSON 文本发，上游只认字符串。
 */
function functionCallPart(name, args) {
    const entries = [];
    if (args && typeof args === "object" && !Array.isArray(args)) {
        for (const key of Object.keys(args)) {
            const value = args[key];
            entries.push([ key, [ null, null, typeof value === "string" ? value : JSON.stringify(value) ] ]);
        }
    }
    const part = new Array(16).fill(null);
    part[10] = [ String(name), [ entries ] ];
    return part;
}

/**
 * wire[3] 是 generation_config（0-based）：1 stop_sequences / 3 max_output_tokens /
 * 4 temperature / 5 top_p / 6 top_k。以前这一槽恒为 null，客户端传的温度和长度全被丢掉。
 * 9 presence_penalty / 10 frequency_penalty 有槽位，但上游这两个模型都禁用了（400 "Penalty is not enabled for this model"），
 * 所以只记日志不下发；seed 同样没有可用的槽位，safety_settings 的形状未验。
 */
function generationConfigOf(params, model) {
    if (!params || typeof params !== "object") return null;
    // 下标 7 response_mime_type、8 response_schema：结构化输出走这两槽；16 thinking_config，
    // 14 image_output_mode、26 output_resolution 给生图用；末尾统一裁掉空位。
    const config = new Array(27).fill(null);
    const maxTokens = Number(params.max_tokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) config[3] = Math.floor(Math.min(maxTokens, 65535));
    const temperature = Number(params.temperature);
    if (Number.isFinite(temperature) && temperature >= 0) config[4] = temperature;
    const topP = Number(params.top_p);
    if (Number.isFinite(topP) && topP > 0 && topP <= 1) config[5] = topP;
    const format = structuredFormatOf(params.response_format);
    if (format.mime) config[7] = format.mime;
    if (format.schema) config[8] = format.schema;
    const thinking = thinkingConfigOf(params, model);
    if (thinking) config[16] = thinking;
    // 15：speech_config，形状 speech_config[0]=voice_config[0]=prebuilt_voice_config[0]=音色名。
    if (Array.isArray(params.speech_config)) config[15] = params.speech_config;
    // 14：[2] 只要图、[2,1] 图文混合；26：生图分辨率，如 ["1:1","1K"]。
    if (Array.isArray(params.image_output_mode)) config[14] = params.image_output_mode;
    if (Array.isArray(params.output_resolution)) config[26] = params.output_resolution;
    while (config.length > 0 && config[config.length - 1] === null) config.pop();
    return config.length > 0 ? config : null;
}

/**
 * 思考档位：wire[3][16] 的 thinking_config。实测下标 0 是 include_thoughts（BOOL），
 * 下标 3 才是档位：1=LOW 2=MEDIUM 3=HIGH，4=MINIMAL 这个模型直接回「不支持」。
 * include_thoughts 留空——打开它摘要会混进正文（实测正文开头出现「**Calculating the Problem**」）。
 * 客户端用 OpenAI 的 reasoning_effort 命名；minimal 收窄成 1，因为没有模型认 4。
 */
const THINKING_LEVEL = { minimal: 1, low: 1, medium: 2, high: 3 };
/**
 * gemini-4-hydrogen 认的是字符串档位（实测 LOW/MEDIUM/HIGH/XHIGH），minimal 没有对应值。
 * 模型名可能带 models/ 前缀或 -low 这类档位后缀，所以按子串认，先过一遍 normalizeModelName。
 */
const HYDROGEN_THINKING_LEVEL = { low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" };
function isHydrogen(model) {
    return normalizeModelName(model).toLowerCase().indexOf("gemini-4-hydrogen") >= 0;
}
/**
 * 社区预设会把思考档位写进模型名（`gemini-3.8-flash-low`）。OpenAI 的 reasoning_effort 才是正路，
 * 但名字里带着就顺手认下来，省掉一次必然 404。只有剥掉后缀后正好是已知模型才认，
 * 免得把 gemini-3.8-flash-lite 这类真名字切开。
 */
const EFFORT_SUFFIXES = ["minimal", "low", "medium", "high", "xhigh"];
function splitEffortSuffix(name) {
    const text = String(name || "");
    const lower = text.toLowerCase();
    for (const effort of EFFORT_SUFFIXES) {
        const tail = "-" + effort;
        if (!lower.endsWith(tail)) continue;
        const base = text.slice(0, text.length - tail.length);
        if (!base) continue;
        // 也认 .env 的 MODELS：上报清单只包含在线执行器当前页面上的模型，
        // 但 .env 里配置过的模型仍应支持 -low 这类后缀，否则会被原样发给上游而 404。
        const known = effectiveModels()
            .concat(config.models)
            .find((item) => item.toLowerCase() === base.toLowerCase());
        if (known) return { model: known, effort };
    }
    return { model: text, effort: "" };
}
/**
 * include_thoughts：WIRE_THOUGHTS=1 时把 thinking_config 的下标 0 置 1，让上游把思考也返回。
 * 默认关闭；打开后响应里会多出思考 part，正文提取必须先把它们滤掉。
 */
function applyThoughts(config) {
    if (!config || String(process.env.WIRE_THOUGHTS || "") !== "1") return config;
    config[0] = 1;
    log("思考开关 include_thoughts=1 wire=" + JSON.stringify(config));
    return config;
}

function thinkingConfigOf(params, model) {
    if (!params || typeof params !== "object") return null;
    if (typeof params.thinking_wire === "string" && params.thinking_wire !== "") {
        try {
            const raw = JSON.parse(params.thinking_wire);
            log("思考档位调试 wire=" + JSON.stringify(raw));
            return raw;
        } catch (error) {
            log("思考档位调试解析失败 " + String(error && error.message ? error.message : error));
            return null;
        }
    }
    const name = normalizeModelName(model);
    const hydrogen = isHydrogen(name);
    // 客户端显式点名的档位优先于 reasoning_effort，但只有 gemini-4-hydrogen 认这四个名字。
    if (typeof params.thinking_level === "string" && params.thinking_level !== "") {
        const asked = params.thinking_level.trim().toUpperCase();
        if (!hydrogen || Object.values(HYDROGEN_THINKING_LEVEL).indexOf(asked) < 0) {
            log("思考档位 thinking_level=" + asked + " 不适用 model=" + name + "，已忽略");
            return null;
        }
        const config = [null, null, null, asked];
        log("思考档位 thinking_level=" + asked + " wire=" + JSON.stringify(config));
        return applyThoughts(config);
    }
    const effort = String(params.reasoning_effort || "").toLowerCase();
    const table = hydrogen ? HYDROGEN_THINKING_LEVEL : THINKING_LEVEL;
    const level = Object.prototype.hasOwnProperty.call(table, effort) ? table[effort] : "";
    if (!level) {
        // hydrogen 的 minimal、老模型的 xhigh 都没有对应档位：记一行日志再退回不传。
        if (effort) log("思考档位 effort=" + effort + " 在 " + name + " 上没有对应档位，已忽略");
        return null;
    }
    const config = [null, null, null, level];
    log("思考档位 effort=" + effort + " level=" + level + " wire=" + JSON.stringify(config));
    return applyThoughts(config);
}

/**
 * 结构化输出：OpenAI 的 response_format 翻成上游 generation_config 的 7/8 两槽。
 * json_object 只声明 MIME；json_schema 再把 JSON Schema 编成上游位置编码。
 */
function structuredFormatOf(format) {
    if (!format || typeof format !== "object") return { mime: null, schema: null };
    const type = String(format.type || "");
    if (type !== "json_object" && type !== "json_schema") return { mime: null, schema: null };
    const json = type === "json_schema" ? format.json_schema : null;
    const schema = json && typeof json === "object" ? schemaOf(json.schema) : null;
    return { mime: "application/json", schema };
}

/**
 * 上游没有独立的 toolConfig 槽，只能用「发不发、发几个」表达 tool_choice：
 * none 一个都不发；钉到某个函数时只发那一个。
 */
function toolsForWireOf(tools, choice) {
    const list = Array.isArray(tools) ? tools : [];
    if (list.length === 0) return list;
    if (choice === "none") {
        log("tool_choice=none，本轮不下发工具");
        return [];
    }
    const name = choice && typeof choice === "object" && choice.function ? String(choice.function.name || "") : "";
    if (!name) return list;
    const filtered = list.filter((tool) => tool && tool.function && tool.function.name === name);
    if (filtered.length === 0) return list;
    log("tool_choice 钉住工具 " + name);
    return filtered;
}

function buildWire(model, messages, tools, params) {
    const list = Array.isArray(messages) ? messages : [];
    const name = normalizeModelName(model);
    // 工具定义走 wire 第 7 槽（下标 6）的原生 tools；实测这条路上模型会回真正的 functionCall，
    // 不再把整份设定折成文本顶在 contents 最前面。role 为 system 的消息挪进 system_instruction。
    const toolList = Array.isArray(tools) ? tools : [];
    const wireToolList = wireTools(toolList);
    // role 为 system 的消息统一挪进 system_instruction，别再当成一条 user 轮次。
    const systemTexts = list.filter((m) => m && m.role === "system" && typeof m.content === "string" && m.content.trim()).map((m) => m.content);
    const systemText = systemTexts.join("\n\n");
    if (wireToolList) {
        // 原生工具这条路和酒馆客户端一样：整份设定就该待在工具 description 里，
        // 既不再折成一条 user 消息，也不再挪进 system_instruction（挪走模型就不知道有这个工具）。
        const decls = Array.isArray(wireToolList[0]) && Array.isArray(wireToolList[0][1]) ? wireToolList[0][1] : [];
        if (decls.length > 0) log("工具定义按上游协议下发 model=" + name + " count=" + decls.length + " names=" + decls.map((item) => item[0]).join(","));
        if (wireToolList.length > (decls.length > 0 ? 1 : 0)) log("内置工具下发 model=" + name + " search=" + (searchToolRequested(toolList) ? "google_search" : "-"));
    }
    const preamble = wireToolList ? "" : toolsPreamble(toolList);
    if (preamble) log("工具定义折进上下文 model=" + name + " chars=" + preamble.length);
    const generationConfig = generationConfigOf(params, name);
    if (generationConfig) log("生成参数 " + JSON.stringify(generationConfig));
    const build = (imagesEnabled) => {
        const state = { model: name, images: 0, imagesEnabled };
        // 工具回合要按协议编码：role=tool 的消息是 functionResponse，不能当成一条 user 消息把整份
        // 设定贴进去（模型会读成「用户伪造上下文」，线上原话是「伪造工具定义、伪造历史上下文」）。
        // assistant 的 tool_calls 要回放成 functionCall：客户端会把上游签发的 thoughtSignature 原样带回来，
        // 有签名就按原样回放（GG 中继就是这么转的），没有才跳过——编不出来的签名不如不回放。
        const callNames = new Map();
        for (const message of list) {
            if (!message || !Array.isArray(message.tool_calls)) continue;
            for (const call of message.tool_calls) {
                if (call && call.id && call.function && typeof call.function.name === "string") callNames.set(call.id, call.function.name);
            }
        }
        const contents = [];
        for (const message of list) {
            if (!message || message.role === "system") continue;
            const role = message.role === "assistant" || message.role === "model" ? "model" : "user";
            if (message.role === "tool") {
                const toolName = (typeof message.name === "string" && message.name) || callNames.get(message.tool_call_id) || "tool";
                contents.push([ [ functionResponsePart(toolName, message.content) ], "user" ]);
                continue;
            }
            // 工具回合的另一半：assistant 那次调用本身。缺了它，后面的 functionResponse 就是一段
            // 没有对应调用的结果，模型读不懂这条链，只能从头瞎猜（线上表现就是答非所问/空正文）。
            if (role === "model" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
                const signature = typeof message.thoughtSignature === "string" ? message.thoughtSignature
                    : (typeof message.thought_signature === "string" ? message.thought_signature : "");
                const calls = message.tool_calls.filter((call) => call && call.function && typeof call.function.name === "string");
                if (calls.length > 0) {
                    if (signature) log("工具调用回放 model=" + name + " calls=" + calls.length + " signature=" + signature.length);
                    else log("工具调用未回放 model=" + name + " calls=" + calls.length + " 原因=客户端没带 thoughtSignature");
                }
                if (signature && calls.length > 0) {
                    const callParts = message.content ? buildContentParts(message.content, state) : [];
                    for (const call of calls) {
                        let args = null;
                        try { args = JSON.parse(call.function.arguments || "{}"); } catch { args = null; }
                        const part = functionCallPart(call.function.name, args);
                        part[14] = signature;
                        callParts.push(part);
                    }
                    contents.push([ callParts, "model" ]);
                    continue;
                }
            }
            const parts = buildContentParts(message.content, state);
            const hasText = parts.some((part) => Array.isArray(part) && typeof part[1] === "string" && part[1]);
            if (role === "model" && !hasText) continue;
            contents.push([ parts, role ]);
        }
        // 只有 system、没有任何 user/assistant 内容时，contents 为空，上游会回
        // invalid argument；按协议把系统提示当成唯一一条 user 回合发送。
        const onlySystem = contents.length === 0 && Boolean(systemText);
        if (onlySystem) contents.push([ [ [ null, systemText ] ], "user" ]);
        // 实测：请求最后一条是工具结果（functionResponse）时，argon 会回一个只有思考、正文
        // 为空的回合（usage outputTokens 1）。补一句继续指令，把它变回正常的 user 回合。
        let lastMessage = null;
        for (const message of list) { if (message && message.role !== "system") lastMessage = message; }
        if (lastMessage && lastMessage.role === "tool") {
            // 工具结果前面已经有配对的 functionCall 时，上游认得出这是「调用-结果」的完整回合，
            // 再补一句继续指令只会把它的注意力从正文上拽走。
            const paired = contents[contents.length - 2];
            const hasCall = Boolean(paired) && paired[1] === "model"
                && paired[0].some((part) => Array.isArray(part) && Array.isArray(part[10]));
            if (!hasCall) contents.push([ [ [ null, "请继续。" ] ], "user" ]);
        }
        // Playground 明确拒绝以 model 回合结尾（Requests ending with a model turn are not supported）。
        // 助手预填充不能原样留在末尾：把这段开头并进一条 user 消息，再要求模型接着写。
        // 这样既不改写预填充文本，也不触发 400；纯图片的末尾回合没有可并的文本，退回追加 user 指令。
        const tail = contents[contents.length - 1];
        if (tail && tail[1] === "model") {
            const draft = tail[0]
                .filter((part) => Array.isArray(part) && typeof part[1] === "string")
                .map((part) => part[1])
                .join("");
            if (draft) {
                const extraParts = tail[0].filter((part) => !(Array.isArray(part) && typeof part[1] === "string"));
                contents[contents.length - 1] = [
                    [ [ null, "下面是助手已经写好的一段回复开头，请直接接着写下去：只输出后续内容，不要重复这段开头，不要任何解释或开场白。\n\n" + draft ], ...extraParts ],
                    "user"
                ];
            } else {
                contents.push([ [ [ null, "接着上一条回复继续写：只输出后续内容。" ] ], "user" ]);
            }
        }
        if (preamble) contents.unshift([ [ [ null, preamble ] ], "user" ]);
        // 实测：wire 的第 6 槽（下标 5）才是 system_instruction；下标 4 会被无声丢弃，
        // 而原来的 tools 正好占着下标 5，等于把整段设定塞进了它读不懂的槽位。
        const systemInstruction = systemText && !onlySystem ? [ [ [ null, systemText ] ] ] : null;
        // 第 2 槽是 safety_settings，一直发 null（实测 GG 中继也是 null）。留个开关试 BLOCK_NONE：
        // 拒答是模型自己写的文本、不是过滤器掐断，这一槽大概率救不回来，得用实验确认而不是猜。
        const safetySettings = process.env.WIRE_SAFETY_NONE === "1"
            ? [ [ null, null, 7, 4 ], [ null, null, 8, 4 ], [ null, null, 9, 4 ], [ null, null, 10, 4 ] ]
            : null;
        const wire = [ `models/${name}`, contents, safetySettings, generationConfig, null, systemInstruction, wireToolList ];
        // 页面自己发出的那条 GenerateContent 与 GG 中继的 wire 里第 10 槽（request_flag）都是 1，
        // 我们以前一直发 null。2026-11-26 同 key 连发实测：带上它上游照常 200，
        // 之前那次 7 PERMISSION_DENIED 是 key1 的间歇 403，跟这一槽无关。默认带上，WIRE_FLAG_10=0 可关。
        if (process.env.WIRE_FLAG_10 !== "0") wire[10] = 1;
        // 抓包用：把即将下发的 wire 原样落盘，配合 docker cp 拿出来和别家中继逐槽对比。
        if (process.env.WIRE_DUMP === "1") {
            try {
                fs.writeFileSync("/tmp/wire.json", JSON.stringify(wire));
                log("wire 已落盘 /tmp/wire.json chars=" + JSON.stringify(wire).length);
            } catch (error) {
                log("wire 落盘失败 " + error.message);
            }
        }
        return { wire, images: state.images };
    };
    const full = build(true);
    if (!full.images) return full.wire;
    const size = JSON.stringify(full.wire).length;
    if (size <= MAX_WIRE_JSON_CHARS) return full.wire;
    log(`model=${name} 丢弃本次全部 ${full.images} 张图片：wire 序列化后 ${size} 字符，超过上限 ${MAX_WIRE_JSON_CHARS}，只保留文本。`);
    return build(false).wire;
}

function stripXssi(text) {
    return String(text || "").replace(/^\s*\)\]\}'[^\n]*\n?/, "").trim();
}

function parseLooseJson(text) {
    const body = stripXssi(text);
    if (!body) return null;
    try {
        return JSON.parse(body);
    } catch (_) {
        return null;
    }
}

/**
 * 从单个 part 里取文本。
 * 新版 playground 的 part 是 [null, "文本", ...]（文本在索引 1），
 * 旧版/兼容格式是 ["文本", ...]（索引 0），对象形式则是 { text }。
 */
function partText(part) {
    if (typeof part === "string") return part;
    if (Array.isArray(part)) {
        // 函数调用三元组 [name, args, call_...] 不是正文：流式扫描器会把它当 part 读，
        // 不挡的话 content 里会漏出一句 "game_content"。
        if (typeof part[2] === "string" && part[2].startsWith("call_")) return "";
        // 参数表里的 ["键", 值] 也不是正文（流式扫描器会把它当 part 读）。
        if (Array.isArray(part[1])) return "";
        if (typeof part[0] === "string" && part[0]) return part[0];
        if (typeof part[1] === "string" && part[1]) return part[1];
        return "";
    }
    if (part && typeof part.text === "string") return part.text;
    return "";
}

function isContentNode(value) {
    if (!Array.isArray(value)) return false;
    const parts = value[0];
    const role = value[1];
    if (role !== "model" && role !== "user") return false;
    return Array.isArray(parts) && parts.every((part) => Array.isArray(part));
}

/** 从整个响应 JSON 中提取模型输出文本 */
/* ═══════════════════════════ 函数调用与失败调用救援 ═══════════════════════════
 * 执行器不支持真正的工具调用：模型想调工具时，页面要么在 part 里给出原生调用
 * （形如 ["context", [], "call_2909..."]），要么回一条 Malformed function call
 * 字符串（正文被整段塞进那条字符串里）。这两种形态 extractResponseText 都取不到
 * 文字，中继就会发出 200 空正文。下面把两者都翻译成 OpenAI 看得懂的形状。
 */
const MALFORMED_MARKER = "Malformed function call: call:";
const SALVAGE_KEYS = ["game_content", "content", "text", "extra"];
const SALVAGE_PREFERRED = ["game_content", "content", "text", "reply", "message", "output", "extra"];
const SALVAGE_NESTED = ["arguments", "parameters", "args", "input", "function"];
/** 模型把思考单独放在 reply 工具参数的一个字段里（正文在游戏内容字段）。字段名拼接，不写死。 */
const THINK_FIELD = ["think", "nya"].join("_");
const REPLY_THINK_KEYS = [THINK_FIELD, "thinking"];
const SALVAGE_SKIP = REPLY_THINK_KEYS;
function replyThinkOf(parsed) {
    for (let index = 0; index < REPLY_THINK_KEYS.length; index += 1) {
        const key = REPLY_THINK_KEYS[index];
        const value = parsed[key];
        if (typeof value === "string" && value.trim()) return { key, text: value.trim() };
    }
    return null;
}
const BACKTICK = String.fromCharCode(96);

function decodeStructValue(value) {
    if (Array.isArray(value)) {
        if (value.length === 0) return null;
        if (value.length >= 3 && value[0] == null && value[1] == null) return value[2];
        if (value.length === 2 && value[0] == null) return value[1];
        return value.map(decodeStructValue);
    }
    return value;
}

/** 位置编码的 Struct：[[键, [null, null, 值]], ...]；空数组就是没有参数 */
function structArgsOf(value) {
    if (Array.isArray(value)) {
        if (value.length === 0) return {};
        const pairs = value.filter((item) => Array.isArray(item) && item.length >= 2 && typeof item[0] === "string");
        if (pairs.length === value.length) {
            const out = {};
            for (const pair of pairs) out[pair[0]] = decodeStructValue(pair[1]);
            return out;
        }
        // 上游给的是 [[[键, 值]]]：参数表外面还套着一层（Struct 的字段表），先剥到能认出键值对为止。
        if (value.length === 1 && Array.isArray(value[0])) {
            const inner = structArgsOf(value[0]);
            if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner;
        }
        return value;
    }
    if (value && typeof value === "object") return value;
    return {};
}

function jsonArgsOf(value) {
    if (Array.isArray(value) || (value && typeof value === "object")) {
        try {
            return JSON.stringify(structArgsOf(value));
        } catch (_) {
            return "{}";
        }
    }
    if (value && typeof value === "object") return JSON.stringify(value);
    if (typeof value === "string") {
        const text = value.trim();
        if (text.startsWith("{") || text.startsWith("[")) return text;
        return JSON.stringify({ text });
    }
    return "{}";
}

/** 原生函数调用：part 是 [name, args, callId] 三元组，callId 以 call_ 开头 */
function extractFunctionCalls(raw) {
    const root = parseLooseJson(raw);
    if (root == null) return [];
    const calls = [];
    const seen = new Set();
    const walk = (node) => {
        if (!Array.isArray(node)) return;
        // 上游响应里的 FunctionCall 主路径是 Part 下标 3，下标 10 是变体回退，两条都收。
        for (const slot of [node[3], node[10]]) {
            if (!Array.isArray(slot) || slot.length < 3) continue;
            const name = slot[0];
            const id = slot[2];
            if (typeof name === "string" && name && typeof id === "string" && id.startsWith("call_") && !seen.has(id)) {
                seen.add(id);
                calls.push({ id, name, arguments: jsonArgsOf(slot[1]) });
            }
        }
        for (const child of node) walk(child);
    };
    walk(root);
    return calls;
}

function readMalformedStrings(raw) {
    const root = parseLooseJson(raw);
    if (root == null) return [];
    const out = [];
    const walk = (node) => {
        if (typeof node === "string") {
            if (node.startsWith(MALFORMED_MARKER)) out.push(node);
            return;
        }
        if (!Array.isArray(node)) return;
        for (const child of node) walk(child);
    };
    walk(root);
    return out;
}

/** 从对象里挑出给用户看的正文：先认投递字段，再钻 arguments/parameters，think 一律跳过 */
function salvageFromObject(value, depth) {
    if (depth > 2 || value == null) return "";
    if (typeof value === "string") return value.trim();
    if (Array.isArray(value)) {
        for (const item of value) {
            const hit = salvageFromObject(item, depth + 1);
            if (hit) return hit;
        }
        return "";
    }
    if (typeof value !== "object") return "";
    for (const key of SALVAGE_PREFERRED) {
        const slot = value[key];
        if (typeof slot === "string" && slot.trim()) return slot.trim();
    }
    for (const key of SALVAGE_NESTED) {
        if (value[key] == null) continue;
        const hit = salvageFromObject(value[key], depth + 1);
        if (hit) return hit;
    }
    for (const key of Object.keys(value)) {
        if (SALVAGE_PREFERRED.indexOf(key) >= 0) continue;
        if (SALVAGE_NESTED.indexOf(key) >= 0) continue;
        if (SALVAGE_SKIP.indexOf(key) >= 0) continue;
        const hit = salvageFromObject(value[key], depth + 1);
        if (hit) return hit;
    }
    return "";
}

/** 模型常把调用写成合法 JSON（键带引号），先按 JSON 解一遍 */
function parseSalvageJson(candidate) {
    const tries = [candidate];
    const closeAt = candidate.lastIndexOf("}");
    if (closeAt > 0 && closeAt < candidate.length - 1) tries.push(candidate.slice(0, closeAt + 1));
    for (const item of tries) {
        let parsed = null;
        try {
            parsed = JSON.parse(item);
        } catch (_) {
            parsed = null;
        }
        if (!parsed || typeof parsed !== "object") continue;
        const hit = salvageFromObject(parsed, 0);
        if (hit) return hit;
    }
    return "";
}

/** 从失败调用串里把正文捞出来：call:NAME{key: 值}，键可能带引号，值可能带反引号也可能裸着 */
function parseMalformedCall(text) {
    const body = text.slice(MALFORMED_MARKER.length);
    const braceAt = body.indexOf("{");
    if (braceAt < 0) return null;
    const name = body.slice(0, braceAt).trim();
    const fromJson = parseSalvageJson(body.slice(braceAt));
    if (fromJson) return { name, text: fromJson };
    let inner = body.slice(braceAt + 1);
    const closeAt = inner.lastIndexOf("}");
    if (closeAt >= 0) inner = inner.slice(0, closeAt);
    const flat = inner.split(String.fromCharCode(92, 34)).join(String.fromCharCode(34));
    const nextKeyPattern = /,s*"?[A-Za-z_][A-Za-z0-9_]*"?s*:/;
    for (const key of SALVAGE_KEYS) {
        const at = flat.indexOf(key);
        if (at < 0) continue;
        const headAt = flat.indexOf(":", at + key.length);
        if (headAt < 0) continue;
        let value = flat.slice(headAt + 1);
        const nextKey = nextKeyPattern.exec(value);
        if (nextKey) value = value.slice(0, nextKey.index);
        value = value.trim();
        if (value.startsWith(BACKTICK)) {
            const end = value.lastIndexOf(BACKTICK);
            value = end > 0 ? value.slice(1, end) : value.slice(1);
        } else if (value.startsWith(String.fromCharCode(34)) || value.startsWith(String.fromCharCode(39))) {
            const quote = value[0];
            const end = value.lastIndexOf(quote);
            value = end > 0 ? value.slice(1, end) : value.slice(1);
        }
        value = decodeJsonString(value.trim());
        while (value.endsWith("}") || value.endsWith(BACKTICK)) value = value.slice(0, -1).trimEnd();
        value = value.trim();
        if (value) return { name, text: value };
    }
    return null;
}
/** 模型把调用写成 JSON 时，把参数原样解出来（解不出就给空对象） */
function parseSalvageArgs(candidate) {
    const closeAt = candidate.lastIndexOf("}");
    const tries = [candidate];
    if (closeAt > 0 && closeAt < candidate.length - 1) tries.push(candidate.slice(0, closeAt + 1));
    for (const item of tries) {
        try {
            const parsed = JSON.parse(item);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch (_) {
            continue;
        }
    }
    return {};
}

/** 捞不出正文时的退路：把这通失败调用本身还原成一次工具调用，让上层自己去补 */
function malformedCallShape(text) {
    const body = text.slice(MALFORMED_MARKER.length);
    const braceAt = body.indexOf("{");
    if (braceAt < 0) return null;
    const name = body.slice(0, braceAt).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
    const args = parseSalvageArgs(body.slice(braceAt));
    return { id: "", name, arguments: JSON.stringify(args) };
}
/** 一次响应能给的三种东西：正文、原生调用、从失败调用里捞回来的正文 */
/** 客户端没声明工具时，把一次原生调用的参数还原成正文（优先 game_content 这类投递字段） */
function callBodyText(call) {
    if (!call) return "";
    let parsed = null;
    try { parsed = JSON.parse(call.arguments); } catch (_) { parsed = null; }
    if (parsed && typeof parsed === "object") {
        const hit = salvageFromObject(parsed, 0);
        if (hit) return hit;
    }
    return typeof call.arguments === "string" ? call.arguments.trim() : "";
}
/** reply 类工具只是投递正文的通道：参数里的正文就是这一轮的正文，不该只回 tool_calls。 */
function isReplyToolCall(call) {
    return !!call && /(reply|response)/i.test(String(call.name || ""));
}
function replyCallBody(call) {
    if (!call) return "";
    let parsed = null;
    if (call.arguments && typeof call.arguments === "object") {
        parsed = call.arguments;
    } else {
        try { parsed = JSON.parse(call.arguments); } catch (_) { parsed = null; }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const game = typeof parsed.game_content === "string" ? parsed.game_content.trim() : "";
        const extra = typeof parsed.extra === "string" ? parsed.extra.trim() : "";
        let body = "";
        if (game && extra && game.indexOf(extra) < 0) body = game + "\n\n" + extra;
        else if (game) body = game;
        else if (extra) body = extra;
        else body = salvageFromObject(parsed, 0) || "";
        const think = replyThinkOf(parsed);
        if (think) {
            log("reply 参数带思考 key=" + think.key + " chars=" + think.text.length + " 正文=" + body.length + "，已并入正文开头");
            const wrapped = "<" + think.key + ">\n" + think.text + "\n</" + think.key + ">";
            return body ? wrapped + "\n\n" + body : wrapped;
        }
        if (body) return body;
    }
    return typeof call.arguments === "string" ? call.arguments.trim() : "";
}
function replyDelivery(calls) {
    for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index];
        if (!isReplyToolCall(call)) continue;
        const body = replyCallBody(call);
        if (body) return { index, body };
    }
    return null;
}
/** 先导文本与 reply 参数里的正文合并：互相包含时去重，否则按模型输出顺序拼接。 */
function mergeReplyText(text, body) {
    const lead = String(text || "").trim();
    const payload = String(body || "").trim();
    if (!payload) return lead;
    if (!lead) return payload;
    if (payload.indexOf(lead) >= 0) return payload;
    if (lead.indexOf(payload) >= 0) return lead;
    return lead + "\n\n" + payload;
}
/** 上游策略拦截时，正文位置换成一串说明，不是普通 Part：形状是 [4,null,"…"]，正文提取器取不到。 */
const POLICY_TEXT_HINTS = [ "could not be submitted", "blocked by Gemini", "rephrasing the prompt", "Prohibited Use policy" ];
function policyNoticeOf(raw) {
    const source = String(raw || "");
    const scan = /\[[0-9]+,null,"((?:[^"\\]|\\.)*)"\]/g;
    let hit = scan.exec(source);
    while (hit) {
        let text = hit[1];
        try { text = String(JSON.parse('"' + text + '"')); } catch (_) {}
        text = text.trim();
        if (POLICY_TEXT_HINTS.some((needle) => text.indexOf(needle) >= 0)) return text;
        hit = scan.exec(source);
    }
    return "";
}
/**
 * 流式路径专用的兜底正文。客户端读到 error 帧只会弹一个几秒消失的 toast，
 * 气泡本身是空的（用户看到的就是「空回」），所以先发这一句再报错。
 */
const POLICY_BLOCK_BODY = "上游策略拦截：这段提示被判定含敏感词，本次没有生成任何内容。请改写得更含蓄，或缩短上下文后重试。";
/** 与其回一段空正文让客户端以为「模型没说话」，不如把上游的拦截理由当错误交回去。 */
function policyError(shape) {
    log("上游策略拦截：回 400 upstream_policy_block chars=" + String(shape.policyBlock || "").length);
    return httpError(400, "upstream_policy_block", "上游策略拦截：" + shape.policyBlock);
}
function replyShape(raw, toolsAllowed) {
    const text = unwrapJsonReply(extractResponseText(raw));
    const calls = extractFunctionCalls(raw);
    const policyBlock = text ? "" : policyNoticeOf(raw);
    const shaped = (function () {
        const salvageReply = salvageEnabled("reply");
        const salvageNoTools = salvageEnabled("notools");
        const salvageMalformed = salvageEnabled("malformed");
        if (policyBlock) return { text: "", calls: [], salvaged: "", salvageBranch: "", policyBlock };
        if (text || calls.length > 0) {
            // reply 类工具调用携带的就是本轮正文：把它并进 content，并移除这通调用。
            // 否则只声明了 tools 的客户端（Tavern）会收到 content=null + 一个它不认识的
            // soliumbra_reply，界面上就是一条空白回复；bot 的 story_reply 同理。
            // 有先导文本时也要并：模型常见形状是「一句开场」+ 正文全在参数里，
            // 只留 text 会让客户端显示半截，只留参数又会吞掉开场，故按包含关系合并。
            const delivery = salvageReply ? replyDelivery(calls) : null;
            if (delivery) {
                const rest = calls.filter((_, index) => index !== delivery.index);
                const merged = mergeReplyText(text, delivery.body);
                if (text) log("先导文本并入 reply 正文 text=" + text.length + " body=" + delivery.body.length + " merged=" + merged.length);
                return { text: merged, calls: rest, salvaged: "reply", salvageBranch: "reply" };
            }
            // 客户端没声明工具时，这通调用它消费不了：把参数里的正文捞出来当正文交回去。
            // 线上案例：bot 的表情选择小模型不带 tools，却回了 soliumbra_reply 调用，
            // 正文被翻成 tool_calls 后客户端拿到的 content 是空串，这一轮就没表情可贴。
            if (!text && toolsAllowed === false && salvageNoTools) {
                const body = callBodyText(calls[0]);
                if (body) return { text: body, calls: [], salvaged: "无工具", salvageBranch: "notools" };
            }
            return { text, calls, salvaged: "", salvageBranch: "" };
        }
        const malformed = readMalformedStrings(raw);
        if (salvageMalformed) {
            for (const item of malformed) {
                const parsed = parseMalformedCall(item);
                if (parsed && parsed.text) return { text: parsed.text, calls: [], salvaged: parsed.name, salvageBranch: "malformed" };
            }
        }
        // 客户端没声明工具时，这通失败调用不可能被它消费：把调用体当正文交回去。
        // 否则一次纯文本完成（例如 bot 的表情选择小模型）会被翻成 tool_calls、正文全丢。
        if (toolsAllowed === false) {
            if (salvageNoTools) {
                for (const item of malformed) {
                    const parsed = parseMalformedCall(item);
                    const body = parsed && parsed.text ? parsed.text : item.slice(MALFORMED_MARKER.length).trim();
                    if (body) return { text: body, calls: [], salvaged: "无工具", salvageBranch: "notools" };
                }
            }
        } else {
            for (const item of malformed) {
                const call = malformedCallShape(item);
                if (call) return { text: "", calls: [call], salvaged: "", salvageBranch: "" };
            }
        }
        return { text, calls, salvaged: "", salvageBranch: "" };
    })();
    log("响应形状 text=" + shaped.text.length + " calls=" + shaped.calls.map((call) => call.name + "(" + String(call.arguments || "").length + ")").join(",") + " rawLen=" + String(raw).length);
    if (!shaped.text) {
        try {
            const stale = fs.readdirSync("/tmp").filter((entry) => entry.startsWith("relay-shape-")).sort();
            while (stale.length >= 20) {
                const victim = stale.shift();
                try { fs.unlinkSync("/tmp/" + victim); } catch (_) {}
            }
            const dumpPath = "/tmp/relay-shape-" + Date.now() + ".json";
            fs.writeFileSync(dumpPath, JSON.stringify({ calls: shaped.calls, raw: String(raw) }));
            log("空正文落盘 " + dumpPath + " calls=" + shaped.calls.map((call) => call.name).join(","));
        } catch (err) {
            log("空正文落盘失败 " + String(err && err.message));
        }
    }
    return shaped;
}
/**
 * 联网搜索的出处不在正文 Part 里，只能从上游原始响应里捞 URL 折成脚注，
 * 否则客户端只看得到「我查了」却没有来源。
 */
const SEARCH_SOURCE_LIMIT = 5;

// 上游把出处放在 grounding 元数据里：[[重定向链接, 站点域名], ...]，同一段里还夹着
// w3.org 的 SVG 命名空间和 google.com/search 的检索 chip，那些都不是来源。
const SEARCH_SOURCE_NOISE = [ "www.w3.org", "w3.org", "www.google.com/search", "google.com/search" ];

function isSearchNoise(url) {
    return SEARCH_SOURCE_NOISE.some((needle) => url.indexOf(needle) >= 0);
}

function searchSources(raw, text) {
    const found = [];
    const seen = [];
    const source = String(raw || "");
    const pair = /"(https?:\/\/[^"]+)"\s*,\s*"([A-Za-z0-9.-]+\.[A-Za-z]{2,})"/g;
    let hit = pair.exec(source);
    while (hit) {
        const url = hit[1];
        const domain = hit[2];
        if (!isSearchNoise(url) && seen.indexOf(domain) < 0) {
            seen.push(domain);
            found.push({ domain, url });
        }
        if (found.length >= SEARCH_SOURCE_LIMIT) break;
        hit = pair.exec(source);
    }
    if (found.length > 0) return found;
    const loose = /https?:\/\/[^\s"\\]+/g;
    let looseHit = loose.exec(source);
    while (looseHit) {
        const url = looseHit[0].replace(/[),.;]+$/, "");
        if (!isSearchNoise(url) && text.indexOf(url) < 0 && seen.indexOf(url) < 0) {
            seen.push(url);
            found.push({ domain: "", url });
        }
        if (found.length >= SEARCH_SOURCE_LIMIT) break;
        looseHit = loose.exec(source);
    }
    return found;
}

function withSearchSources(shape, raw, wanted) {
    if (!wanted || !shape || !shape.text) return shape;
    try {
        const stale = fs.readdirSync("/tmp").filter((entry) => entry.startsWith("relay-search-")).sort();
        while (stale.length >= 5) {
            const victim = stale.shift();
            try { fs.unlinkSync("/tmp/" + victim); } catch (_) {}
        }
        const dumpPath = "/tmp/relay-search-" + Date.now() + ".json";
        fs.writeFileSync(dumpPath, String(raw));
        log("搜索原文落盘 " + dumpPath);
    } catch (err) {
        log("搜索原文落盘失败 " + String(err && err.message));
    }
    const sources = searchSources(raw, shape.text);
    if (sources.length === 0) return shape;
    shape.text = shape.text + "\n\n参考来源：\n" + sources.map((item) => (item.domain ? "- " + item.domain + " " : "- ") + item.url).join("\n");
    log("搜索来源 count=" + sources.length + " domains=" + sources.map((item) => item.domain || "-").join(","));
    return shape;
}
function toolCallDeltasOf(calls) {
    return calls.map((call, index) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments }
    }));
}

function toolCallsPayloadOf(calls) {
    return calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }));
}

function buildReplyMessage(shape) {
    if (shape.calls.length === 0) return { role: "assistant", content: shape.text };
    return { role: "assistant", content: shape.text ? shape.text : null, tool_calls: toolCallsPayloadOf(shape.calls) };
}

function extractResponseText(raw) {
    const root = parseLooseJson(raw);
    if (root == null) return "";
    const out = [];
    const walk = (node) => {
        if (!Array.isArray(node)) return;
        if (isContentNode(node)) {
            for (const part of node[0]) {
                const text = partText(part);
                if (text) out.push(text);
            }
            return;
        }
        for (const child of node) walk(child);
    };
    walk(root);
    return out.join("");
}

/**
 * 图片在响应的 Part[2]：inlineData = [mime, base64]。递归找「两项、首项 image/*、次项很长」
 * 的数组——不按固定层数取，免得响应外面多套几层就失效。
 */
function extractInlineImages(raw) {
    const root = parseLooseJson(raw);
    if (root == null) return [];
    const found = [];
    const walk = (node) => {
        if (!Array.isArray(node)) return;
        if (node.length === 2 && typeof node[0] === "string" && /^image\//i.test(node[0]) && typeof node[1] === "string" && node[1].length > 256) {
            found.push({ mime: node[0], base64: node[1] });
            return;
        }
        for (const child of node) walk(child);
    };
    walk(root);
    return found;
}

/** 从响应 JSON 中读出 token 用量（usageMetadata 的 [输入, 输出, 总数]） */
function extractUsage(raw) {
    const root = parseLooseJson(raw);
    if (root == null) return { inputTokens: null, outputTokens: null, cachedTokens: 0, reasoningTokens: 0 };
    let usage = { inputTokens: null, outputTokens: null, cachedTokens: 0, reasoningTokens: 0 };
    const walk = (node) => {
        if (!Array.isArray(node)) return;
        const meta = node[2];
        if (Array.isArray(meta) && Number.isSafeInteger(meta[0]) && meta[0] >= 0) {
            // chunk[2] 是 usage：0 提示词 / 1 可见输出 / 2 总数 / 3 缓存命中 / 9 思考 token。
            // OpenAI 的 completion_tokens 含推理，所以把思考 token 加回去。
            const visible = Number.isSafeInteger(meta[1]) ? meta[1] : 0;
            const cached = Number.isSafeInteger(meta[3]) ? meta[3] : 0;
            const reasoning = Number.isSafeInteger(meta[9]) ? meta[9] : 0;
            usage = { inputTokens: meta[0], outputTokens: visible + reasoning, cachedTokens: cached, reasoningTokens: reasoning };
        }
        for (const child of node) walk(child);
    };
    walk(root);
    return usage;
}

/**
 * OpenAI 形状的 usage。缓存与思考 token 只在非零时补子对象，老客户端读到的仍是原来三个数。
 */
function usagePayload(usage) {
    const prompt = usage.inputTokens ?? 0;
    const completion = usage.outputTokens ?? 0;
    const payload = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
    if (usage.cachedTokens) payload.prompt_tokens_details = { cached_tokens: usage.cachedTokens };
    if (usage.reasoningTokens) payload.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
    return payload;
}

/* ═══════════════════════════ 流式文本抽取 ═══════════════════════════
 * 上游响应是「一个持续增长的大 JSON 文档」，不能直接 JSON.parse 中间态。
 * 这里做一个小型流式扫描器：识别 protobuf-JSON 里的 content 节点 [parts, role]，
 * 把它们下面的 part[0] 字符串逐个吐出来，用于 OpenAI 流式输出。
 * 收尾时会用整包 JSON 解析结果做一次校正。
 */

class TextStreamScanner {
    constructor(onText) {
        this.onText = onText;
        this.buffer = "";
        this.pos = 0;
        this.root = { type: "root", state: "value", index: -1 };
        this.stack = [ this.root ];
        this.pending = new Map();
        this.emittedLength = 0;
        this.emittedText = "";
    }

    get emitted() {
        return this.emittedText;
    }

    push(chunk) {
        if (typeof chunk !== "string" || !chunk) return;
        this.buffer += chunk;
        try {
            this.pump(false);
        } catch (_) {}
        if (this.buffer.length > 8 * 1024 * 1024) {
            // 内存保护：丢弃已扫描内容
            this.buffer = this.buffer.slice(this.pos);
            this.pos = 0;
        }
    }

    end() {
        try {
            this.pump(true);
        } catch (_) {}
        for (const list of this.pending.values()) {
            for (const item of list) this.emit(item);
        }
        this.pending.clear();
        return this.emittedText;
    }

    emit(text) {
        if (!text) return;
        this.emittedText += text;
        this.emittedLength = this.emittedText.length;
        try { this.onText(text); } catch (_) {}
    }

    rollback(index) {
        this.pos = index;
    }

    pump(final) {
        while (this.pos < this.buffer.length) {
            const start = this.pos;
            const ch = this.buffer[this.pos];
            if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
                this.pos += 1;
                continue;
            }
            const frame = this.stack[this.stack.length - 1];
            if (frame.state === "after") {
                if (ch === ",") {
                    frame.state = "value";
                    this.pos += 1;
                    continue;
                }
                if (ch === "]" && frame.type === "array") {
                    this.stack.pop();
                    this.pos += 1;
                    continue;
                }
                // 意外字符：跳过，避免卡死
                this.pos += 1;
                continue;
            }
            if (frame.state === "done") {
                this.pos += 1;
                continue;
            }
            if (ch === "]") {
                if (frame.type === "array") {
                    this.stack.pop();
                    this.pos += 1;
                    continue;
                }
                this.pos += 1;
                continue;
            }
            if (ch === "[") {
                frame.index += 1;
                this.stack.push({ type: "array", state: "value", index: -1, role: null, parent: frame });
                this.pos += 1;
                continue;
            }
            if (ch === "{") {
                const skipped = this.skipObject(this.pos);
                if (skipped < 0) {
                    this.rollback(start);
                    if (final) this.pos = this.buffer.length;
                    return;
                }
                frame.index += 1;
                frame.state = "after";
                this.pos = skipped;
                continue;
            }
            if (ch === "\"") {
                const end = this.scanString(this.pos);
                if (end < 0) {
                    this.rollback(start);
                    if (final) this.pos = this.buffer.length;
                    return;
                }
                const raw = this.buffer.slice(this.pos + 1, end);
                frame.index += 1;
                frame.state = "after";
                this.pos = end + 1;
                this.handleString(frame, frame.index, decodeJsonString(raw));
                continue;
            }
            const end = this.scanToken(this.pos);
            if (end < 0) {
                this.rollback(start);
                if (final) this.pos = this.buffer.length;
                return;
            }
            const token = this.buffer.slice(this.pos, end).trim();
            frame.index += 1;
            if (frame.index === 0 && token === "null") frame.firstNull = true;
            frame.state = "after";
            this.pos = end;
        }
    }

    scanString(start) {
        let i = start + 1;
        while (i < this.buffer.length) {
            const ch = this.buffer[i];
            if (ch === "\\") {
                i += 2;
                continue;
            }
            if (ch === "\"") return i;
            i += 1;
        }
        return -1;
    }

    scanToken(start) {
        let i = start;
        while (i < this.buffer.length) {
            const ch = this.buffer[i];
            if (ch === "," || ch === "]" || ch === "}" || ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
                return i;
            }
            i += 1;
        }
        return -1;
    }

    skipObject(start) {
        let depth = 0;
        let inString = false;
        for (let i = start; i < this.buffer.length; i += 1) {
            const ch = this.buffer[i];
            if (inString) {
                if (ch === "\\") i += 1;
                else if (ch === "\"") inString = false;
                continue;
            }
            if (ch === "\"") inString = true;
            else if (ch === "{") depth += 1;
            else if (ch === "}") {
                depth -= 1;
                if (depth === 0) return i + 1;
            }
        }
        return -1;
    }

    handleString(frame, index, text) {
        if (!text) return;
        // 新版 part = [null, "文本"]：索引 0 已是 null，索引 1 就是正文
        if (frame.type === "array" && index === 1 && frame.firstNull) {
            this.acceptPartText(frame, text);
            return;
        }
        if (frame.type === "array" && index === 1 && (text === "model" || text === "user") && frame.parent) {
            frame.role = text;
            const waiting = this.pending.get(frame);
            if (waiting) {
                this.pending.delete(frame);
                for (const item of waiting) this.emit(item);
            }
            return;
        }
        // 旧格式 ["文本"] 不再当正文：函数调用的 [name, args, id] 和参数表的 [键, 值] 也会命中这里，
        // 流里就会漏出一句 "game_content"。正文实际走 [null, "文本"] 那条分支。
    }

    acceptPartText(frame, text) {
        const parts = frame.parent;
        if (!parts || parts.type !== "array" || parts.index !== 0) return;
        const content = parts.parent;
        if (!content || content.type !== "array") return;
        if (content.role) {
            this.emit(text);
            return;
        }
        const list = this.pending.get(content) || [];
        list.push(text);
        this.pending.set(content, list);
    }
}

function decodeJsonString(raw) {
    if (!raw.includes("\\")) return raw;
    try {
        return JSON.parse(`"${raw}"`);
    } catch (_) {
        return raw;
    }
}

/* ═══════════════════════════ 用户脚本分发 ═══════════════════════════ */

const scriptCache = { mtimeMs: 0, text: "", version: "" };

function loadUserscript() {
    let stat;
    try {
        stat = fs.statSync(config.userscriptPath);
    } catch (_) {
        return null;
    }
    if (scriptCache.mtimeMs !== stat.mtimeMs) {
        const text = fs.readFileSync(config.userscriptPath, "utf8");
        scriptCache.mtimeMs = stat.mtimeMs;
        scriptCache.text = text;
        scriptCache.version = (text.match(/^\/\/\s*@version\s+(\S+)\s*$/m) || [])[1] || SERVER_VERSION;
    }
    return { text: scriptCache.text, version: scriptCache.version };
}

function originFor(req) {
    if (config.publicOrigin) return config.publicOrigin;
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const proto = forwardedProto || (req.socket && req.socket.encrypted ? "https" : "http");
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    if (!host) return "";
    return `${proto}://${host}`;
}

function stampedUserscript(req) {
    const script = loadUserscript();
    if (!script) return null;
    const origin = originFor(req);
    if (!origin) return script.text;
    return script.text.split("https://HOST").join(origin);
}

/* ═══════════════════════════ 状态页 ═══════════════════════════ */

function statusPage(req) {
    const origin = originFor(req) || "http://127.0.0.1:" + config.port;
    const script = loadUserscript();
    const connected = allExecutors().map((executor) => executor.describe());
    const rows = connected.length
        ? connected
              .map(
                  (item) => `<tr><td>${escapeHtml(item.apiKey)}</td><td>${escapeHtml(item.clientVersion)}</td>` +
                      `<td>${item.connectedSeconds}s</td><td>${item.requestsServed} / ${item.requestsFailed}</td></tr>`
              )
              .join("")
        : `<tr><td colspan="4" class="empty">暂无执行器连接</td></tr>`;
    const models = effectiveModels();
    const latestReport = latestModelReport();
    const reported = latestReport !== null;
    const modelsFrom = reported
        ? `用户脚本上报（最近一次 ${escapeHtml(maskKey(latestReport.apiKey))}，${escapeHtml(new Date(latestReport.updatedAt).toISOString())}；共 ${modelReports.size} 个执行器视图，合并 ${models.length} 个）`
        : ".env 的 MODELS 回落清单（还没收到执行器上报）";
    const modelChips = models.map((name) => `<code>${escapeHtml(name)}</code>`).join(" ");
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Playground 执行器反代服务</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
         background: #0d1117; color: #e6edf3; }
  main { max-width: 860px; margin: 0 auto; padding: 40px 20px 80px; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p.sub { color: #8b949e; margin: 0 0 28px; }
  section { border: 1px solid #21262d; border-radius: 10px; padding: 18px 20px; margin-bottom: 18px; background: #11161d; }
  h2 { font-size: 15px; margin: 0 0 12px; color: #c9d1d9; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #21262d; }
  th { color: #8b949e; font-weight: 500; }
  td.empty { color: #8b949e; text-align: center; padding: 16px; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  pre { background: #0b0f14; border: 1px solid #21262d; border-radius: 8px; padding: 12px; overflow: auto; font-size: 12.5px; }
  a { color: #58a6ff; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; background: #1f6feb33; border: 1px solid #1f6feb66; color: #79c0ff; }
</style>
</head>
<body>
<main>
  <h1>Playground 执行器反代服务 <span class="pill">v${escapeHtml(script ? script.version : SERVER_VERSION)}</span></h1>
  <p class="sub">浏览器侧执行器把已登录 AI Studio 的页面能力借给本服务；外部应用通过本服务调用 Gemini。</p>

  <section>
    <h2>运行状态</h2>
    <table>
      <tr><th>Key</th><th>客户端版本</th><th>已连接</th><th>成功 / 失败</th></tr>
      ${rows}
    </table>
  </section>

  <section>
    <h2>模型清单 <span class="pill">${models.length} 个</span></h2>
    <p>来源：${modelsFrom}</p>
    <p>${modelChips}</p>
    <p>
      <button id="refresh-models" type="button">让执行器重新上报</button>
      <span id="refresh-result"></span>
    </p>
    <p class="sub">清单来自浏览器里开着的 AI Studio 页面；收不到上报时回落到 .env 的 MODELS。转发不按名单拦截。</p>
  </section>

  <section>
    <h2>1. 安装用户脚本</h2>
    <p>安装 <a href="${escapeHtml(origin)}${USERSCRIPT_ROUTE}.user.js">playground-executor.user.js</a>
       （脚本内已经指向 <code>${escapeHtml(origin)}</code>），然后打开
       <a href="https://aistudio.google.com/prompts" target="_blank" rel="noopener">AI Studio 临时聊天</a>，
       在右侧「服务器地址」填 <code>${escapeHtml(origin)}</code>，填入 API Key 后点「连接」。</p>
  </section>

  <section>
    <h2>2. 调用接口</h2>
    <pre>curl ${escapeHtml(origin)}/v1/chat/completions \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "content-type: application/json" \\
  -d '{"model":"gemini-3.8-flash","messages":[{"role":"user","content":"你好"}]}'</pre>
    <pre>curl ${escapeHtml(origin)}/api/playground/execute \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "content-type: application/json" \\
  -d '{"model":"gemini-3.8-flash","requestBody":["models/gemini-3.8-flash",[[[null,"你好"]],"user"],null,null,null],"stream":false}'</pre>
  </section>

  <section>
    <h2>3. 环境变量</h2>
    <pre>PORT=8787
BIND_ADDR=0.0.0.0
PUBLIC_ORIGIN=${escapeHtml(origin)}
API_KEYS=your-secret-key-1,your-secret-key-2
MIN_CLIENT_VERSION=0.1.20
REQUEST_TIMEOUT_MS=300000
MAX_PENDING_PER_KEY=4
MODELS=gemini-3.8-flash,gemini-4-argon    # 只在收不到执行器上报时兜底</pre>
  </section>
</main>
<script>
  (function () {
    var button = document.getElementById("refresh-models");
    var out = document.getElementById("refresh-result");
    if (!button) return;
    button.addEventListener("click", async function () {
      var key = prompt("API Key");
      if (!key) return;
      var base = location.pathname.endsWith("/") ? location.pathname : location.pathname + "/";
      out.textContent = "已请求…";
      try {
        var res = await fetch(base + "admin/models/refresh", {
          method: "POST",
          headers: { authorization: "Bearer " + key }
        });
        var body = await res.json();
        out.textContent = res.ok
          ? "已问 " + body.asked + " 个执行器，几秒后刷新本页看结果"
          : "失败：" + ((body.error && body.error.message) || res.status);
      } catch (err) {
        out.textContent = "失败：" + err;
      }
    });
  })();
</script>
</body>
</html>`;
}

function escapeHtml(text) {
    return String(text == null ? "" : text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/* ═══════════════════════════ HTTP 路由 ═══════════════════════════ */

async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    let pathname = url.pathname.replace(/\/+$/, "") || "/";
    // 两条入口：/v1、/v1beta 是 WAA 直连；前面加 /page 的那一套交给浏览器执行器。
    let requestMode = "waa";
    if (/^\/page\/(v1|v1beta)(\/|$)/.test(pathname)) {
        pathname = pathname.slice("/page".length);
        requestMode = "executor";
    }
    req.pgMode = requestMode;

    if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
    }

    if (pathname === "/" && req.method === "GET") {
        const html = statusPage(req);
        res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store"
        });
        res.end(html);
        return;
    }

    if (pathname === "/healthz" || pathname === "/api/playground/health") {
        sendJson(res, 200, {
            ok: true,
            version: SERVER_VERSION,
            executors: allExecutors().map((executor) => executor.describe()),
            models: {
                count: effectiveModels().length,
                origin: modelReports.size ? "executor" : "env",
                updatedAt: modelReports.size ? latestModelReport().updatedAt : 0,
                reports: modelReports.size
            },
            pending: pendingRequests.size,
            pool: poolSnapshot(),
            upstream: {
                mode: WAA_MODE ? "waa" : "page",
                cookies: waaCookies.count,
                accounts: waaAccountsSummary(),
                signerReady: Boolean(waaSigner.child && waaSigner.ready)
            },
            minClientVersion: config.minClientVersion
        });
        return;
    }

    if (pathname === `${USERSCRIPT_ROUTE}.user.js` || pathname === `${USERSCRIPT_ROUTE}.meta.js`) {
        const text = pathname.endsWith(".meta.js")
            ? `// ==UserScript==\n// @version ${(loadUserscript() || {}).version || SERVER_VERSION}\n// ==/UserScript==\n`
            : stampedUserscript(req);
        if (!text) {
            sendJson(res, 500, { error: { code: "userscript_missing", message: "服务器上找不到用户脚本文件" } });
            return;
        }
        res.writeHead(200, {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-cache",
            "content-length": Buffer.byteLength(text)
        });
        res.end(text);
        return;
    }

    if (pathname === "/api/playground/execute") {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        await handleExecute(req, res);
        return;
    }

    if (pathname === "/v1/chat/completions") {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        await handleChatCompletions(req, res);
        return;
    }

    if (pathname === "/v1/images/generations") {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        await handleImageGenerations(req, res);
        return;
    }

    if (pathname === "/v1/audio/speech") {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        await handleSpeech(req, res);
        return;
    }

    if (pathname === "/admin/errors") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminErrors(req, res, url);
        return;
    }

    if (pathname === "/admin/usage") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminUsage(req, res, url);
        return;
    }

    if (pathname === "/admin/models") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminModels(req, res, url);
        return;
    }

    if (pathname === "/admin/models/refresh") {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        handleAdminModelsRefresh(req, res, url);
        return;
    }

    if (pathname === "/admin" || pathname === "/admin/") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        const html = loadAdminPage();
        if (!html) {
            sendJson(res, 503, { error: { code: "admin_page_missing", message: "服务器上没有 admin.html" } });
            return;
        }
        res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-length": Buffer.byteLength(html)
        });
        res.end(html);
        return;
    }

    if (pathname === "/admin/api/session") {
        handleAdminSession(req, res);
        return;
    }

    if (pathname === "/admin/api/login") {
        await handleAdminLogin(req, res);
        return;
    }

    if (pathname === "/admin/api/logout") {
        handleAdminLogout(req, res);
        return;
    }

    if (pathname === "/admin/api/password") {
        await handleAdminPassword(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminAccounts(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/add") {
        await handleAdminAccountAdd(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/update") {
        await handleAdminAccountUpdate(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/remove") {
        await handleAdminAccountRemove(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/activate") {
        await handleAdminAccountActivate(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/inbox") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminAccountsInbox(req, res, url);
        return;
    }

    if (pathname === "/admin/api/accounts/import") {
        await handleAdminAccountImport(req, res, url);
        return;
    }

    if (pathname === "/admin/api/alerts") {
        if (req.method === "POST") await handleAdminAlertsSet(req, res, url);
        else handleAdminAlerts(req, res, url);
        return;
    }

    if (pathname === "/admin/api/alerts/test") {
        await handleAdminAlertTest(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keepalive") {
        if (req.method === "POST") await handleAdminKeepaliveSet(req, res, url);
        else handleAdminKeepalive(req, res, url);
        return;
    }

    if (pathname === "/admin/api/features") {
        if (req.method === "POST") await handleAdminFeaturesSet(req, res, url);
        else handleAdminFeatures(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminKeys(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys/add") {
        await handleAdminKeyAdd(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys/update") {
        await handleAdminKeyUpdate(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys/remove") {
        await handleAdminKeyRemove(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys/public/generate") {
        await handleAdminPublicKeyGenerate(req, res, url);
        return;
    }

    if (pathname === "/admin/api/keys/public/update") {
        await handleAdminPublicKeyUpdate(req, res, url);
        return;
    }

    if (pathname === "/admin/api/overview") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminOverview(req, res, url);
        return;
    }

    if (pathname === "/admin/api/requests") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminRequests(req, res, url);
        return;
    }

    if (pathname === "/admin/api/logs") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminLogs(req, res, url);
        return;
    }

    if (pathname === "/admin/api/config") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleAdminConfig(req, res, url);
        return;
    }

    if (pathname === "/panel" || pathname === "/panel/") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        const html = loadPanelPage();
        if (!html) {
            sendJson(res, 503, { error: { code: "panel_page_missing", message: "服务器上没有 panel.html" } });
            return;
        }
        res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-length": Buffer.byteLength(html)
        });
        res.end(html);
        return;
    }

    if (pathname === "/me/api/accounts") {
        if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 GET" } });
            return;
        }
        handleMeAccounts(req, res, url);
        return;
    }

    if (pathname === "/me/api/accounts/add") {
        await handleMeAccountAdd(req, res, url);
        return;
    }

    if (pathname === "/me/api/accounts/update") {
        await handleMeAccountUpdate(req, res, url);
        return;
    }

    if (pathname === "/me/api/accounts/remove") {
        await handleMeAccountRemove(req, res, url);
        return;
    }

    if (pathname === "/me/api/accounts/activate") {
        await handleMeAccountActivate(req, res, url);
        return;
    }

    if (pathname === "/me/api/accounts/share") {
        await handleMeAccountShare(req, res, url);
        return;
    }

    if (pathname === "/v1/models") {
        // 清单优先用执行器上报的那份（页面上的真实模型），没有上报才回落到 .env。
        const models = effectiveModels();
        const data = models.flatMap((model) => [
            { id: model, object: "model", created: 0, owned_by: "playground-relay" },
            { id: FAKE_STREAM_PREFIX + model, object: "model", created: 0, owned_by: "playground-relay" }
        ]);
        if (models.indexOf(IMAGE_MODEL) < 0) {
            data.push({ id: IMAGE_MODEL, object: "model", created: 0, owned_by: "playground-relay" });
        }
        sendJson(res, 200, { object: "list", data });
        return;
    }

    // 原生 Gemini 入口：客户端按 Gemini 协议打进来，内部翻成 /v1/chat/completions 走同一条链路。
    if (pathname === "/v1beta/models" && req.method === "GET") {
        sendGeminiModels(res);
        return;
    }

    const geminiCall = GEMINI_CALL_RE.exec(pathname);
    if (geminiCall) {
        if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 POST" } });
            return;
        }
        await handleGeminiCall(req, res, geminiCall);
        return;
    }

    sendJson(res, 404, { error: { code: "not_found", message: `未找到 ${pathname}` } });
}

/**
 * GET /admin/errors?limit=N：最近失败的环形缓冲快照（新 → 旧）。
 * 鉴权失败直接回 401、不走 httpError，免得读缓冲的动作把自己写进缓冲。
 */
function handleAdminErrors(req, res, url) {
    if (!adminAuthed(req, res, url)) return;
    sendJson(res, 200, recentErrorFeed(url.searchParams.get("limit")));
}

/**
 * GET /admin/usage：按 Key 的累计用量（进程内，重启清零）。
 * 鉴权同 /admin/errors：失败直接回 401，不写进报错缓冲。
 */
function handleAdminUsage(req, res, url) {
    if (!adminAuthed(req, res, url)) return;
    sendJson(res, 200, usageFeed());
}

/**
 * GET /admin/models：当前生效的模型清单与来源（executor = 用户脚本上报，env = .env 回落）。
 */
function handleAdminModels(req, res, url) {
    if (!adminAuthed(req, res, url)) return;
    const latestReport = latestModelReport();
    sendJson(res, 200, {
        origin: reportedModelNames().length ? "executor" : "env",
        updatedAt: latestReport ? latestReport.updatedAt : 0,
        reportedBy: latestReport ? maskKey(latestReport.apiKey) : "",
        models: effectiveModels(),
        envModels: config.models,
        sources: latestReport ? latestReport.sources : null,
        reports: modelReportList()
    });
}

/**
 * POST /admin/models/refresh：让在线执行器立刻重扫页面并重新上报。
 * 浏览器侧是异步的，接口只回「问了几个人」，结果要看下一次 GET /admin/models。
 */
function handleAdminModelsRefresh(req, res, url) {
    if (!adminAuthed(req, res, url)) return;
    let asked = 0;
    for (const executor of allExecutors()) {
        try {
            executor.send({ type: "models-request" });
            asked += 1;
        } catch (_) {}
    }
    log(`请求执行器上报模型清单 asked=${asked} key=${maskKey(apiKey)}`);
    sendJson(res, 200, {
        ok: true,
        asked,
        hint: asked ? "浏览器侧扫描是异步的，几秒后再 GET /admin/models。" : "当前没有在线执行器。"
    });
}

/* ═══════════════════════ 后台页面（/admin） ═══════════════════════ */

let adminPageCache = { text: "", mtimeMs: -1 };

/** 页面留在镜像外的盘上：改版式不用重编镜像，mtime 变了才重读。读不到回空串由调用方决定状态码。 */
function loadAdminPage() {
    try {
        const stat = fs.statSync(config.adminPagePath);
        if (adminPageCache.text && adminPageCache.mtimeMs === stat.mtimeMs) return adminPageCache.text;
        const text = fs.readFileSync(config.adminPagePath, "utf8");
        adminPageCache = { text, mtimeMs: stat.mtimeMs };
        return text;
    } catch (error) {
        if (error && error.code !== "ENOENT") log("后台页面读取失败 " + config.adminPagePath + " " + String((error && error.message) || ""));
        return "";
    }
}

let panelPageCache = { text: "", mtimeMs: -1 };

/** 用户面板同样放盘上，和后台页面一个套路。 */
function loadPanelPage() {
    try {
        const stat = fs.statSync(config.panelPagePath);
        if (panelPageCache.text && panelPageCache.mtimeMs === stat.mtimeMs) return panelPageCache.text;
        const text = fs.readFileSync(config.panelPagePath, "utf8");
        panelPageCache = { text, mtimeMs: stat.mtimeMs };
        return text;
    } catch (error) {
        if (error && error.code !== "ENOENT") log("用户面板读取失败 " + config.panelPagePath + " " + String((error && error.message) || ""));
        return "";
    }
}

/* ── 后台口令：独立于 API Key ─────────────────────────────────────────────
 * 口令只存 scrypt 摘要，落在盘上（/data 优先，重建镜像不丢）；首次启动生成随机口令并打一行日志，
 * 登录换 HttpOnly Cookie 会话（进程内，重启失效），登录后可在面板里改口令。
 * API Key 仍然能调 /admin/* 接口，bot 的轮询不受影响。
 */

const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const ADMIN_COOKIE = "pg_admin";
const ADMIN_PASSWORD_MIN = 8;
const ADMIN_PASSWORD_MAX = 128;
const ADMIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const ADMIN_FAIL_LIMIT = 8;

/** token → 过期时间戳 */
const adminSessions = new Map();
/** ip → { count, until } */
const adminFailures = new Map();

const adminAuthPath = (() => {
    const custom = String(process.env.ADMIN_AUTH_PATH || "").trim();
    if (custom) return path.resolve(custom);
    try {
        if (fs.statSync("/data").isDirectory()) return "/data/admin-auth.json";
    } catch (_) {}
    return path.join(__dirname, "admin-auth.json");
})();

/** 明文镜像：口令只存 scrypt 摘要，容器日志又会随 recreate 消失，所以另存一份 0600 明文供人取。 */
const adminPasswordPath = path.join(path.dirname(adminAuthPath), "admin-password.txt");

let adminAuth = null;

function adminHash(password, salt) {
    return crypto.scryptSync(String(password), String(salt), 32, { N: 16384, r: 8, p: 1 }).toString("hex");
}

function loadAdminAuth() {
    if (adminAuth) return adminAuth;
    try {
        const raw = JSON.parse(fs.readFileSync(adminAuthPath, "utf8"));
        if (raw && typeof raw.salt === "string" && typeof raw.hash === "string") {
            adminAuth = { salt: raw.salt, hash: raw.hash, updatedAt: Number(raw.updatedAt) || 0 };
        }
    } catch (_) {}
    return adminAuth;
}

function writeAdminAuth(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const record = { salt, hash: adminHash(password, salt), updatedAt: now() };
    const dir = path.dirname(adminAuthPath);
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    fs.writeFileSync(adminAuthPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    adminAuth = record;
    try {
        fs.writeFileSync(adminPasswordPath, String(password) + "\n", { mode: 0o600 });
    } catch (error) {
        // 镜像写不进去不影响登录：摘要已经落盘了。
        log("明文口令镜像写入失败 " + adminPasswordPath + " " + String((error && error.message) || error));
    }
    return record;
}

/** 没有口令文件就现生成一个随机初始口令，只在日志里出现这一次。 */
function ensureAdminAuth() {
    if (loadAdminAuth()) {
        try {
            if (!fs.existsSync(adminPasswordPath)) log("后台口令文件已存在但明文镜像缺失（" + adminPasswordPath + "），口令找不回来：忘了就跑 deploy.sh --reset-password");
        } catch (_) {}
        return "";
    }
    const initial = crypto.randomBytes(9).toString("base64url");
    try {
        writeAdminAuth(initial);
    } catch (error) {
        // 盘写不动也不能让服务起不来：退回只认 API Key，并在日志里说清楚。
        log("后台口令生成失败（" + adminAuthPath + " 不可写：" + String((error && error.message) || error) + "），本次只接受 API Key 登录");
        return "";
    }
    log("后台口令已生成 初始口令=" + initial + " 文件=" + adminAuthPath + " 明文=" + adminPasswordPath + " 登录后请在面板「配置 → 口令」里改掉");
    return initial;
}

function adminPasswordMatches(password) {
    const record = loadAdminAuth();
    if (!record || !password) return false;
    const candidate = Buffer.from(adminHash(password, record.salt), "hex");
    const known = Buffer.from(record.hash, "hex");
    return candidate.length === known.length && crypto.timingSafeEqual(candidate, known);
}

function adminCookieToken(req) {
    const header = String(req.headers.cookie || "");
    for (const part of header.split(";")) {
        const idx = part.indexOf("=");
        if (idx < 0) continue;
        if (part.slice(0, idx).trim() !== ADMIN_COOKIE) continue;
        return part.slice(idx + 1).trim();
    }
    return "";
}

function adminSessionOf(req) {
    const token = adminCookieToken(req);
    if (!token) return "";
    const expiresAt = adminSessions.get(token);
    if (!expiresAt) return "";
    if (expiresAt <= now()) {
        adminSessions.delete(token);
        return "";
    }
    return token;
}

function adminCookieHeader(token, maxAgeSeconds) {
    return ADMIN_COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds;
}

function startAdminSession() {
    if (adminSessions.size > 64) {
        const edge = now();
        for (const [token, expiresAt] of adminSessions) if (expiresAt <= edge) adminSessions.delete(token);
    }
    const token = crypto.randomBytes(24).toString("hex");
    adminSessions.set(token, now() + ADMIN_SESSION_MS);
    return token;
}

/** 取真实来源：Cloudflare 的 cf-connecting-ip 最准，其次 x-real-ip，再退 X-Forwarded-For 第一跳，最后看 socket。 */
function adminClientIp(req) {
    const direct = String(req.headers["cf-connecting-ip"] || "").trim();
    if (direct) return direct;
    const real = String(req.headers["x-real-ip"] || "").trim();
    if (real) return real;
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return forwarded || String((req.socket && req.socket.remoteAddress) || "");
}

/** 未解除的锁定还剩几秒；顺带把过期的记录清掉。 */
function adminLockSeconds(ip) {
    const entry = adminFailures.get(ip);
    if (!entry || !entry.until) return 0;
    const left = Math.ceil((entry.until - now()) / 1000);
    if (left <= 0) {
        adminFailures.delete(ip);
        return 0;
    }
    return left;
}

function adminNoteFailure(ip) {
    const entry = adminFailures.get(ip) || { count: 0, until: 0 };
    entry.count += 1;
    if (entry.count >= ADMIN_FAIL_LIMIT) {
        entry.count = 0;
        entry.until = now() + ADMIN_FAIL_WINDOW_MS;
        log("后台口令连续试错，已锁定 ip=" + ip + " 时长=" + Math.round(ADMIN_FAIL_WINDOW_MS / 1000) + "s");
    }
    adminFailures.set(ip, entry);
}

/** 后台接口共用鉴权：Cookie 会话或 API Key 均可；返回身份标记，失败时已经写过响应并返回空串。 */
function adminAuthed(req, res, url) {
    if (adminSessionOf(req)) return "session";
    const apiKey = keyFromRequest(req, url);
    if (!apiKey) {
        sendJson(res, 401, { error: { code: "api_key_required", message: "缺少口令或 API Key" } });
        return "";
    }
    if (!keyAllowed(apiKey)) {
        sendJson(res, 401, { error: { code: "api_key_rejected", message: "口令或 API Key 无效" } });
        return "";
    }
    return apiKey;
}

function clampFeedLimit(value, max) {
    const n = Number.parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(n)) return max;
    return Math.min(max, Math.max(1, n));
}

function adminMethodGuard(req, res, method) {
    if (req.method === method) return true;
    sendJson(res, 405, { error: { code: "method_not_allowed", message: "请使用 " + method } });
    return false;
}

/** GET /admin/api/session：页面用它判断当前标签页是否已登录（Cookie 对 JS 不可见，只能问服务端）。 */
function handleAdminSession(req, res) {
    if (!adminMethodGuard(req, res, "GET")) return;
    const record = loadAdminAuth();
    sendJson(res, 200, {
        authenticated: Boolean(adminSessionOf(req)),
        passwordUpdatedAt: record ? record.updatedAt : 0,
        sessionSeconds: Math.round(ADMIN_SESSION_MS / 1000)
    });
}

/** POST /admin/api/login {password}：口令换会话 Cookie；同一 IP 连续试错会被锁 5 分钟。 */
async function handleAdminLogin(req, res) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const ip = adminClientIp(req);
    const locked = adminLockSeconds(ip);
    if (locked > 0) {
        sendJson(res, 429, { error: { code: "too_many_attempts", message: "试错次数太多，" + locked + " 秒后再试" } });
        return;
    }
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const password = String((body && body.password) || "");
    if (!password) {
        sendJson(res, 400, { error: { code: "password_required", message: "请输入口令" } });
        return;
    }
    if (!adminPasswordMatches(password)) {
        adminNoteFailure(ip);
        log("后台登录失败 ip=" + ip + " 原因=口令不对");
        sendJson(res, 401, { error: { code: "password_rejected", message: "口令不对" } });
        return;
    }
    adminFailures.delete(ip);
    const token = startAdminSession();
    log("后台登录成功 ip=" + ip);
    sendJson(res, 200, { ok: true, sessionSeconds: Math.round(ADMIN_SESSION_MS / 1000) }, {
        "set-cookie": adminCookieHeader(token, Math.round(ADMIN_SESSION_MS / 1000))
    });
}

/** POST /admin/api/logout：销毁会话并清 Cookie。 */
function handleAdminLogout(req, res) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const token = adminSessionOf(req);
    if (token) adminSessions.delete(token);
    sendJson(res, 200, { ok: true }, { "set-cookie": adminCookieHeader("", 0) });
}

/** POST /admin/api/password {current,next}：改口令，其余标签页的会话一并失效。 */
async function handleAdminPassword(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const who = adminAuthed(req, res, url);
    if (!who) return;
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const current = String((body && body.current) || "");
    const next = String((body && body.next) || "");
    if (!adminPasswordMatches(current)) {
        log("改口令失败 原因=当前口令不对");
        sendJson(res, 401, { error: { code: "password_rejected", message: "当前口令不对" } });
        return;
    }
    if (next.length < ADMIN_PASSWORD_MIN) {
        sendJson(res, 400, { error: { code: "password_too_short", message: "新口令至少 " + ADMIN_PASSWORD_MIN + " 位" } });
        return;
    }
    if (next.length > ADMIN_PASSWORD_MAX) {
        sendJson(res, 400, { error: { code: "password_too_long", message: "新口令最多 " + ADMIN_PASSWORD_MAX + " 位" } });
        return;
    }
    if (next === current) {
        sendJson(res, 400, { error: { code: "password_unchanged", message: "新口令和当前口令一样" } });
        return;
    }
    let record;
    try {
        record = writeAdminAuth(next);
    } catch (error) {
        log("后台口令写入失败 " + adminAuthPath + " " + String((error && error.message) || error));
        sendJson(res, 500, { error: { code: "password_not_saved", message: "口令没能写进磁盘，检查 " + path.basename(adminAuthPath) + " 的权限" } });
        return;
    }
    const keep = who === "session" ? adminSessionOf(req) : "";
    for (const token of Array.from(adminSessions.keys())) if (token !== keep) adminSessions.delete(token);
    log("后台口令已更新，其余会话已失效");
    sendJson(res, 200, { ok: true, updatedAt: record.updatedAt });
}

/**
 * GET /admin/api/overview：一次请求给页面首屏要的全部汇总（进程、上游、流量、执行器、模型、池）。
 * 明细不在这里，页面按需拉 /responses /admin/errors /admin/api/logs。
 */
function handleAdminOverview(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    const errors = recentErrorFeed(1);
    let lastMinuteServed = 0;
    let lastMinuteFailed = 0;
    const edge = now() - 60000;
    for (let i = recentRequests.length - 1; i >= 0; i -= 1) {
        const item = recentRequests[i];
        if (Date.parse(item.at) < edge) break;
        if (item.ok) lastMinuteServed += 1; else lastMinuteFailed += 1;
    }
    sendJson(res, 200, {
        server: {
            version: SERVER_VERSION,
            startedAt: BOOT_AT,
            uptimeSeconds: Math.round((now() - BOOT_AT) / 1000),
            node: process.version,
            rssMb: Math.round(process.memoryUsage().rss / 1048576)
        },
        upstream: {
            mode: WAA_MODE ? "waa" : "page",
            executorsOnline: executorsOnlineCount(),
            entries: { waa: "/v1", executor: "/page/v1" },
            cookies: waaCookies.count,
            cookiesLoadedAt: waaCookies.loadedAt || 0,
            accounts: waaAccountsSummary(),
            alerts: waaAlertSummary(),
            salvage: {
                effective: salvageEffective(),
                source: salvageSource(),
                recent: recentRequests.filter((item) => Boolean(item.salvage)).length
            },
            signerReady: Boolean(waaSigner.child && waaSigner.ready),
            signerRestarts: waaSigner.restarts || 0,
            proxyConfigured: Boolean(WAA_PROXY),
            modelsFromFile: Boolean(WAA_MODELS_PATH)
        },
        traffic: {
            pending: pendingRequests.size,
            served: totalServed,
            failed: totalFailed,
            lastMinuteServed,
            lastMinuteFailed,
            requestsBuffered: recentRequests.length,
            requestsDropped: recentRequestsDropped,
            errorsBuffered: recentErrorFeed(RECENT_ERROR_LIMIT).items.length,
            errorsDropped: errors.dropped
        },
        executors: allExecutors().map((executor) => executor.describe()),
        models: {
            count: effectiveModels().length,
            origin: modelReports.size ? "executor" : "env",
            updatedAt: modelReports.size && latestModelReport() ? latestModelReport().updatedAt : 0,
            reports: modelReports.size
        },
        pool: poolSnapshot()
    });
}

/** GET /admin/api/requests?limit=：最近请求的元信息（新 → 旧）。 */
function handleAdminRequests(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    const limit = clampFeedLimit(url.searchParams.get("limit"), RECENT_REQUEST_LIMIT);
    const window = recentRequests.slice(-limit);
    sendJson(res, 200, {
        limit,
        dropped: recentRequestsDropped,
        items: window.slice().reverse(),
        stats: requestStats(window)
    });
}

/** GET /admin/api/logs?after=<seq>&limit=：日志增量。after 省略时给最后 limit 条。 */
function handleAdminLogs(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    const limit = clampFeedLimit(url.searchParams.get("limit"), 400);
    const after = Number.parseInt(String(url.searchParams.get("after") ?? ""), 10);
    const source = Number.isFinite(after) && after > 0
        ? recentLogs.filter((item) => item.seq > after)
        : recentLogs;
    sendJson(res, 200, {
        limit,
        lastSeq: recentLogSeq,
        dropped: recentLogsDropped,
        items: source.slice(-limit)
    });
}

/** GET /admin/api/config：生效配置。Key 与代理凭据只回掩码/布尔。 */
function handleAdminConfig(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, {
        version: SERVER_VERSION,
        upstreamMode: WAA_MODE ? "waa" : "page",
        entries: { waa: "/v1", executor: "/page/v1" },
        port: config.port,
        bindAddr: config.bindAddr,
        publicOrigin: config.publicOrigin,
        models: effectiveModels(),
        envModels: config.models,
        keys: config.apiKeys.map((item) => maskKey(item)),
        timeouts: {
            requestMs: config.requestTimeoutMs,
            ttsMs: config.ttsTimeoutMs,
            urlReadMs: config.urlReadTimeoutMs,
            keepAliveMs: config.keepAliveTimeoutMs,
            headersMs: config.headersTimeoutMs
        },
        limits: {
            maxPendingPerKey: config.maxPendingPerKey,
            executorCooldownMs: config.executorCooldownMs,
            recentErrors: RECENT_ERROR_LIMIT,
            recentRequests: RECENT_REQUEST_LIMIT,
            recentLogs: RECENT_LOG_LIMIT,
            waaMintTimeoutMs: WAA_MINT_TIMEOUT_MS,
            waaWorkerAgeMs: WAA_WORKER_AGE_MS,
            waaCookieRotateMs: rotateCheckMs(),
            waaRotateMinAgeMs: rotateMinAgeMs(),
            waaKeepaliveSource: rotateSource(),
            waaKeepaliveFile: WAA_KEEPALIVE_PATH ? path.basename(WAA_KEEPALIVE_PATH) : "",
            salvage: salvageEffective(),
            salvageSource: salvageSource(),
            featuresFile: PG_FEATURES_PATH ? path.basename(PG_FEATURES_PATH) : "",
            waaProbeMs: WAA_PROBE_MS,
            waaTierMs: WAA_TIER_MS,
            alertRepeatMs: alertRepeatMs(),
            alertWebhook: Boolean(alertWebhook()),
            alertSource: alertSettings.webhook ? "panel" : (WAA_ALERT_WEBHOOK_ENV ? "env" : "")
        },
        paths: {
            userscript: path.basename(config.userscriptPath),
            adminPage: path.basename(config.adminPagePath),
            adminPageFound: Boolean(loadAdminPage()),
            adminAuth: path.basename(adminAuthPath),
        adminPassword: path.basename(adminPasswordPath),
            adminAuthFound: Boolean(loadAdminAuth()),
            waaAccounts: WAA_ACCOUNTS_PATH ? path.basename(WAA_ACCOUNTS_PATH) : "",
            waaAccountsFound: Boolean(WAA_ACCOUNTS_PATH && fs.existsSync(WAA_ACCOUNTS_PATH)),
            waaInbox: WAA_INBOX_PATH ? path.basename(WAA_INBOX_PATH) : "",
            waaInboxFound: Boolean(WAA_INBOX_PATH && fs.existsSync(WAA_INBOX_PATH)),
            alerts: WAA_ALERT_PATH ? path.basename(WAA_ALERT_PATH) : "",
            alertsFound: Boolean(WAA_ALERT_PATH && fs.existsSync(WAA_ALERT_PATH))
        },
        admin: {
            passwordUpdatedAt: loadAdminAuth() ? loadAdminAuth().updatedAt : 0,
            passwordMin: ADMIN_PASSWORD_MIN,
            sessionHours: Math.round(ADMIN_SESSION_MS / 3600000),
            lockSeconds: Math.round(ADMIN_FAIL_WINDOW_MS / 1000),
            lockThreshold: ADMIN_FAIL_LIMIT
        }
    });
}

/* ═══════════════════════ 后台 API Key ═══════════════════════
 * 环境变量里的 Key 只读（改了要重启），这里管的是后台新建的那批。新建时明文只回这一次，
 * 之后列表里只有掩码；盘上那份 0600 文件里是明文，因为它要跟 poolBlockKey 的标识对上。
 */

function adminKeysPayload() {
    return {
        env: envApiKeys.map((key) => ({ mask: maskKey(key), owner: waaOwnerHash(key) })),
        items: apiKeyStore.list.map(apiKeyView),
        enabled: apiKeyStore.list.filter((item) => !item.disabled).length,
        openMode: !config.apiKeys.length && !apiKeyStore.list.length,
        file: path.basename(apiKeyStore.file || apiKeysFilePath()),
        fileFound: Boolean(apiKeyStore.list.length),
        publicPool: (() => {
            const pool = apiKeyStore.publicPool;
            return {
                has: Boolean(pool && pool.key),
                mask: pool && pool.key ? maskKey(pool.key) : "",
                owner: pool && pool.key ? waaOwnerHash(pool.key) : "",
                disabled: Boolean(pool && pool.disabled),
                restricted: Boolean(pool && pool.restricted),
                active: Boolean(publicPoolKeyValue()),
                createdAt: pool ? Number(pool.createdAt) || 0 : 0,
                updatedAt: pool ? Number(pool.updatedAt) || 0 : 0,
                sharedCount: waaPoolAccounts("").length
            };
        })()
    };
}

function adminKeyBody(res, body) {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体要是一个 JSON 对象" } });
        return null;
    }
    return body;
}

function handleAdminKeys(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, adminKeysPayload());
}

async function handleAdminKeyAdd(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body = null;
    try {
        body = await readJsonBody(req);
    } catch (_) {
        return sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
    }
    if (!adminKeyBody(res, body)) return;
    const label = String(body.label || "").trim().slice(0, 64);
    let key = newApiKey();
    while (config.apiKeys.includes(key) || apiKeyStore.list.some((item) => item.key === key)) key = newApiKey();
    const item = { id: newApiKeyId(), key, label, createdAt: Date.now(), disabled: false };
    apiKeyStore.list.push(item);
    config.apiKeys.push(key);
    const saved = apiKeysSave("新建");
    log(`后台新建 API Key 标签=${label || "-"} 掩码=${maskKey(key)} 总数=${apiKeyStore.list.length} 落盘=${saved}`);
    sendJson(res, 200, { ok: true, key, saved, item: apiKeyView(item) });
}

async function handleAdminKeyUpdate(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body = null;
    try {
        body = await readJsonBody(req);
    } catch (_) {
        return sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
    }
    if (!adminKeyBody(res, body)) return;
    const id = String(body.id || "").trim();
    const item = apiKeyStore.list.find((entry) => entry.id === id);
    if (!item) return sendJson(res, 404, { error: { code: "key_not_found", message: "没有这个 Key，可能已经被删了" } });
    if (Object.prototype.hasOwnProperty.call(body, "label")) {
        item.label = String(body.label || "").trim().slice(0, 64);
    }
    if (Object.prototype.hasOwnProperty.call(body, "disabled")) {
        item.disabled = Boolean(body.disabled);
        if (item.disabled) {
            config.apiKeys = config.apiKeys.filter((key) => key !== item.key);
        } else if (!config.apiKeys.includes(item.key)) {
            config.apiKeys.push(item.key);
        }
    }
    const saved = apiKeysSave("改状态");
    log(`后台更新 API Key 标签=${item.label || "-"} 掩码=${maskKey(item.key)} 停用=${item.disabled ? "是" : "否"} 落盘=${saved}`);
    sendJson(res, 200, { ok: true, saved, item: apiKeyView(item) });
}

async function handleAdminKeyRemove(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body = null;
    try {
        body = await readJsonBody(req);
    } catch (_) {
        return sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
    }
    if (!adminKeyBody(res, body)) return;
    const id = String(body.id || "").trim();
    const index = apiKeyStore.list.findIndex((entry) => entry.id === id);
    if (index < 0) return sendJson(res, 404, { error: { code: "key_not_found", message: "没有这个 Key，可能已经被删了" } });
    const [item] = apiKeyStore.list.splice(index, 1);
    config.apiKeys = config.apiKeys.filter((key) => key !== item.key);
    const saved = apiKeysSave("删除");
    log(`后台删除 API Key 标签=${item.label || "-"} 掩码=${maskKey(item.key)} 落盘=${saved}`);
    sendJson(res, 200, { ok: true, saved, id });
}

async function handleAdminPublicKeyGenerate(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    const previous = apiKeyStore.publicPool;
    let key = newApiKey();
    while (config.apiKeys.includes(key) || apiKeyStore.list.some((item) => item.key === key)) key = newApiKey();
    if (previous && previous.key) config.apiKeys = config.apiKeys.filter((item) => item !== previous.key);
    config.apiKeys.push(key);
    apiKeyStore.publicPool = {
        key,
        disabled: false,
        restricted: Boolean(previous && previous.restricted),
        createdAt: Number(previous && previous.createdAt) || Date.now(),
        updatedAt: Date.now()
    };
    const saved = apiKeysSave("生成公共池 Key");
    log(`后台生成公共池 Key 掩码=${maskKey(key)} 只限专用Key=${apiKeyStore.publicPool.restricted ? "是" : "否"} 落盘=${saved}`);
    sendJson(res, 200, { ok: true, key, saved, publicPool: adminKeysPayload().publicPool });
}

async function handleAdminPublicKeyUpdate(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body = null;
    try {
        body = await readJsonBody(req);
    } catch (_) {
        return sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
    }
    if (!adminKeyBody(res, body)) return;
    const pool = apiKeyStore.publicPool;
    if (!pool || !pool.key) return sendJson(res, 404, { error: { code: "public_key_missing", message: "还没有公共池 Key，先在面板上生成一个" } });
    if (Object.prototype.hasOwnProperty.call(body, "disabled")) {
        pool.disabled = Boolean(body.disabled);
        if (pool.disabled) {
            pool.restricted = false;
            config.apiKeys = config.apiKeys.filter((item) => item !== pool.key);
        } else if (!config.apiKeys.includes(pool.key)) {
            config.apiKeys.push(pool.key);
        }
    }
    if (Object.prototype.hasOwnProperty.call(body, "restricted")) {
        const want = Boolean(body.restricted);
        if (want && pool.disabled) {
            return sendJson(res, 400, { error: { code: "public_key_disabled", message: "公共池 Key 已停用，先启用它再打开「只限专用 Key」" } });
        }
        pool.restricted = want;
    }
    pool.updatedAt = Date.now();
    const saved = apiKeysSave("改公共池 Key");
    log(`后台更新公共池 Key 掩码=${maskKey(pool.key)} 停用=${pool.disabled ? "是" : "否"} 只限专用Key=${pool.restricted ? "是" : "否"} 落盘=${saved}`);
    sendJson(res, 200, { ok: true, saved, publicPool: adminKeysPayload().publicPool });
}
/* ═══════════════════════ 后台账号（WAA 多号） ═══════════════════════ */

function adminAccountsPayload() {
    const at = Date.now();
    return {
        items: waaAccounts.list.map(waaAccountView),
        summary: waaAccountsSummary(),
        keys: waaPoolViews().keys.map((item) => ({ hash: item.hash, mask: item.mask, orphan: Boolean(item.orphan) })),
        inbox: waaInboxInfo(),
        blockedAt: at
    };
}

/** 宿主侧脚本把各自浏览器账号的 Cookie 写进 inbox 目录，这里只读元信息和内容，不碰浏览器。 */
function waaInboxSources() {
    if (!WAA_INBOX_PATH) return [];
    let names = [];
    try {
        names = fs.readdirSync(WAA_INBOX_DIR).filter((name) => WAA_INBOX_FILE_RE.test(name));
    } catch (error) {
        return fs.existsSync(WAA_INBOX_PATH) ? [{ name: path.basename(WAA_INBOX_PATH), label: "浏览器同步" }] : [];
    }
    names.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    return names.map((name) => {
        const hit = WAA_INBOX_FILE_RE.exec(name);
        const index = hit && hit[1] ? Number(hit[1]) : 1;
        return { name, label: index > 1 ? "浏览器同步 " + index : "浏览器同步" };
    });
}

function waaInboxFileOf(source) {
    const name = String(source || "").trim();
    if (name && WAA_INBOX_FILE_RE.test(name) && WAA_INBOX_DIR) return path.join(WAA_INBOX_DIR, name);
    const list = waaInboxSources();
    return list.length && WAA_INBOX_DIR ? path.join(WAA_INBOX_DIR, list[0].name) : "";
}

function waaInboxRead(source) {
    const file = waaInboxFileOf(source);
    if (!file) return null;
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        if (error && error.code !== "ENOENT") log("WAA inbox 读取失败 " + file + " " + String((error && error.message) || ""));
        return null;
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.cookies) ? parsed.cookies : [];
    const names = new Set(list.filter((item) => item && item.name).map((item) => String(item.name)));
    const savedAt = Number(parsed && parsed.savedAt) || 0;
    return {
        file,
        name: path.basename(file),
        parsed,
        savedAt,
        cookieCount: list.length,
        hasLogin: names.has("__Secure-1PSID") || names.has("__Secure-3PSID") || names.has("SID"),
        hasSeed: names.has("LSID") || names.has("__Host-1PLSID") || names.has("__Host-3PLSID"),
        ageSeconds: savedAt ? Math.max(0, Math.round((Date.now() - savedAt) / 1000)) : 0
    };
}

/** 每个来源各记一份同步进度：第二份更新、第一份没动的时候不能互相顶掉。 */
const waaInboxStates = new Map();

function waaInboxStateOf(name) {
    const key = String(name || "waa-inbox.json");
    if (!waaInboxStates.has(key)) waaInboxStates.set(key, { syncedSavedAt: 0, syncAt: 0, error: "" });
    return waaInboxStates.get(key);
}

function waaInboxInfo() {
    const sources = waaInboxSources().map((item) => {
        const state = waaInboxStateOf(item.name);
        const read = waaInboxRead(item.name);
        return {
            name: item.name,
            label: item.label,
            available: Boolean(read && read.cookieCount > 0),
            savedAt: read ? read.savedAt : 0,
            cookieCount: read ? read.cookieCount : 0,
            hasLogin: read ? read.hasLogin : false,
            hasSeed: read ? read.hasSeed : false,
            ageSeconds: read ? read.ageSeconds : 0,
            syncedAt: state.syncAt,
            syncError: state.error
        };
    });
    const first = sources[0] || { available: false, savedAt: 0, cookieCount: 0, hasLogin: false, hasSeed: false, ageSeconds: 0, syncedAt: 0, syncError: "" };
    return Object.assign({}, first, {
        available: sources.some((item) => item.available),
        count: sources.length,
        sources,
        syncMinutes: WAA_INBOX_PATH ? Math.round(WAA_INBOX_SYNC_MS / 60000) : 0
    });
}

function waaInboxCookies(source) {
    const file = waaInboxFileOf(source);
    if (!file) throw httpError(400, "inbox_missing", "没有配置 inbox 路径");
    const read = waaInboxRead(source);
    if (!read) throw httpError(400, "inbox_missing", "还没同步过浏览器 Cookie（找不到 " + path.basename(file) + "）");
    return waaParseCookieInput(read.parsed);
}

/** 没有 __Secure-1PSID 之类就说明拿到的是登录页的 Cookie，导进来也只会 401/403。 */
function waaRequireLoginCookies(cookies) {
    const names = new Set(cookies.map((item) => item.name));
    if (!names.has("__Secure-1PSID") && !names.has("__Secure-3PSID") && !names.has("SID")) {
        throw httpError(400, "cookies_no_session", "这份 Cookie 里没有 __Secure-1PSID / SID，多半是从没登录的页面导出的，先在浏览器里登录 AI Studio 再导");
    }
    return cookies;
}

/** 把每份 inbox 里最新的 Cookie 并进池子；同一份登录态会就地更新（顺带清掉停用状态）。 */
async function waaSyncFromInbox(reason) {
    const sources = waaInboxSources();
    if (!sources.length) return false;
    let synced = 0;
    for (const source of sources) {
        const state = waaInboxStateOf(source.name);
        const read = waaInboxRead(source.name);
        if (!read || !read.savedAt || read.savedAt <= state.syncedSavedAt) continue;
        if (Date.now() - read.savedAt > WAA_INBOX_MAX_AGE_MS) {
            state.syncedSavedAt = read.savedAt;
            log("WAA 自动同步跳过：这份快照已经 " + Math.round((Date.now() - read.savedAt) / 60000) + " 分钟没更新（" + source.name + "，浏览器还开着吗）");
            continue;
        }
        let cookies;
        try {
            cookies = waaRequireLoginCookies(waaParseCookieInput(read.parsed));
        } catch (error) {
            state.syncedSavedAt = read.savedAt;
            state.error = String((error && error.message) || "登录态无效");
            log("WAA 自动同步失败（" + source.name + "）：" + state.error);
            continue;
        }
        let added;
        try {
            added = waaAddAccount({ label: source.label, email: "", cookies, owner: "", ownerMask: "" });
        } catch (error) {
            state.syncedSavedAt = read.savedAt;
            state.error = String((error && error.message) || "写入账号失败");
            log("WAA 自动同步失败（" + source.name + "）：" + state.error);
            continue;
        }
        state.syncedSavedAt = read.savedAt;
        state.syncAt = Date.now();
        state.error = "";
        synced += 1;
        log("WAA 自动同步浏览器 Cookie " + (added && added.merged ? "就地更新" : "新增账号") + " 标签=" + source.label + " 条数=" + cookies.length + "（" + source.name + "，" + (reason || "定时") + "）");
    }
    return synced;
}

function waaStartInboxSync() {
    if (!WAA_INBOX_PATH || waaInboxTimer) return;
    waaInboxTimer = setInterval(() => { waaSyncFromInbox("定时").catch(() => {}); }, WAA_INBOX_SYNC_MS);
    waaInboxTimer.unref?.();
    // 采集器和 relay 谁先起说不准，等 20 秒再读第一份。
    setTimeout(() => { waaSyncFromInbox("启动").catch(() => {}); }, 20000).unref?.();
    log("WAA 浏览器 Cookie 自动同步已排程 间隔=" + Math.round(WAA_INBOX_SYNC_MS / 60000) + " 分钟（" + WAA_INBOX_DIR + "，一个 waa-inbox*.json 一个号 → 公共池）");
}

/** 后台传过来的归属："" 是公共池，否则是某个 Key 的短哈希（也接受掩码）。 */
function waaResolveOwner(input) {
    const raw = String(input || "").trim();
    if (!raw || raw === "public") return { owner: "", ownerMask: "" };
    for (const key of config.apiKeys) {
        if (waaOwnerHash(key) === raw || waaOwnerMask(key) === raw) return { owner: waaOwnerHash(key), ownerMask: waaOwnerMask(key) };
    }
    throw httpError(400, "owner_unknown", "没有这个 Key：先把 Key 加进 API_KEYS，再单独给它分池");
}

/** 登录态指纹：同一份 Cookie 重复上传时就地更新，不再多出一条。 */
function waaSessionValue(cookies) {
    const map = new Map();
    for (const item of Array.isArray(cookies) ? cookies : []) {
        if (item && item.name) map.set(String(item.name), String(item.value || ""));
    }
    return map.get("__Secure-1PSID") || map.get("__Secure-3PSID") || map.get("SID") || "";
}

function waaAddAccount({ label, email, cookies, owner, ownerMask }) {
    const ownerKey = String(owner || "");
    const mask = ownerKey ? String(ownerMask || "") : "";
    const session = waaSessionValue(cookies);
    const same = session ? waaAccounts.list.find((item) => waaSessionValue(item.cookies) === session) : null;
    if (same) {
        same.cookies = cookies;
        // 已经有归属的号不因为别人再传一次就被搬走；换池只走后台的显式操作。
        const keepOwner = Boolean(same.owner) && same.owner !== ownerKey;
        if (!keepOwner) {
            same.owner = ownerKey;
            same.ownerMask = mask;
        }
        same.disabled = false;
        // 新上传的登录态就是一次复活：探针判定和自动停用一起清掉。
        same.sessionInvalidAt = 0;
        same.probeDeadStreak = 0;
        same.probeStatus = "";
        same.probeError = "";
        same.updatedAt = Date.now();
        // 手里这份就是浏览器刚导出的，不用马上再续一次。
        same.cookieRotatedAt = Date.now();
        // 代际 +1：正在飞的续期拿的是上一代 Cookie，回来必须丢掉。
        same.cookieGen = (Number(same.cookieGen) || 0) + 1;
        same.rotateBackoffUntil = 0;
        if (!waaPoolActiveAccount(ownerKey)) waaSetPoolActive(same);
        waaRefreshActiveCookies();
        waaAccountsSave("更新账号");
        log("WAA 账号已存在（同一份登录态），就地更新 标签=" + same.label + " 池=" + waaPoolLabel(same) + (keepOwner ? "（保留原归属）" : ""));
        return { account: same, merged: true };
    }
    const account = {
        id: waaNewAccountId(),
        label: String(label || "").trim() || ("账号 " + (waaAccounts.list.length + 1)),
        email: String(email || "").trim(),
        owner: ownerKey,
        ownerMask: mask,
        disabled: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        cookieRotatedAt: Date.now(),
        cookieGen: 1,
        tier: "",
        tierCheckedAt: 0,
        cookies
    };
    waaAccounts.list.push(account);
    if (!waaPoolActiveAccount(ownerKey)) waaSetPoolActive(account);
    waaRefreshActiveCookies();
    waaAccountsSave("新增账号");
    log("后台新增 WAA 账号 标签=" + account.label + " Cookie=" + cookies.length + " 条 池=" + (ownerKey ? "私有 " + mask : "公共"));
    return { account, merged: false };
}

/** GET /admin/api/accounts：账号列表 + 冷却状态 + inbox 元信息。 */
function handleAdminAccounts(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, adminAccountsPayload());
}

/** POST /admin/api/accounts/add {label,email,cookies}：粘贴 Cookie 加号。 */
async function handleAdminAccountAdd(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 64 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    let cookies;
    try {
        cookies = waaRequireLoginCookies(waaParseCookieInput(body && body.cookies));
    } catch (error) {
        const status = Number(error && error.status) || 400;
        sendJson(res, status, { error: { code: (error && error.code) || "cookies_invalid", message: String((error && error.message) || "Cookie 无法解析") } });
        return;
    }
    let target;
    try {
        target = waaResolveOwner(body && body.owner);
    } catch (error) {
        sendJson(res, Number(error && error.status) || 400, { error: { code: (error && error.code) || "owner_unknown", message: String((error && error.message) || "归属无效") } });
        return;
    }
    const added = waaAddAccount({
        label: body && body.label,
        email: body && body.email,
        cookies,
        owner: target.owner,
        ownerMask: target.ownerMask
    });
    sendJson(res, 200, { ok: true, merged: added.merged, account: waaAccountView(added.account), summary: waaAccountsSummary() });
}

/** POST /admin/api/accounts/update {id,label,email,disabled,owner}：改名、停用、换池。 */
async function handleAdminAccountUpdate(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const account = waaFindAccount(String((body && body.id) || ""));
    if (!account) {
        sendJson(res, 404, { error: { code: "account_not_found", message: "没有这个账号" } });
        return;
    }
    if (body && body.label != null) account.label = String(body.label).trim() || account.label;
    if (body && body.email != null) account.email = String(body.email).trim();
    if (body && body.owner != null) {
        let target;
        try {
            target = waaResolveOwner(body.owner);
        } catch (error) {
            sendJson(res, Number(error && error.status) || 400, { error: { code: (error && error.code) || "owner_unknown", message: String((error && error.message) || "归属无效") } });
            return;
        }
        const before = waaAccountOwner(account);
        if (before !== target.owner) {
            if (waaPoolActiveId(before) === account.id) {
                const next = waaPoolAccounts(before).find((item) => item.id !== account.id && !item.disabled);
                if (before) {
                    if (next) waaAccounts.activeByOwner[before] = next.id;
                    else delete waaAccounts.activeByOwner[before];
                } else {
                    waaAccounts.activeId = next ? next.id : "";
                }
            }
            account.owner = target.owner;
            account.ownerMask = target.ownerMask;
            if (!waaPoolActiveAccount(target.owner)) waaSetPoolActive(account);
        }
    }
    if (body && body.disabled != null) account.disabled = Boolean(body.disabled);
    account.updatedAt = Date.now();
    if (account.disabled) {
        const owner = waaAccountOwner(account);
        if (waaPoolActiveId(owner) === account.id) {
            const next = waaPoolAccounts(owner).find((item) => item.id !== account.id && !item.disabled);
            if (owner) {
                if (next) waaAccounts.activeByOwner[owner] = next.id;
                else delete waaAccounts.activeByOwner[owner];
            } else {
                waaAccounts.activeId = next ? next.id : "";
            }
        }
    }
    waaRefreshActiveCookies();
    waaAccountsSave("修改账号");
    log("后台修改 WAA 账号 标签=" + account.label + " 停用=" + account.disabled + " 池=" + (waaAccountOwner(account) ? "私有 " + account.ownerMask : "公共"));
    sendJson(res, 200, { ok: true, account: waaAccountView(account), summary: waaAccountsSummary() });
}

/** POST /admin/api/accounts/remove {id}。 */
async function handleAdminAccountRemove(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const id = String((body && body.id) || "");
    const account = waaFindAccount(id);
    if (!account) {
        sendJson(res, 404, { error: { code: "account_not_found", message: "没有这个账号" } });
        return;
    }
    const removedOwner = waaAccountOwner(account);
    waaAccounts.list = waaAccounts.list.filter((item) => item.id !== id);
    waaAccountBlocks.delete(id);
    waaAccountStats.delete(id);
    for (const owner of Object.keys(waaAccounts.activeByOwner)) {
        if (waaAccounts.activeByOwner[owner] === id) delete waaAccounts.activeByOwner[owner];
    }
    if (waaPoolActiveId(removedOwner) === id) {
        const next = waaPoolAccounts(removedOwner).find((item) => !item.disabled);
        if (removedOwner) {
            if (next) waaAccounts.activeByOwner[removedOwner] = next.id;
        } else {
            waaAccounts.activeId = next ? next.id : "";
        }
    }
    waaRefreshActiveCookies();
    waaAccountsSave("删除账号");
    log("后台删除 WAA 账号 标签=" + account.label);
    sendJson(res, 200, { ok: true, summary: waaAccountsSummary() });
}

/** POST /admin/api/accounts/activate {id}：把某个号设为当前（快照 + 落盘）。 */
async function handleAdminAccountActivate(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const account = waaFindAccount(String((body && body.id) || ""));
    if (!account) {
        sendJson(res, 404, { error: { code: "account_not_found", message: "没有这个账号" } });
        return;
    }
    if (account.disabled) {
        sendJson(res, 400, { error: { code: "account_disabled", message: "这个账号已停用，先启用再切换" } });
        return;
    }
    waaSetPoolActive(account);
    waaAccountBlocks.delete(account.id);
    waaRefreshActiveCookies();
    waaAccountsSave("切换账号");
    log("后台切换 WAA 当前账号 标签=" + account.label + " 池=" + (waaAccountOwner(account) ? "私有 " + account.ownerMask : "公共"));
    sendJson(res, 200, { ok: true, summary: waaAccountsSummary() });
}

/** GET /admin/api/accounts/inbox：宿主同步过来的那份 Cookie 的元信息。 */
function handleAdminAccountsInbox(req, res, url) {
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, waaInboxInfo());
}

/** POST /admin/api/accounts/import {label,email}：把 inbox 里的那份变成账号。 */
async function handleAdminAccountImport(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body = {};
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        body = {};
    }
    let cookies;
    try {
        cookies = waaRequireLoginCookies(waaInboxCookies(body && body.source));
    } catch (error) {
        const status = Number(error && error.status) || 400;
        sendJson(res, status, { error: { code: (error && error.code) || "inbox_missing", message: String((error && error.message) || "导入失败") } });
        return;
    }
    let target;
    try {
        target = waaResolveOwner(body && body.owner);
    } catch (error) {
        sendJson(res, Number(error && error.status) || 400, { error: { code: (error && error.code) || "owner_unknown", message: String((error && error.message) || "归属无效") } });
        return;
    }
    const added = waaAddAccount({
        label: (body && body.label) || "浏览器导入",
        email: body && body.email,
        cookies,
        owner: target.owner,
        ownerMask: target.ownerMask
    });
    sendJson(res, 200, { ok: true, merged: added.merged, account: waaAccountView(added.account), inbox: waaInboxInfo(), summary: waaAccountsSummary() });
}

/** GET /admin/api/alerts：掉号告警的配置（Webhook 只回掩码）与当前空池。 */
function handleAdminAlerts(req, res, url) {
    if (!adminMethodGuard(req, res, "GET")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, adminAlertsPayload());
}

/** POST /admin/api/alerts {webhook, repeatMinutes}：Webhook 落盘 alerts.json（0600），空串等于清除。 */
async function handleAdminAlertsSet(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 16 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const raw = String((body && body.webhook) || "").trim();
    if (raw && !/^https?:\/\/[^\s]+$/i.test(raw)) {
        sendJson(res, 400, { error: { code: "webhook_invalid", message: "Webhook 要以 http:// 或 https:// 开头，中间不能有空格" } });
        return;
    }
    const minutes = Number(body && body.repeatMinutes);
    alertSettings.webhook = raw.slice(0, 500);
    alertSettings.repeatMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.min(1440, Math.round(minutes)) : 0;
    alertSettings.updatedAt = Date.now();
    const saved = saveAlertSettings();
    log("后台更新掉号告警 " + (alertSettings.webhook ? "Webhook=" + maskWebhook(alertSettings.webhook) : "已清除面板 Webhook")
        + " 提醒间隔=" + alertRepeatMinutes() + " 分钟" + (saved ? "" : "（写盘失败，只在内存生效）"));
    sendJson(res, 200, { ok: true, saved, alerts: adminAlertsPayload() });
}

/** GET /admin/api/keepalive：续期节奏的生效值、来源与每号记账。 */
function adminKeepalivePayload() {
    return {
        rotateMinutes: Math.round(rotateCheckMs() / 60000),
        minAgeMinutes: Math.round(rotateMinAgeMs() / 60000),
        adaptive: rotateMinAgeMs() > 0,
        source: rotateSource(),
        updatedAt: keepaliveSettings.updatedAt,
        file: WAA_KEEPALIVE_PATH ? path.basename(WAA_KEEPALIVE_PATH) : "",
        envRotateMinutes: Math.round(WAA_ROTATE_MS_ENV / 60000),
        envMinAgeMinutes: Math.round(WAA_ROTATE_MIN_AGE_ENV / 60000),
        backoffMinutes: Math.round(WAA_ROTATE_BACKOFF_MS / 60000)
    };
}

/** GET /admin/api/keepalive */
function handleAdminKeepalive(req, res, url) {
    if (!adminMethodGuard(req, res, "GET")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, adminKeepalivePayload());
}

/** POST /admin/api/keepalive {rotateMinutes, minAgeMinutes}：落盘 keepalive.json（0600）并就地换挡。 */
async function handleAdminKeepaliveSet(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    let body;
    try {
        body = await readJsonBody(req, 16 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const rotate = Number(body && body.rotateMinutes);
    const minAge = Number(body && body.minAgeMinutes);
    if (body && body.rotateMinutes !== undefined && (!Number.isFinite(rotate) || rotate < 1 || rotate > 1440)) {
        sendJson(res, 400, { error: { code: "rotate_invalid", message: "检查间隔要在 1 到 1440 分钟之间" } });
        return;
    }
    if (body && body.minAgeMinutes !== undefined && (!Number.isFinite(minAge) || minAge < 0 || minAge > 1440)) {
        sendJson(res, 400, { error: { code: "minage_invalid", message: "最少间隔要在 0 到 1440 分钟之间，0 表示每次检查都续" } });
        return;
    }
    keepaliveSettings.rotateMinutes = Number.isFinite(rotate) && rotate >= 1 ? Math.min(1440, Math.round(rotate)) : 0;
    keepaliveSettings.minAgeMinutes = Number.isFinite(minAge) && minAge >= 0 ? Math.min(1440, Math.round(minAge)) : -1;
    keepaliveSettings.updatedAt = Date.now();
    const saved = saveKeepaliveSettings();
    const rearmed = waaRearmRotation("面板");
    log("后台更新续期节奏 检查间隔=" + Math.round(rotateCheckMs() / 60000) + " 分钟 最少间隔="
        + Math.round(rotateMinAgeMs() / 60000) + " 分钟" + (saved ? "" : "（写盘失败，只在内存生效）")
        + (rearmed ? "" : "（当前不是 WAA 模式，换挡未生效）"));
    sendJson(res, 200, { ok: true, saved, rearmed, keepalive: adminKeepalivePayload() });
}

/** GET /admin/api/features：可用性开关的生效值与来源（目前只有失败调用救援三档）。 */
function adminFeaturesPayload() {
    return {
        salvage: { reply: salvageSettings.reply, notools: salvageSettings.notools, malformed: salvageSettings.malformed },
        effective: salvageEffective(),
        source: salvageSource(),
        updatedAt: salvageSettings.updatedAt,
        file: PG_FEATURES_PATH ? path.basename(PG_FEATURES_PATH) : "",
        env: { reply: SALVAGE_ENV.reply, notools: SALVAGE_ENV.notools, malformed: SALVAGE_ENV.malformed }
    };
}

/** GET /admin/api/features */
function handleAdminFeatures(req, res, url) {
    if (!adminMethodGuard(req, res, "GET")) return;
    if (!adminAuthed(req, res, url)) return;
    sendJson(res, 200, adminFeaturesPayload());
}

/** POST /admin/api/features {salvage:{reply,notools,malformed}}：true / false / null（null=跟随环境变量）。 */
async function handleAdminFeaturesSet(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    if (!adminAuthed(req, res, url)) return;
    let body;
    try {
        body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return;
    }
    const patch = body && body.salvage;
    if (!patch || typeof patch !== "object") {
        sendJson(res, 400, { error: { code: "features_invalid", message: "请求体要给 { salvage: { reply, notools, malformed } }" } });
        return;
    }
    const next = {};
    for (const branch of SALVAGE_BRANCHES) {
        if (patch[branch] === undefined) continue;
        // null 是合法值：把它写回「跟随环境变量」，而不是固化成当前生效值。
        if (patch[branch] === null) { next[branch] = null; continue; }
        const value = parseSalvageFlag(patch[branch]);
        if (value === null) {
            sendJson(res, 400, { error: { code: "features_invalid", message: "开关只能是 true / false / null" } });
            return;
        }
        next[branch] = value;
    }
    for (const branch of SALVAGE_BRANCHES) {
        if (next[branch] !== undefined) salvageSettings[branch] = next[branch];
    }
    salvageSettings.updatedAt = Date.now();
    const saved = saveSalvageSettings();
    log("后台更新失败调用救援 " + salvageLabel() + " 来源=" + salvageSource() + (saved ? "" : "（写盘失败，只在内存生效）"));
    sendJson(res, 200, { ok: true, saved, features: adminFeaturesPayload() });
}

/** POST /admin/api/alerts/test：用当前 Webhook 发一条测试消息。 */
async function handleAdminAlertTest(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = adminAuthed(req, res, url);
    if (!apiKey) return;
    if (!alertWebhook()) {
        sendJson(res, 400, { error: { code: "webhook_missing", message: "还没有配 Webhook" } });
        return;
    }
    const ok = await waaSendAlert("PG 反代：这是一条测试消息，收到说明掉号告警通了。");
    log("掉号告警测试推送 " + (ok ? "成功" : "失败") + " " + maskWebhook(alertWebhook()));
    sendJson(res, 200, { ok });
}


/* ── 用户面板：每个 API Key 管自己那份凭据 ────────────────────────────────
 * 面向 Key 持有者：只认 API Key（Bearer / x-api-key / ?key=），不认后台口令。
 * 每个 Key 只能看见并改动自己私有池里的账号；公共池和别人的池都碰不到。
 */

function meKey(req, res, url) {
    const apiKey = keyFromRequest(req, url);
    if (!apiKey) {
        sendJson(res, 401, { error: { code: "api_key_required", message: "缺少 API Key" } });
        return "";
    }
    if (!keyAllowed(apiKey)) {
        sendJson(res, 401, { error: { code: "api_key_rejected", message: "这个 API Key 不被接受" } });
        return "";
    }
    return apiKey;
}

/** 只在自己的池里找；找不到一律 404，不透露别的池有没有这个 id。 */
function meOwnAccount(apiKey, id) {
    const owner = waaOwnerHash(apiKey);
    const account = waaAccounts.list.find((item) => item.id === String(id || "") && waaAccountOwner(item) === owner);
    if (!account) throw httpError(404, "account_not_found", "没有这个账号，或者它不在你这个 Key 的池里");
    return account;
}

function meAccountsPayload(apiKey) {
    const owner = waaOwnerHash(apiKey);
    const mask = waaOwnerMask(apiKey);
    const pools = waaPoolViews();
    const own = pools.keys.find((item) => item.hash === owner) || { count: 0, usable: 0, blocked: 0, activeId: "", activeLabel: "" };
    return {
        keyMask: mask,
        waaMode: WAA_MODE,
        pool: { count: own.count, usable: own.usable, blocked: own.blocked, invalid: own.invalid || 0, activeId: own.activeId || "", activeLabel: own.activeLabel || "" },
        shared: {
            count: pools.shared.count,
            usable: pools.shared.usable,
            activeLabel: pools.shared.activeLabel || "",
            allowed: publicPoolAllowed(apiKey),
            restricted: publicPoolRestricted()
        },
        limits: {
            authBlockMinutes: Math.round(WAA_AUTH_BLOCK_MS / 60000),
            quotaBlockMinutes: Math.round(WAA_QUOTA_BLOCK_MS / 60000),
            maxTries: WAA_MAX_ACCOUNT_TRIES
        },
        items: waaAccounts.list.filter((item) => waaAccountOwner(item) === owner).map((item) => waaAccountView(item)),
        at: Date.now()
    };
}

async function meReadBody(req, res, limit) {
    try {
        return await readJsonBody(req, limit);
    } catch (error) {
        sendJson(res, 400, { error: { code: "invalid_json", message: "请求体不是合法 JSON" } });
        return null;
    }
}

function meFail(res, error, fallbackCode, fallbackMessage) {
    sendJson(res, Number(error && error.status) || 400, {
        error: { code: (error && error.code) || fallbackCode, message: String((error && error.message) || fallbackMessage) }
    });
}

/** GET /me/api/accounts：自己池子的账号 + 冷却 + 公共池概况（公共池只读）。 */
function handleMeAccounts(req, res, url) {
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    sendJson(res, 200, meAccountsPayload(apiKey));
}

/** POST /me/api/accounts/add {label,email,cookies}：上传一份登录态，进自己的私有池。 */
async function handleMeAccountAdd(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    const body = await meReadBody(req, res, 128 * 1024);
    if (!body) return;
    let cookies;
    try {
        cookies = waaRequireLoginCookies(waaParseCookieInput(body && body.cookies));
    } catch (error) {
        meFail(res, error, "cookies_invalid", "Cookie 无法解析");
        return;
    }
    const added = waaAddAccount({
        label: body && body.label,
        email: body && body.email,
        cookies,
        owner: waaOwnerHash(apiKey),
        ownerMask: waaOwnerMask(apiKey)
    });
    log("用户面板上传凭据 key=" + waaOwnerMask(apiKey) + " 标签=" + added.account.label + " Cookie=" + cookies.length + " 条 新=" + !added.merged);
    sendJson(res, 200, { ok: true, merged: added.merged, account: waaAccountView(added.account), pool: meAccountsPayload(apiKey).pool });
}

/** POST /me/api/accounts/update {id,label,email,disabled}：改名、改邮箱、停用/启用。 */
async function handleMeAccountUpdate(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    const body = await meReadBody(req, res, 8 * 1024);
    if (!body) return;
    let account;
    try {
        account = meOwnAccount(apiKey, body && body.id);
    } catch (error) {
        meFail(res, error, "account_not_found", "没有这个账号");
        return;
    }
    if (body.label != null) account.label = String(body.label).trim() || account.label;
    if (body.email != null) account.email = String(body.email).trim();
    if (body.disabled != null) account.disabled = Boolean(body.disabled);
    account.updatedAt = Date.now();
    const owner = waaAccountOwner(account);
    if (account.disabled && waaPoolActiveId(owner) === account.id) {
        const next = waaPoolAccounts(owner).find((item) => item.id !== account.id && !item.disabled);
        if (next) waaAccounts.activeByOwner[owner] = next.id;
        else delete waaAccounts.activeByOwner[owner];
    }
    waaRefreshActiveCookies();
    waaAccountsSave("用户面板修改");
    log("用户面板修改账号 key=" + waaOwnerMask(apiKey) + " 标签=" + account.label + " 停用=" + account.disabled);
    sendJson(res, 200, { ok: true, account: waaAccountView(account), pool: meAccountsPayload(apiKey).pool });
}

/** POST /me/api/accounts/remove {id}：从自己的池里删掉。 */
async function handleMeAccountRemove(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    const body = await meReadBody(req, res, 8 * 1024);
    if (!body) return;
    let account;
    try {
        account = meOwnAccount(apiKey, body && body.id);
    } catch (error) {
        meFail(res, error, "account_not_found", "没有这个账号");
        return;
    }
    const owner = waaAccountOwner(account);
    waaAccounts.list = waaAccounts.list.filter((item) => item.id !== account.id);
    waaAccountBlocks.delete(account.id);
    waaAccountStats.delete(account.id);
    if (waaPoolActiveId(owner) === account.id) {
        const next = waaPoolAccounts(owner).find((item) => !item.disabled);
        if (next) waaAccounts.activeByOwner[owner] = next.id;
        else delete waaAccounts.activeByOwner[owner];
    }
    waaRefreshActiveCookies();
    waaAccountsSave("用户面板删除");
    log("用户面板删除账号 key=" + waaOwnerMask(apiKey) + " 标签=" + account.label);
    sendJson(res, 200, { ok: true, pool: meAccountsPayload(apiKey).pool });
}

/** POST /me/api/accounts/activate {id}：把自己的某个号设成当前。 */
async function handleMeAccountActivate(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    const body = await meReadBody(req, res, 8 * 1024);
    if (!body) return;
    let account;
    try {
        account = meOwnAccount(apiKey, body && body.id);
    } catch (error) {
        meFail(res, error, "account_not_found", "没有这个账号");
        return;
    }
    if (account.disabled) {
        sendJson(res, 400, { error: { code: "account_disabled", message: "这个账号已停用，先启用再切换" } });
        return;
    }
    waaSetPoolActive(account);
    waaAccountBlocks.delete(account.id);
    waaRefreshActiveCookies();
    waaAccountsSave("用户面板切换");
    log("用户面板切换当前账号 key=" + waaOwnerMask(apiKey) + " 标签=" + account.label);
    sendJson(res, 200, { ok: true, pool: meAccountsPayload(apiKey).pool });
}

/** POST /me/api/accounts/share {id}：把自己的号放进公共池，所有权交出去。 */
async function handleMeAccountShare(req, res, url) {
    if (!adminMethodGuard(req, res, "POST")) return;
    const apiKey = meKey(req, res, url);
    if (!apiKey) return;
    const body = await meReadBody(req, res, 8 * 1024);
    if (!body) return;
    let account;
    try {
        account = meOwnAccount(apiKey, body && body.id);
    } catch (error) {
        meFail(res, error, "account_not_found", "没有这个账号");
        return;
    }
    const owner = waaAccountOwner(account);
    account.owner = "";
    account.ownerMask = "";
    account.updatedAt = Date.now();
    if (waaPoolActiveId(owner) === account.id) {
        const next = waaPoolAccounts(owner).find((item) => item.id !== account.id && !item.disabled);
        if (next) waaAccounts.activeByOwner[owner] = next.id;
        else delete waaAccounts.activeByOwner[owner];
    }
    if (!waaAccounts.activeId) waaAccounts.activeId = account.id;
    waaRefreshActiveCookies();
    waaAccountsSave("用户面板共享");
    log("用户面板并入公共池 key=" + waaOwnerMask(apiKey) + " 标签=" + account.label);
    sendJson(res, 200, { ok: true, shared: waaAccountsSummary(), pool: meAccountsPayload(apiKey).pool });
}

async function handleExecute(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const body = await readJsonBody(req);
    const apiKey = String(body.apiKey || keyFromRequest(req, url) || "").trim();
    const context = requestErrorContext(res);
    context.apiKey = apiKey;
    if (!apiKey) throw httpError(401, "api_key_required", "缺少 API Key");
    if (!keyAllowed(apiKey)) throw httpError(401, "api_key_rejected", "API Key 无效");
    const model = String(body.model || "").trim();
    context.model = model;
    const wantStream = body.stream === true;
    const requestBody = body.requestBody;
    if (requestBody == null) throw httpError(400, "request_body_required", "缺少 requestBody（wire 数组或字符串）");

    if (!wantStream) {
        const request = await dispatchRequest({ apiKey, model, requestBody, stream: false });
        context.requestId = request.requestId;
        const response = await request.promise;
        sendJson(res, 200, {
            status: response.status || 200,
            responseBody: response.raw,
            text: extractResponseText(response.raw),
            usage: extractUsage(response.raw),
            requestId: request.requestId
        });
        return;
    }

    sseStart(res);
    let request = null;
    const abort = () => {
        if (request && !request.finished) {
            try { request.executor.send({ type: "cancel", requestId: request.requestId }); } catch (_) {}
            request.settle({ ok: false, status: 499, error: { code: "client_closed", message: "客户端已断开" } });
        }
    };
    res.on("close", abort);
    try {
        request = await dispatchRequest({
            apiKey,
            model,
            requestBody,
            stream: true,
            onChunk: (chunk) => {
                sseSend(res, "chunk", { type: "chunk", chunk });
            }
        });
        context.requestId = request.requestId;
        const response = await request.promise;
        sseSend(res, "end", {
            type: "end",
            status: response.status || 200,
            text: extractResponseText(response.raw),
            usage: extractUsage(response.raw),
            requestId: request.requestId
        });
    } catch (error) {
        recordFailure(error, context, { status: 502, code: "upstream_error", message: "生成失败" });
        sseSend(res, "error", {
            type: "error",
            status: error.status || 502,
            error: {
                code: error.code || "upstream_error",
                message: error.message || "生成失败",
                ...(error.detail ? { detail: error.detail } : {})
            }
        });
    } finally {
        res.off("close", abort);
        try { res.end(); } catch (_) {}
    }
}

const SSE_KEEPALIVE_MS = 15000;
function sseStart(res) {
    res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders()
    });
    try { res.flushHeaders?.(); } catch (_) {}
    // 执行器一条回复常常要生成一两分钟，期间里只有心跳。Cloudflare 对无数据的
    // 流大约 120 秒就判读超时，客户端会先断，relay 只能记「客户端断开」。
    // SSE 注释帧不改变事件内容，客户端解析器会直接忽略。
    const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        try { res.write(": keepalive\n\n"); } catch (_) {}
    }, SSE_KEEPALIVE_MS);
    keepAlive.unref?.();
    const stopKeepAlive = () => clearInterval(keepAlive);
    res.once("close", stopKeepAlive);
    res.once("finish", stopKeepAlive);
}

/** 流式的救援标记只能走注释帧：头已经发出去了；客户端解析器会忽略它，人看得见。 */
function sseNote(res, text) {
    if (res.writableEnded) return;
    try { res.write(": " + text + "\n\n"); } catch (_) {}
}

function sseSend(res, event, data) {
    if (res.writableEnded) return;
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    res.write(`event: ${event}\ndata: ${payload}\n\n`);
}

/* ═══════════════════ 原生 Gemini v1beta 入口 ═══════════════════
 * 客户端按 Gemini 协议打进来（x-goog-api-key 或 ?key=、/v1beta/models/<模型>:generateContent），
 * 这里把它翻成一条 /v1/chat/completions 的 OpenAI 请求交给同一条链路——账号池、排队、假流式、
 * 报错缓冲、用量统计都只有一份实现——再把上游结果翻回 Gemini 的形状。
 * 为什么走环回 HTTP 而不是直接调 handleChatCompletions：那条分支里有流式、心跳、客户端断开、
 * 池循环等大量状态，塞一个假 res 进去迟早与真实那条漂移；环回多一跳，换来的是零分叉。
 */
const GEMINI_CALL_RE = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/;

const GEMINI_FINISH_REASON = {
    stop: "STOP",
    length: "MAX_TOKENS",
    tool_calls: "STOP",
    function_call: "STOP",
    content_filter: "SAFETY"
};

/** 环回目标：拿真实监听端口，绑 0.0.0.0/:: 时走 127.0.0.1。 */
function geminiSelfEndpoint() {
    const address = server.address();
    const port = address && typeof address === "object" && address.port ? address.port : config.port;
    const bind = String(config.bindAddr || "");
    const wildcard = !bind || bind === "0.0.0.0" || bind === "::" || bind === "[::]";
    return { host: wildcard ? "127.0.0.1" : bind, port };
}

function geminiPartsText(parts) {
    return (Array.isArray(parts) ? parts : [])
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("");
}

/** Gemini 的 tools:[{functionDeclarations}] 摊平成 OpenAI 的 tools:[{type:function}]。 */
function geminiToolsToOpenAi(tools) {
    const out = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
        if (!tool || typeof tool !== "object") continue;
        if (tool.googleSearch || tool.google_search) log("Gemini 入口：内置 googleSearch 暂不支持，已忽略");
        for (const decl of Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations : []) {
            if (!decl || typeof decl.name !== "string" || !decl.name) continue;
            const fn = { name: decl.name };
            if (typeof decl.description === "string" && decl.description) fn.description = decl.description;
            // 参数表的类型名大小写无所谓：schemaOf() 自己会转大写再查表。
            if (decl.parameters && typeof decl.parameters === "object") fn.parameters = decl.parameters;
            out.push({ type: "function", function: fn });
        }
    }
    return out;
}

function geminiToolChoiceOf(toolConfig) {
    const mode = String((toolConfig && toolConfig.functionCallingConfig && toolConfig.functionCallingConfig.mode) || "").toUpperCase();
    if (mode === "NONE") return "none";
    if (mode === "ANY") return "required";
    if (mode === "AUTO") return "auto";
    return "";
}

/**
 * contents → OpenAI messages。三条对应关系：
 *   role=user  的 text/inlineData → user 消息（图片走 data: URL，和本文件其它入口一致）
 *   role=model 的 functionCall    → assistant + tool_calls（thoughtSignature 原样带上，回放时要它）
 *   functionResponse              → role=tool + name（buildWire 靠 name 认回是哪个函数的返回值）
 */
function geminiRequestToOpenAi(body, model, stream) {
    const messages = [];
    const system = geminiPartsText(body && body.systemInstruction && body.systemInstruction.parts);
    if (system.trim()) messages.push({ role: "system", content: system });
    for (const entry of Array.isArray(body && body.contents) ? body.contents : []) {
        const role = String((entry && entry.role) || "user").toLowerCase();
        const parts = Array.isArray(entry && entry.parts) ? entry.parts : [];
        const texts = [];
        const images = [];
        const calls = [];
        const results = [];
        let signature = "";
        for (const part of parts) {
            if (!part || typeof part !== "object") continue;
            if (typeof part.text === "string" && part.text) texts.push(part.text);
            if (part.inlineData && part.inlineData.data) {
                images.push({ type: "image_url", image_url: { url: "data:" + String(part.inlineData.mimeType || "image/png") + ";base64," + String(part.inlineData.data) } });
            }
            if (part.functionCall && part.functionCall.name) {
                calls.push({
                    id: "call_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
                    type: "function",
                    function: { name: String(part.functionCall.name), arguments: JSON.stringify(part.functionCall.args || {}) }
                });
                if (typeof part.thoughtSignature === "string" && part.thoughtSignature) signature = part.thoughtSignature;
            }
            if (part.functionResponse && part.functionResponse.name) {
                results.push({ name: String(part.functionResponse.name), response: part.functionResponse.response || {} });
            }
            if (part.fileData) log("Gemini 入口：fileData 部件暂不支持，已忽略");
        }
        if (role === "model") {
            const message = { role: "assistant" };
            const text = texts.join("");
            if (text) message.content = text;
            if (calls.length) {
                message.tool_calls = calls;
                if (signature) message.thoughtSignature = signature;
            }
            if (message.content || message.tool_calls) messages.push(message);
            continue;
        }
        for (const result of results) {
            messages.push({ role: "tool", name: result.name, content: JSON.stringify(result.response) });
        }
        const text = texts.join("");
        if (text || images.length) {
            messages.push({ role: "user", content: images.length === 0 ? text : [ ...(text ? [ { type: "text", text } ] : []), ...images ] });
        }
    }
    if (messages.length === 0) throw httpError(400, "contents_required", "contents 不能为空");
    const openAi = { model, messages, stream };
    const tools = geminiToolsToOpenAi(body.tools);
    if (tools.length) openAi.tools = tools;
    const toolChoice = geminiToolChoiceOf(body.toolConfig);
    if (toolChoice) openAi.tool_choice = toolChoice;
    const cfg = (body && body.generationConfig) || {};
    const maxTokens = Number(cfg.maxOutputTokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) openAi.max_tokens = maxTokens;
    const temperature = Number(cfg.temperature);
    if (Number.isFinite(temperature)) openAi.temperature = temperature;
    const topP = Number(cfg.topP);
    if (Number.isFinite(topP)) openAi.top_p = topP;
    if (Number.isFinite(Number(cfg.topK))) log("Gemini 入口：topK 上游没有对应槽位，已忽略");
    if (Array.isArray(cfg.stopSequences) && cfg.stopSequences.length) openAi.stop = cfg.stopSequences;
    const thinking = cfg.thinkingConfig || {};
    const level = String(thinking.thinkingLevel || thinking.thinking_level || "").toUpperCase();
    if (level) openAi.thinking_level = level;
    if (Number.isFinite(Number(thinking.thinkingBudget))) log("Gemini 入口：thinkingBudget 无法换算成档位，已忽略");
    if (String(cfg.responseMimeType || "") === "application/json") {
        openAi.response_format = cfg.responseSchema && typeof cfg.responseSchema === "object"
            ? { type: "json_schema", json_schema: { schema: cfg.responseSchema } }
            : { type: "json_object" };
    }
    return openAi;
}

function geminiUsageOf(usage) {
    if (!usage || typeof usage !== "object") return null;
    const meta = {};
    const prompt = Number(usage.prompt_tokens);
    const completion = Number(usage.completion_tokens);
    const total = Number(usage.total_tokens);
    if (Number.isFinite(prompt)) meta.promptTokenCount = prompt;
    if (Number.isFinite(completion)) meta.candidatesTokenCount = completion;
    if (Number.isFinite(total)) meta.totalTokenCount = total;
    const thoughts = Number(usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens);
    if (Number.isFinite(thoughts) && thoughts > 0) meta.thoughtsTokenCount = thoughts;
    return Object.keys(meta).length ? meta : null;
}

function geminiPartsOfMessage(message) {
    const parts = [];
    const text = typeof (message && message.content) === "string" ? message.content : "";
    if (text) parts.push({ text });
    for (const call of Array.isArray(message && message.tool_calls) ? message.tool_calls : []) {
        if (!call || !call.function || typeof call.function.name !== "string") continue;
        let args = {};
        try { args = JSON.parse(call.function.arguments || "{}") || {}; } catch (_) { args = { raw: String(call.function.arguments || "") }; }
        const part = { functionCall: { name: call.function.name, args } };
        if (typeof message.thoughtSignature === "string" && message.thoughtSignature) part.thoughtSignature = message.thoughtSignature;
        parts.push(part);
    }
    if (parts.length === 0) parts.push({ text: "" });
    return parts;
}

function geminiFinishOf(reason) {
    return GEMINI_FINISH_REASON[String(reason || "").toLowerCase()] || "STOP";
}

function openAiReplyToGemini(payload, model) {
    const choice = ((payload && payload.choices) || [])[ 0 ] || {};
    const out = {
        candidates: [ {
            content: { role: "model", parts: geminiPartsOfMessage(choice.message || {}) },
            finishReason: geminiFinishOf(choice.finish_reason),
            index: 0
        } ],
        modelVersion: model
    };
    const usage = geminiUsageOf(payload && payload.usage);
    if (usage) out.usageMetadata = usage;
    return out;
}

function geminiErrorStateOf(status) {
    const code = Number(status) || 500;
    if (code === 400) return "INVALID_ARGUMENT";
    if (code === 401) return "UNAUTHENTICATED";
    if (code === 403) return "PERMISSION_DENIED";
    if (code === 404) return "NOT_FOUND";
    if (code === 429) return "RESOURCE_EXHAUSTED";
    if (code >= 500) return "INTERNAL";
    return "UNKNOWN";
}

function geminiErrorPayloadOf(status, message) {
    return { error: { code: Number(status) || 500, message: String(message || "上游请求失败"), status: geminiErrorStateOf(status) } };
}

/** 把 OpenAI 那份错误体里的 message 抠出来：Gemini 客户端只看 error.message。 */
function messageOfOpenAiError(text) {
    try {
        const parsed = JSON.parse(text);
        const error = parsed && parsed.error;
        if (error && typeof error.message === "string" && error.message) return error.message;
        if (typeof parsed === "string") return parsed;
    } catch (_) {}
    return String(text || "").slice(0, 500) || "上游请求失败";
}

function geminiSseWrite(res, payload) {
    if (res.writableEnded || res.destroyed) return;
    try { res.write("data: " + JSON.stringify(payload) + "\r\n\r\n"); } catch (_) {}
}

/** 一条 OpenAI 流式 chunk → 若干条 Gemini 事件。工具调用攒到收尾那条一起发。 */
function geminiEventsOfChunk(chunk, state) {
    const choice = ((chunk && chunk.choices) || [])[ 0 ];
    if (chunk && chunk.usage) state.usage = chunk.usage;
    if (!choice) return [];
    const delta = choice.delta || {};
    const events = [];
    if (typeof delta.content === "string" && delta.content) {
        events.push({ candidates: [ { content: { role: "model", parts: [ { text: delta.content } ] }, index: 0 } ] });
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!call) continue;
        const index = Number(call.index) || 0;
        const slot = state.calls[ index ] || (state.calls[ index ] = { name: "", arguments: "" });
        if (call.function && typeof call.function.name === "string" && call.function.name) slot.name = call.function.name;
        if (call.function && typeof call.function.arguments === "string") slot.arguments += call.function.arguments;
    }
    if (choice.finish_reason) state.finish = choice.finish_reason;
    return events;
}

function geminiFinalEvent(state, model) {
    const parts = [];
    for (const call of state.calls) {
        if (!call || !call.name) continue;
        let args = {};
        try { args = JSON.parse(call.arguments || "{}") || {}; } catch (_) { args = { raw: String(call.arguments || "") }; }
        parts.push({ functionCall: { name: call.name, args } });
    }
    const event = {
        candidates: [ {
            content: { role: "model", parts: parts.length ? parts : [] },
            finishReason: geminiFinishOf(state.finish || "stop"),
            index: 0
        } ],
        modelVersion: model
    };
    const usage = geminiUsageOf(state.usage);
    if (usage) event.usageMetadata = usage;
    return event;
}

async function handleGeminiCall(req, res, match) {
    const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    const model = decodeURIComponent(match[ 1 ]).replace(/^models\//, "").trim();
    const action = match[ 2 ];
    const body = await readJsonBody(req);
    const apiKey = String(body.apiKey || keyFromRequest(req, url) || "").trim();
    if (!apiKey) throw httpError(401, "api_key_required", "缺少 API Key");
    if (!keyAllowed(apiKey)) throw httpError(401, "api_key_rejected", "API Key 无效");
    if (!model) throw httpError(400, "bad_model", "模型名不能为空");
    if (action === "countTokens") {
        // 上游没有可用的计数接口（CountTokens 要登录态），按 4 字符 ≈ 1 token 估算，客户端只拿它做预算。
        const chars = JSON.stringify(body).length;
        sendJson(res, 200, { totalTokens: Math.max(1, Math.ceil(chars / 4)) });
        return;
    }
    const stream = action === "streamGenerateContent";
    const openAiBody = geminiRequestToOpenAi(body, model, stream);
    openAiBody.apiKey = apiKey;
    log("Gemini 入口 model=" + model + " action=" + action + " stream=" + stream + " msgs=" + openAiBody.messages.length + " tools=" + (openAiBody.tools ? openAiBody.tools.length : "none"));
    const target = geminiSelfEndpoint();
    const payload = JSON.stringify(openAiBody);
    const upstream = http.request({
        host: target.host,
        port: target.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
    });
    const abortUpstream = () => { try { upstream.destroy(); } catch (_) {} };
    res.once("close", () => { if (!res.writableEnded) abortUpstream(); });
    const upstreamRes = await new Promise((resolve, reject) => {
        upstream.on("response", resolve);
        upstream.on("error", (error) => reject(httpError(502, "upstream_unreachable", "环回请求失败：" + String(error && error.message ? error.message : error))));
        upstream.end(payload);
    });
    if (upstreamRes.statusCode !== 200) {
        const text = await readStreamText(upstreamRes);
        const status = upstreamRes.statusCode || 502;
        log("Gemini 入口上游返回 " + status + " model=" + model);
        sendJson(res, status, geminiErrorPayloadOf(status, messageOfOpenAiError(text)));
        return;
    }
    if (!stream) {
        const text = await readStreamText(upstreamRes);
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (_) {}
        if (!parsed) {
            // OpenAI 那条分支在非流式下也可能回 SSE（armedSearch 会走假流式）：把最后一条 data 取出来用。
            const chunk = lastSsePayload(text);
            if (chunk && chunk.choices) {
                const choice = chunk.choices[ 0 ] || {};
                parsed = { choices: [ { message: choice.delta || {}, finish_reason: choice.finish_reason } ], usage: chunk.usage };
            }
        }
        if (!parsed) {
            sendJson(res, 502, geminiErrorPayloadOf(502, "上游没有返回可解析的结果"));
            return;
        }
        sendJson(res, 200, openAiReplyToGemini(parsed, model));
        return;
    }
    res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders()
    });
    try { res.flushHeaders?.(); } catch (_) {}
    const state = { calls: [], finish: "", usage: null };
    let buffer = "";
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        geminiSseWrite(res, geminiFinalEvent(state, model));
        if (!res.writableEnded) { try { res.end(); } catch (_) {} }
    };
    upstreamRes.setEncoding("utf8");
    upstreamRes.on("data", (piece) => {
        buffer += piece;
        let cut = buffer.indexOf("\n\n");
        while (cut >= 0) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            cut = buffer.indexOf("\n\n");
            for (const line of block.split("\n")) {
                // 心跳是注释帧，": keepalive" 这类行没有 data 前缀，跳过即可。
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (!data || data === "[DONE]") { if (data === "[DONE]") { finish(); abortUpstream(); return; } continue; }
                let chunk = null;
                try { chunk = JSON.parse(data); } catch (_) { continue; }
                if (chunk && chunk.error) {
                    geminiSseWrite(res, geminiErrorPayloadOf(502, messageOfOpenAiError(JSON.stringify(chunk))));
                    finish();
                    return;
                }
                for (const event of geminiEventsOfChunk(chunk, state)) geminiSseWrite(res, event);
            }
        }
    });
    upstreamRes.on("end", finish);
    upstreamRes.on("error", () => { finish(); });
}

/** 从一段 SSE 文本里取最后一条 data 负载（假流式没有最终 JSON）。 */
function lastSsePayload(text) {
    let last = null;
    for (const line of String(text || "").split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try { last = JSON.parse(data); } catch (_) {}
    }
    return last;
}

/**
 * 读完整条响应体（非流式取结果、错误取原文都用它）。
 * req/res 那些分支里没有现成的读取函数：readBody 读的是 IncomingMessage，这里拿到的是 ClientResponse。
 */
function readStreamText(stream) {
    return new Promise((resolve) => {
        const chunks = [];
        stream.on("data", (piece) => chunks.push(Buffer.isBuffer(piece) ? piece : Buffer.from(String(piece))));
        stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        stream.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
}

function sendGeminiModels(res, url) {
    const models = effectiveModels();
    const data = models.map((model) => ({
        name: "models/" + model,
        displayName: model,
        description: "经本反代转发的 Playground 模型",
        supportedGenerationMethods: [ "generateContent", "streamGenerateContent", "countTokens" ]
    }));
    if (data.length === 0) data.push({ name: "models/" + String(url || "gemini"), displayName: String(url || "gemini"), supportedGenerationMethods: [ "generateContent" ] });
    sendJson(res, 200, { models: data });
}

async function handleChatCompletions(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const body = await readJsonBody(req);
    const apiKey = String(body.apiKey || keyFromRequest(req, url) || "").trim();
    const context = requestErrorContext(res);
    context.apiKey = apiKey;
    if (!apiKey) throw httpError(401, "api_key_required", "缺少 API Key");
    if (!keyAllowed(apiKey)) throw httpError(401, "api_key_rejected", "API Key 无效");
    const requested = normalizeModelName(body.model);
    const fakeStream = requested.startsWith(FAKE_STREAM_PREFIX);
    let model = fakeStream ? requested.slice(FAKE_STREAM_PREFIX.length).trim() : requested;
    // 档位后缀排在 pg- 前缀后面（pg-gemini-4-argon-low），先脱前缀才认得出档位；
    // 顺序反了就是两头都认不出、整串名字发给上游换回 404 "Requested entity was not found"。
    if (model.startsWith(PROVIDER_NAME_PREFIX)) {
        const bare = model.slice(PROVIDER_NAME_PREFIX.length).trim();
        const bareNamed = splitEffortSuffix(bare);
        if (bareNamed.effort || effectiveModels().indexOf(bare) >= 0) {
            log("模型名前缀归一 " + requested + " -> " + bare);
            model = bare;
        }
    }
    // 模型名里带思考档位后缀的就地剥掉，转成 reasoning_effort；客户端自己传了档位则以后者为准。
    const named = splitEffortSuffix(model);
    if (named.effort) {
        log("模型名思考档位 " + requested + " -> " + named.model + " effort=" + named.effort);
        model = named.model;
        if (!body.reasoning_effort) body.reasoning_effort = named.effort;
    }
    // gg 中继的模型名带 pg- 前缀；bot 的 key 匹配按子串命中，会把这种名字发到这把 key 上。
    // 前缀去掉后如果正好是本中继支持的模型，就按后者处理，省掉一次必然 404 的往返。
    if (model.startsWith(PROVIDER_NAME_PREFIX)) {
        const bare = model.slice(PROVIDER_NAME_PREFIX.length);
        if (effectiveModels().indexOf(bare) >= 0) {
            log("模型名前缀归一 " + requested + " -> " + bare);
            model = bare;
        }
    }
    // bot 的 key 名单只允许 ASCII 字符，而本中继的假流式别名带中文，没法在名单里点名。
    // 于是给同一个模型开一个 ASCII 别名 "<模型>:<标签>"：标签只用来把流量钉到某把 key 上，不参与上游请求。
    const aliasMatch = /^([A-Za-z0-9._-]+):([A-Za-z0-9._-]+)$/.exec(model);
    if (aliasMatch && effectiveModels().indexOf(aliasMatch[1]) >= 0) {
        log("模型别名归一 " + requested + " -> " + aliasMatch[1] + " 标签=" + aliasMatch[2]);
        model = aliasMatch[1];
    }
    // `gemini-3.8-flash-low:标签` 这种组合：别名剥完后可能还留着后缀。
    const aliased = splitEffortSuffix(model);
    if (aliased.effort) {
        log("模型名思考档位 " + requested + " -> " + aliased.model + " effort=" + aliased.effort);
        model = aliased.model;
        if (!body.reasoning_effort) body.reasoning_effort = aliased.effort;
    }
    if (!model) throw httpError(400, "bad_model", "模型名不能为空");
    context.model = requested;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) throw httpError(400, "messages_required", "messages 不能为空");
    const stream = body.stream === true;
    noteRequest(apiKey, model, stream);
    const clientTools = Array.isArray(body.tools) ? body.tools : [];
    log("请求 model=" + model + " stream=" + stream + " msgs=" + messages.length + " tools=" + (clientTools.length === 0 ? "none" : clientTools.map((tool) => String((tool && tool.function && tool.function.name) || (tool && tool.name) || (tool && tool.type) || "?")).join(",")) + " chars=" + JSON.stringify(messages).length + " toolChoice=" + String(body.tool_choice || "-"));
    // 同一段上下文可能被客户端先后发两次（一次流式、一次非流式）：留下能区分发起路径的指纹，
    // 不记正文也不记身份，只在排查「多出来的那条是谁发的」时用。
    const brief = (value) => value == null || value === "" ? "-" : String(value).slice(0, 40);
    if (req.socket) req.socket.__pgReqCount = (req.socket.__pgReqCount || 0) + 1;
    // 页面脚本 fetch 会带 origin 与 sec-fetch-mode，酒馆的 Rust 后端不带：用这两项分辨「谁发的」。
    log("请求指纹 model=" + model + " stream=" + stream + " cc=" + brief(body.chat_completion_source) + " post=" + brief(body.custom_prompt_post_processing) + " origin=" + brief(req.headers && req.headers.origin) + " sfm=" + brief(req.headers && req.headers["sec-fetch-mode"]) + " sock#" + (req.socket ? req.socket.__pgReqCount : "-") + " keys=" + Object.keys(body).filter((key) => body[key] !== undefined && body[key] !== null).join(",") + " ua=" + brief(req.headers && req.headers["user-agent"]));
    // 客户端（bot 的 undici）偶尔会重发同一条请求：记下第一次被掐断的时间点，才分得清是重试还是两条真请求。
    const startedAt = Date.now();
    res.on("close", () => {
        if (res.writableEnded) return;
        log("客户端断开 model=" + model + " after=" + (Date.now() - startedAt) + "ms chars=" + JSON.stringify(messages).length);
    });
    // 出口就是这条入口决定的：/v1 走 WAA，/page/v1 走浏览器执行器，不再看请求头。
    const requestMode = modeFromRequest(req);
    const baseTools = toolsForWireOf(body.tools, body.tool_choice);
    // 只有真的把搜索工具发给上游时才谈得上「来源」；tool_choice=none 时不下发，也就不抄来源。
    const searchWanted = searchWillBeSent(baseTools);
    // 内置搜索与函数工具不能并存，所以「预设里点名 google_search」这条路把搜索做成函数工具：
    // 模型自己调用，中继替它搜一趟，再把结果按工具结果回灌，让它接着把这一轮写完。
    const pinnedTool = body.tool_choice && typeof body.tool_choice === "object" && body.tool_choice.function;
    const armedSearch = !searchWanted && !pinnedTool && presetNamesSearch(body.tools, messages);
    // 读网页同理：用户贴了链接（或预设点名 read_url）就补一个函数工具，中继自己抓页面正文。
    // 只给「客户端自己声明了工具」的那条链补：表情选择、语音判断这类 tools=none / 只要 JSON 的
    // 小请求不该被塞进读网页工具（它们没有正文要写，多一趟反而可能把 JSON 挤掉）。
    const urlCandidates = payloadUrlsOf(messages, body.tools);
    const armedUrl = !pinnedTool && !urlFnDeclared(baseTools)
        && !body.response_format && Array.isArray(body.tools) && body.tools.length > 0
        && (presetNamesUrl(body.tools, messages) || urlCandidates.length > 0);
    if (armedUrl) log("请求里有链接 count=" + urlCandidates.length + "，补读网页工具");
    let toolsForWire = baseTools;
    if (armedSearch) toolsForWire = withSearchFn(toolsForWire);
    if (armedUrl) toolsForWire = withUrlFn(toolsForWire);
    const effectiveFakeStream = fakeStream || (stream && armedSearch);
    if (body.response_format && typeof body.response_format === "object") log("结构化输出 type=" + String(body.response_format.type || "-"));
    const penaltyAsked = (Number(body.presence_penalty) || 0) !== 0 || (Number(body.frequency_penalty) || 0) !== 0;
    if (penaltyAsked) log("penalty 上游不支持 presence/frequency，已忽略 presence=" + body.presence_penalty + " frequency=" + body.frequency_penalty);
    const wire = buildWire(model, messages, toolsForWire, {
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        response_format: body.response_format,
        reasoning_effort: body.reasoning_effort,
        thinking_level: body.thinking_level,
        thinking_wire: body.thinking_wire
    });
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(now() / 1000);

    if (!stream) {
        // 客户端按停止之后，这条分支原来什么都不做：执行器那边照样排队、照样跑完，白烧额度还在面板留一条记录。
        // 非流式没有 SSE 可写，只能主动发 cancel 并 settle，再把已经没人接收的结果丢掉。
        let request = null;
        let clientGone = false;
        const cancelNonStream = () => {
            if (!request || request.finished) return;
            try { request.executor.send({ type: "cancel", requestId: request.requestId }); } catch (_) {}
            request.settle({ ok: false, status: 499, error: { code: "client_closed", message: "客户端已断开" } });
        };
        const abortNonStream = () => {
            if (res.writableEnded) return;
            clientGone = true;
            log("客户端断开 model=" + model + " 非流式请求已取消 key=" + maskKey(apiKey));
            cancelNonStream();
        };
        res.on("close", abortNonStream);
        const awaitNonStream = async () => {
            try {
                return await request.promise;
            } catch (error) {
                if (clientGone) return null;
                throw error;
            } finally {
                // 排队期间客户端就走掉的情况：执行器刚接单，这里补一刀。
                if (clientGone) cancelNonStream();
            }
        };
        // 池模式换号：额度/权限类错误先封掉这个账号，再换下一个重发同一份 wire。
        // 上游 4xx 是执行器当错误帧抛回来的（promise 拒绝），所以两种结果都要看。
        let response = null;
        let poolLastError = null;
        const poolExcluded = new Set();
        let poolAttempt = 0;
        for (;;) {
            request = await dispatchRequest({ apiKey, model, requestBody: wire, stream: false, route: requestMode, excludeKeys: poolExcluded.size > 0 ? poolExcluded : undefined });
            context.requestId = request.requestId;
            if (clientGone) cancelNonStream();
            poolLastError = null;
            try {
                response = await awaitNonStream();
            } catch (error) {
                if (clientGone) return;
                poolLastError = error;
                response = poolFailureResponseOf(error);
                if (!response) throw error;
            }
            if (!response) return;
            const failure = POOL_ENABLED ? poolFailureOf(response) : null;
            if (!failure || poolAttempt >= POOL_MAX_ATTEMPTS - 1) break;
            blockPoolMember(request.apiKey, model, failure.kind, failure.reason, failure.kind === "quota" ? quotaBlockMs(response.raw) : 0);
            // 换号 = 让这把 key 自己的页面切到本浏览器里的另一个 Google 账号，然后重发同一份 wire。
            if (!failure.switchable || !(await switchAccountFor(apiKey, model, failure))) break;
            poolAttempt += 1;
            context.retries += 1;
            log("换号重试 model=" + normalizeModelName(model) + " 失败账号=" + maskKey(request.apiKey) + " 原因=" + failure.reason);
            if (clientGone) return;
        }
        if (poolLastError) throw poolLastError;
        if (isTransientUpstreamStatus(response.status)) {
            log(`上游瞬时错误 ${response.status}，重试一次 key=${maskKey(apiKey)} model=${model}`);
            context.retries += 1;
            request = await dispatchRequest({ apiKey, model, requestBody: wire, stream: false, route: requestMode });
            context.requestId = request.requestId;
            if (clientGone) cancelNonStream();
            response = await awaitNonStream();
            if (!response) return;
        }
        if (response.status >= 400) {
            throw Object.assign(httpError(response.status, "upstream_error", `上游返回 ${response.status}`), {
                detail: { body: response.raw.slice(0, 2000) }
            });
        }
        let shape = withSearchSources(replyShape(response.raw, toolsForWire.length > 0), response.raw, searchWanted);
        if (shape.policyBlock) throw policyError(shape);
        if (armedSearch) {
            const settled = await resolveSearchTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = settled.response;
            shape = settled.shape;
        }
        if (armedUrl) {
            const read = await resolveUrlTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = read.response;
            shape = read.shape;
        }
        if (!shape.text && shape.calls.length === 0) {

            // 只调用工具、没有正文的回合不算异常，别把它的 raw 也落盘（Tavern 每轮都会这样）。

            if (String(response.raw).indexOf(String.fromCharCode(34) + "call_") < 0) {

                log("上游空正文 model=" + model + " raw=" + JSON.stringify(String(response.raw).slice(0, 600)));

                dumpEmptyRaw(model, response.raw);

            }
        }
        if (shape.salvaged) log("失败调用救援 分支=" + (shape.salvageBranch || "-") + " name=" + shape.salvaged + " chars=" + shape.text.length + " model=" + model);
        const usage = extractUsage(response.raw);
        annotateRequest(request, { chars: shape.text.length, tokens: usage && usage.outputTokens, salvage: shape.salvageBranch });
        noteUsage(apiKey, usage);
        dumpRaw("json", model, response.raw);
        sendJson(res, 200, {
            id,
            object: "chat.completion",
            created,
            model,
            choices: [
                {
                    index: 0,
                    message: buildReplyMessage(shape),
                    finish_reason: shape.calls.length > 0 ? "tool_calls" : "stop"
                }
            ],
            usage: usagePayload(usage)
        }, shape.salvageBranch ? { "x-pg-salvaged": shape.salvageBranch } : undefined);
        return;
    }

    if (effectiveFakeStream) {
        // 假流式：仍按非流式拿整段（执行器本来也是整段交回），再由这边分帧发出去。
        sseStart(res);
        sseSend(res, "message", {
            id,
            object: "chat.completion.chunk",
            created,
            model: requested,
            choices: [ { index: 0, delta: { role: "assistant" }, finish_reason: null } ]
        });
        try {
            let request = null;
            let response = null;
            let poolLastError = null;
            const poolExcluded = new Set();
            let poolAttempt = 0;
            for (;;) {
                request = await dispatchRequest({ apiKey, model, requestBody: wire, stream: false, route: requestMode, excludeKeys: poolExcluded.size > 0 ? poolExcluded : undefined });
                context.requestId = request.requestId;
                poolLastError = null;
                try {
                    response = await request.promise;
                } catch (error) {
                    poolLastError = error;
                    response = poolFailureResponseOf(error);
                    if (!response) throw error;
                }
                const failure = POOL_ENABLED ? poolFailureOf(response) : null;
                if (!failure || poolAttempt >= POOL_MAX_ATTEMPTS - 1) break;
                blockPoolMember(request.apiKey, model, failure.kind, failure.reason, failure.kind === "quota" ? quotaBlockMs(response.raw) : 0);
                if (!failure.switchable || !(await switchAccountFor(apiKey, model, failure))) break;
                poolAttempt += 1;
                context.retries += 1;
                log("换号重试 model=" + normalizeModelName(model) + " 失败账号=" + maskKey(request.apiKey) + " 原因=" + failure.reason);
            }
            if (poolLastError) throw poolLastError;
            if (isTransientUpstreamStatus(response.status)) {
                log("上游瞬时错误 " + response.status + "，重试一次 key=" + maskKey(apiKey) + " model=" + model);
                context.retries += 1;
                request = await dispatchRequest({ apiKey, model, requestBody: wire, stream: false, route: requestMode });
                context.requestId = request.requestId;
                response = await request.promise;
            }
            if (response.status >= 400) {
                throw Object.assign(httpError(response.status, "upstream_error", "上游返回 " + response.status), {
                    detail: { body: response.raw.slice(0, 2000) }
                });
            }
            let shape = withSearchSources(replyShape(response.raw, toolsForWire.length > 0), response.raw, searchWanted);
            if (shape.policyBlock) throw policyError(shape);
            if (armedSearch) {
            const settled = await resolveSearchTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = settled.response;
            shape = settled.shape;
        }
        if (armedUrl) {
            const read = await resolveUrlTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = read.response;
            shape = read.shape;
        }
            if (!shape.text && shape.calls.length === 0) {

                // 只调用工具、没有正文的回合不算异常，别把它的 raw 也落盘（Tavern 每轮都会这样）。

                if (String(response.raw).indexOf(String.fromCharCode(34) + "call_") < 0) {

                    log("上游空正文 model=" + model + " raw=" + JSON.stringify(String(response.raw).slice(0, 600)));

                    dumpEmptyRaw(model, response.raw);

                }
            }
            if (shape.salvaged) log("失败调用救援 分支=" + (shape.salvageBranch || "-") + " name=" + shape.salvaged + " chars=" + shape.text.length + " model=" + model);
            if (shape.salvageBranch) sseNote(res, "x-pg-salvaged " + shape.salvageBranch);
            let finishReason = "stop";
            if (shape.calls.length > 0) {
                finishReason = "tool_calls";
                sseSend(res, "message", {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: requested,
                    choices: [ { index: 0, delta: { tool_calls: toolCallDeltasOf(shape.calls) }, finish_reason: null } ]
                });
            }
            const plan = shape.calls.length > 0 ? [] : fakeStreamSlices(shape.text);
            const fakeFirstAt = plan.length ? now() : 0;
            for (const step of plan) {
                sseSend(res, "message", {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: requested,
                    choices: [ { index: 0, delta: { content: step.delta }, finish_reason: null } ]
                });
                if (step.waitMs > 0) await sleepMs(step.waitMs);
            }
            const usage = extractUsage(response.raw);
            annotateRequest(request, { chars: shape.text.length, tokens: usage && usage.outputTokens, firstTextAt: fakeFirstAt, salvage: shape.salvageBranch });
            noteUsage(apiKey, usage);
            sseSend(res, "message", {
                id,
                object: "chat.completion.chunk",
                created,
                model: requested,
                choices: [ { index: 0, delta: {}, finish_reason: finishReason } ],
                usage: usagePayload(usage)
            });
            sseSend(res, "message", "[DONE]");
        } catch (error) {
            recordFailure(error, context, { status: 502, code: "upstream_error", message: "生成失败" });
            if (error.code === "upstream_policy_block") {
                log("上游策略拦截：正文位置补一帧提示 chars=" + POLICY_BLOCK_BODY.length);
                sseSend(res, "message", {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: requested,
                    choices: [ { index: 0, delta: { content: POLICY_BLOCK_BODY }, finish_reason: null } ]
                });
            }
            sseSend(res, "message", {
                error: {
                    code: error.code || "upstream_error",
                    message: error.message || "生成失败",
                    detail: error.detail || null
                }
            });
            sseSend(res, "message", "[DONE]");
        } finally {
            try { res.end(); } catch (_) {}
        }
        return;
    }

    sseStart(res);
    let firstTextAt = 0;
    const scanner = new TextStreamScanner((text) => {
        if (!firstTextAt) firstTextAt = now();
        sseSend(res, "message", {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [ { index: 0, delta: { content: text }, finish_reason: null } ]
        });
    });
    sseSend(res, "message", {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [ { index: 0, delta: { role: "assistant" }, finish_reason: null } ]
    });

    let request = null;
    let emitted = 0;
    const poolExcluded = new Set();
    const dispatch = (excludeKeys) => dispatchRequest({
        apiKey,
        model,
        requestBody: wire,
        stream: true,
        route: requestMode,
        excludeKeys,
        onChunk: (chunk) => {
            emitted += 1;
            scanner.push(chunk);
        }
    });
    const abort = () => {
        if (request && !request.finished) {
            try { request.executor.send({ type: "cancel", requestId: request.requestId }); } catch (_) {}
            request.settle({ ok: false, status: 499, error: { code: "client_closed", message: "客户端已断开" } });
        }
    };
    res.on("close", abort);
    let response;
    try {
        let poolAttempt = 0;
        let poolLastError = null;
        for (;;) {
            poolLastError = null;
            request = await dispatch(poolExcluded);
            context.requestId = request.requestId;
            let rejected = false;
            try {
                response = await request.promise;
            } catch (error) {
                if (emitted > 0) throw error;
                poolLastError = error;
                response = poolFailureResponseOf(error);
                rejected = true;
                if (!response) throw error;
            }
            // 池模式换号：只有还没写出任何正文时才能换（否则客户端已经看到半截）。
            const failure = POOL_ENABLED && emitted === 0 ? poolFailureOf(response) : null;
            if (failure && poolAttempt < POOL_MAX_ATTEMPTS - 1) {
                blockPoolMember(request.apiKey, model, failure.kind, failure.reason, failure.kind === "quota" ? quotaBlockMs(response.raw) : 0);
                if (!failure.switchable || !(await switchAccountFor(apiKey, model, failure))) break;
                poolAttempt += 1;
                context.retries += 1;
                log("换号重试 model=" + normalizeModelName(model) + " 失败账号=" + maskKey(request.apiKey) + " 原因=" + failure.reason);
                continue;
            }
            const failedStatus = rejected ? Number(poolLastError && poolLastError.status) || 0 : response.status;
            if (emitted === 0 && poolHasCandidate(apiKey, model, poolExcluded) && isTransientUpstreamStatus(failedStatus)) {
                log(`上游瞬时错误 ${failedStatus}，重试一次 key=${maskKey(request.apiKey)} model=${model}`);
                context.retries += 1;
                request = await dispatch(poolExcluded);
                context.requestId = request.requestId;
                response = await request.promise;
                poolLastError = null;
            }
            break;
        }
        if (poolLastError) throw poolLastError;
        const scanned = scanner.end();
        dumpRaw("sse", model, response.raw);
        let shape = withSearchSources(replyShape(response.raw, toolsForWire.length > 0), response.raw, searchWanted);
        if (shape.policyBlock) throw policyError(shape);
        if (armedSearch) {
            const settled = await resolveSearchTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = settled.response;
            shape = settled.shape;
        }
        if (armedUrl) {
            const read = await resolveUrlTurn({
                apiKey, model, messages, tools: toolsForWire, context,
                params: { temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, reasoning_effort: body.reasoning_effort },
                response, shape
            });
            response = read.response;
            shape = read.shape;
        }
        const full = shape.text;
        if (shape.salvaged) log("失败调用救援 分支=" + (shape.salvageBranch || "-") + " name=" + shape.salvaged + " chars=" + shape.text.length + " model=" + model);
        if (shape.salvageBranch) sseNote(res, "x-pg-salvaged " + shape.salvageBranch);
        if (!full) {

            // 只调用工具、没有正文的回合不算异常，别把它的 raw 也落盘（Tavern 每轮都会这样）。

            if (String(response.raw).indexOf(String.fromCharCode(34) + "call_") < 0) {

                log("上游空正文 model=" + model + " raw=" + JSON.stringify(String(response.raw).slice(0, 600)));

                dumpEmptyRaw(model, response.raw);

            }
        }
        if (full && full !== scanned) {
            if (!scanned) {
                sseSend(res, "message", {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model,
                    choices: [ { index: 0, delta: { content: full }, finish_reason: null } ]
                });
            } else if (full.startsWith(scanned)) {
                const rest = full.slice(scanned.length);
                if (rest) {
                    sseSend(res, "message", {
                        id,
                        object: "chat.completion.chunk",
                        created,
                        model,
                        choices: [ { index: 0, delta: { content: rest }, finish_reason: null } ]
                    });
                }
            }
        }
        if (shape.calls.length > 0) {
            sseSend(res, "message", {
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [ { index: 0, delta: { tool_calls: toolCallDeltasOf(shape.calls) }, finish_reason: null } ]
            });
        }
        const usage = extractUsage(response.raw);
        annotateRequest(request, { chars: (shape.text || "").length, tokens: usage && usage.outputTokens, firstTextAt, salvage: shape.salvageBranch });
        noteUsage(apiKey, usage);
        sseSend(res, "message", {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [ { index: 0, delta: {}, finish_reason: response.status >= 400 ? "error" : shape.calls.length > 0 ? "tool_calls" : "stop" } ],
            usage: usagePayload(usage)
        });
        sseSend(res, "message", "[DONE]");
    } catch (error) {
        recordFailure(error, context, { status: 502, code: "upstream_error", message: "生成失败" });
        if (error.code === "upstream_policy_block") {
            log("上游策略拦截：正文位置补一帧提示 chars=" + POLICY_BLOCK_BODY.length);
            sseSend(res, "message", {
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [ { index: 0, delta: { content: POLICY_BLOCK_BODY }, finish_reason: null } ]
            });
        }
        sseSend(res, "message", {
            error: {
                code: error.code || "upstream_error",
                message: error.message || "生成失败",
                detail: error.detail || null
            }
        });
        sseSend(res, "message", "[DONE]");
    } finally {
        res.off("close", abort);
        try { res.end(); } catch (_) {}
    }
}

/**
 * 语音合成的音色。上游只认 Gemini 的预置音色名；OpenAI 那套名字（alloy/nova/…）翻成最接近的一个，
 * 认不出来就回落到 TTS_VOICE，免得随便一个拼写让整条语音哑掉。
 */
const GEMINI_VOICES = [
    "Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr", "Callirrhoe", "Autonoe",
    "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi",
    "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird",
    "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"
];
const OPENAI_VOICE_MAP = {
    alloy: "Kore", echo: "Puck", fable: "Leda", onyx: "Charon", nova: "Aoede", shimmer: "Zephyr",
    sage: "Orus", coral: "Aoede", verse: "Puck", ballad: "Fenrir", ash: "Charon", marin: "Aoede", cedar: "Orus"
};
function ttsVoiceOf(voice) {
    const raw = String(voice == null ? "" : voice).trim();
    if (!raw) return TTS_VOICE;
    const known = GEMINI_VOICES.find((name) => name.toLowerCase() === raw.toLowerCase());
    if (known) return known;
    const mapped = OPENAI_VOICE_MAP[raw.toLowerCase()];
    if (mapped) {
        log("音色映射 voice=" + raw + " -> " + mapped);
        return mapped;
    }
    log("音色 " + raw + " 不认识，回落到 " + TTS_VOICE);
    return TTS_VOICE;
}

/**
 * OpenAI 的模型名（tts-1 / gpt-4o-mini-tts）与任何不属于 Gemini 的名字都指向同一个 TTS 模型。
 * 后者是方言切换的遗留：后台从 MiMo 切到 Gemini 时 model 字段常常还是 mimo-…，
 * 原样送上去会被上游当未知模型回 404，语音整轮失败。
 */
function ttsModelOf(requested) {
    const raw = String(requested == null ? "" : requested).trim();
    if (!raw) return TTS_MODEL;
    const name = normalizeModelName(raw);
    if (/^tts-/i.test(name) || /^gpt-4o/i.test(name)) return TTS_MODEL;
    if (!/^gemini/i.test(name)) {
        log("语音模型 " + name + " 不是 Gemini 的，回落到 " + TTS_MODEL);
        return TTS_MODEL;
    }
    return name;
}

/** speech_config 的形状：speech_config[0]=voice_config[0]=prebuilt_voice_config[0]=音色名。 */
function speechConfigOf(voice) {
    return [ [ [ voice ] ] ];
}

/**
 * 音频分片在响应里就是一串 [mime, base64] 的 Part（Part[2] inlineData）。
 * 逐片单独解码再拼字节，不拼 base64 字符串——分片长度不一定对齐 3 字节，
 * 直接串起来会解码出错误数据。
 */
function extractAudioPcm(raw) {
    const root = parseLooseJson(String(raw == null ? "" : raw));
    const chunks = [];
    const walk = (node) => {
        if (!Array.isArray(node)) return;
        if (node.length === 2 && typeof node[0] === "string" && typeof node[1] === "string" && node[0].startsWith("audio/")) {
            chunks.push({ mime: node[0], bytes: Buffer.from(node[1], "base64") });
            return;
        }
        for (const child of node) walk(child);
    };
    if (root != null) walk(root);
    if (chunks.length === 0) return null;
    return { mime: chunks[0].mime, pcm: Buffer.concat(chunks.map((chunk) => chunk.bytes)), chunks: chunks.length };
}

/** mime 形如 audio/l16; rate=24000; channels=1。 */
function audioParamsOf(mime) {
    const text = String(mime || "");
    const rateMatch = /rate=(\d+)/.exec(text);
    const channelMatch = /channels=(\d+)/.exec(text);
    const rate = rateMatch ? Number(rateMatch[1]) : TTS_SAMPLE_RATE;
    const channels = channelMatch ? Number(channelMatch[1]) : 1;
    return { rate: rate > 0 ? rate : TTS_SAMPLE_RATE, channels: channels > 0 ? channels : 1 };
}

/** 上游给的是裸 PCM，客户端要能直接播的文件，所以补 44 字节 WAV 头（16-bit）。 */
function wavOf(pcm, rate, channels) {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([ header, pcm ]);
}

/**
 * POST /v1/audio/speech：OpenAI 形状的语音合成。
 * 模型默认 gemini-3.8-flash-tts，音色走 generation_config[15]；
 * 上游回来的是 audio/l16 裸 PCM 分片，这里拼成一段再套 WAV 头。
 */
async function handleSpeech(req, res) {
    const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    const body = await readJsonBody(req, 1024 * 1024);
    const apiKey = String(body.apiKey || keyFromRequest(req, url) || "").trim();
    const context = requestErrorContext(res);
    context.apiKey = apiKey;
    if (!apiKey) throw httpError(401, "api_key_required", "缺少 API Key");
    if (!keyAllowed(apiKey)) throw httpError(401, "api_key_rejected", "API Key 无效");
    const model = ttsModelOf(body.model);
    context.model = model;
    const text = String(body.input == null ? (body.text == null ? "" : body.text) : body.input).trim();
    if (!text) throw httpError(400, "tts_text_required", "input 不能为空");
    if (text.length > TTS_TEXT_MAX_CHARS) throw httpError(400, "tts_text_too_long", "input 超过 " + TTS_TEXT_MAX_CHARS + " 字");
    const voice = ttsVoiceOf(body.voice);
    const format = String(body.response_format || "wav").toLowerCase();
    noteRequest(apiKey, model, false);
    const started = Date.now();
    const requestBody = buildWire(model, [ { role: "user", content: text } ], [], { speech_config: speechConfigOf(voice) });
    const request = await dispatchRequest({ apiKey, model, requestBody, stream: false, timeoutMs: config.ttsTimeoutMs });
    context.requestId = request.requestId;
    let response;
    try {
        response = await request.promise;
    } catch (error) {
        log("语音合成失败 model=" + model + " voice=" + voice + " status=" + (error && error.status) + " code=" + (error && error.code) + " msg=" + String((error && error.message) || "").slice(0, 200));
        throw error;
    }
    if (response.status >= 400) {
        log("语音合成失败 status=" + response.status + " model=" + model);
        throw Object.assign(httpError(response.status, "upstream_error", "上游返回 " + response.status), {
            detail: { body: String(response.raw).slice(0, 2000) }
        });
    }
    const notice = policyNoticeOf(response.raw);
    if (notice) throw policyError({ policyBlock: notice });
    const audio = extractAudioPcm(response.raw);
    if (!audio) {
        log("语音合成空结果 model=" + model + " raw=" + JSON.stringify(String(response.raw).slice(0, 400)));
        throw httpError(502, "tts_audio_missing", "上游没有返回音频");
    }
    const audioParams = audioParamsOf(audio.mime);
    const bytes = format === "pcm" ? audio.pcm : wavOf(audio.pcm, audioParams.rate, audioParams.channels);
    noteUsage(apiKey, extractUsage(response.raw));
    log("语音合成 model=" + model + " voice=" + voice + " chars=" + text.length + " pcm=" + audio.pcm.length + " chunks=" + audio.chunks + " format=" + format + " ms=" + (Date.now() - started));
    res.writeHead(200, {
        "content-type": format === "pcm" ? "audio/pcm" : "audio/wav",
        "content-length": bytes.length,
        "cache-control": "no-store"
    });
    res.end(bytes);
}

/**
 * POST /v1/images/generations：OpenAI 形状的最小生图接口。
 * 上游还是同一个 generateContent 通道：模型默认 gemini-3.1-flash-image，
 * 图片放在响应的 Part[2]（inlineData = [mime, base64]），文本通道读不到它。
 */
async function handleImageGenerations(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    const apiKey = String(body.apiKey || keyFromRequest(req, url) || "").trim();
    const context = requestErrorContext(res);
    context.apiKey = apiKey;
    if (!apiKey) throw httpError(401, "api_key_required", "缺少 API Key");
    if (!keyAllowed(apiKey)) throw httpError(401, "api_key_rejected", "API Key 无效");
    const model = normalizeModelName(body.model || IMAGE_MODEL);
    context.model = model;
    const prompt = String(body.prompt == null ? "" : body.prompt).trim();
    if (!prompt) throw httpError(400, "prompt_required", "prompt 不能为空");
    if (prompt.length > IMAGE_PROMPT_MAX_CHARS) throw httpError(400, "prompt_too_long", "prompt 超过 " + IMAGE_PROMPT_MAX_CHARS + " 字");
    const count = Math.min(Math.max(Math.floor(Number(body.n) || 1), 1), IMAGE_MAX_COUNT);
    if (body.size) log("生图忽略 size=" + String(body.size).slice(0, 40) + "（还没映射到 output_resolution）");
    noteRequest(apiKey, model, false);
    const started = Date.now();
    const images = [];
    for (let index = 0; index < count; index += 1) {
        const requestBody = buildWire(model, [ { role: "user", content: prompt } ], [], { image_output_mode: [ 2 ] });
        const request = await dispatchRequest({ apiKey, model, requestBody, stream: false });
        context.requestId = request.requestId;
        const response = await request.promise;
        if (response.status >= 400) {
            log("生图失败 status=" + response.status + " model=" + model);
            throw Object.assign(httpError(response.status, "upstream_error", "上游返回 " + response.status), {
                detail: { body: String(response.raw).slice(0, 2000) }
            });
        }
        const notice = policyNoticeOf(response.raw);
        if (notice) throw policyError({ policyBlock: notice });
        const found = extractInlineImages(response.raw);
        if (!found.length) {
            log("生图空结果 model=" + model + " raw=" + JSON.stringify(String(response.raw).slice(0, 400)));
            throw httpError(502, "image_missing", "上游没有返回图片");
        }
        images.push(...found);
        noteUsage(apiKey, extractUsage(response.raw));
    }
    log("图片生成 model=" + model + " n=" + images.length + " chars=" + images.reduce((sum, image) => sum + image.base64.length, 0) + " ms=" + (Date.now() - started));
    const urlMode = body.response_format === "url";
    sendJson(res, 200, {
        created: Math.floor(Date.now() / 1000),
        data: images.map((image) => urlMode
            ? { url: "data:" + image.mime + ";base64," + image.base64 }
            : { b64_json: image.base64 })
    });
}

/* ═══════════════════════════ 启动 ═══════════════════════════ */

const server = http.createServer((req, res) => {
    requestErrorContext(res);
    handleRequest(req, res).catch((error) => {
        const status = error.status || 500;
        if (status >= 500) log("请求处理失败：", req.method, req.url, error && error.message);
        // 非流式路径的失败都在这里出队：一条请求恰好记一条
        recordFailure(error, res.pgErrorContext, { status, code: "internal_error", message: "服务器内部错误" });
        sendJson(res, status, {
            error: {
                code: error.code || "internal_error",
                message: error.message || "服务器内部错误",
                ...(error.detail ? { detail: error.detail } : {})
            }
        });
    });
});

// 客户端（bot 的 undici）会复用长连接：Node 默认 5s 关空闲 socket，正好和复用撞上，
// 表现是同一条请求发两遍（第二次才是 800ms 后的重试）。把服务端的空闲阈值抬到客户端之上。
server.keepAliveTimeout = config.keepAliveTimeoutMs;
server.headersTimeout = config.headersTimeoutMs;

server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.replace(/\/+$/, "") !== WS_PATH) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    acceptWebSocket(req, socket, head, (connection) => handleExecutorConnection(connection, req));
});

server.on("clientError", (error, socket) => {
    try {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch (_) {}
});

function start() {
    apiKeysLoad();
    loadPoolState();
    ensureAdminAuth();
    server.listen(config.port, config.bindAddr, () => {
        const script = loadUserscript();
        log(`服务已启动 http://${config.bindAddr}:${config.port}  (v${SERVER_VERSION})`);
        // 两条入口共用同一套进程：账号池、告警、续期一律加载；保活常开，不跟哪条入口在用挂钩。
        waaAccountsLoad();
        loadAlertSettings();
        loadKeepaliveSettings();
        loadSalvageSettings();
        loadWaaModels();
        log("入口：WAA 直连 /v1* · 浏览器执行器 /page/v1*");
        waaStartCookieRotation();
        waaStartAccountProbe();
        waaStartTierProbe();
        waaStartInboxSync();
        log(`上游模式：WAA 直连（签名器 ${WAA_SIGNER_PATH}，账号 ${WAA_ACCOUNTS_PATH || "未配置"}，代理 ${WAA_PROXY || "直连"}）`);
        log(`执行器接入端点 ws://${config.bindAddr}:${config.port}${WS_PATH}`);
        log(`用户脚本：${config.userscriptPath}${script ? ` (v${script.version})` : "（未找到！请检查 USERSCRIPT_PATH）"}`);
        if (!config.apiKeys.length) {
            log("⚠️  未设置 API_KEYS：任何 Key 都能接入，仅建议在调试或内网环境这样运行。");
        } else {
            const fromFile = apiKeyStore.list.filter((item) => !item.disabled).length;
            const detail = fromFile ? `（环境变量 ${envApiKeys.length} + 后台 ${fromFile}）` : "";
            log(`已启用 Key 校验，共 ${config.apiKeys.length} 个 Key。${detail}`);
        }
    });
}

function shutdown(signal) {
    log(`收到 ${signal}，正在关闭…`);
    for (const executor of allExecutors()) {
        try { executor.close(1001, "server shutting down"); } catch (_) {}
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref?.();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (require.main === module) start();

module.exports = {
    buildWire,
    parseImageDataUrl,
    MAX_WIRE_IMAGES,
    MAX_IMAGE_BASE64_CHARS,
    MAX_WIRE_JSON_CHARS,
    extractResponseText,
    extractUsage,
    extractInlineImages,
    usageFeed,
    extractUserScriptVersion: () => (loadUserscript() || {}).version || "",
    TextStreamScanner,
    config,
    server,
    start,
    // 报错缓冲（测试用：直接注入条目 / 假执行器）
    RECENT_ERROR_LIMIT,
    recordError,
    recentErrorFeed,
    clampErrorLimit,
    executors
};

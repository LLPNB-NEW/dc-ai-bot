#!/usr/bin/env node
// 看/操作服务器上某台 Chrome 的本地网页窗口。零依赖，Node 22+（内置 WebSocket）。
// 用法：node viewer.cjs [cdpPort] [listenPort]     例如：node viewer.cjs 9223 6083
// 前提：本机已把服务器的 CDP 端口映射过来： ssh -N -L 9223:127.0.0.1:9223 用户@服务器
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const CDP_PORT = Number(process.argv[2] || process.env.CDP_PORT || 9222);
const LISTEN_PORT = Number(process.argv[3] || process.env.VIEWER_PORT || 6080);
const FPS_MS = Number(process.env.VIEWER_FRAME_MS || 320);
const QUALITY = Number(process.env.VIEWER_QUALITY || 55);
const PAGE = fs.readFileSync(path.join(__dirname, "page.html"), "utf8");

function cdpJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: CDP_PORT, path: p, timeout: 8000 }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (buf += c));
      res.on("end", () => { try { resolve(JSON.parse(buf)); } catch { reject(new Error("bad json from " + p)); } });
    });
    req.on("timeout", () => req.destroy(new Error("cdp timeout")));
    req.on("error", reject);
  });
}

function pickTab(tabs) {
  const pages = tabs.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const byUrl = (needle) => pages.find((t) => String(t.url || "").includes(needle));
  return byUrl("aistudio.google.com") || byUrl("accounts.google.com") || pages[0] || null;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg = null;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch { return; }
      if (!msg || !msg.id) return;
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(msg.error.message || "cdp error"));
      else slot.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const slot of this.pending.values()) slot.reject(new Error("cdp closed"));
      this.pending.clear();
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("timeout " + method)); } }, 15000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
}

let cdp = null;
let tabInfo = null;
let viewport = { w: 1280, h: 900 };

async function connect() {
  const tabs = await cdpJson("/json/list");
  const tab = pickTab(tabs);
  if (!tab) throw new Error("没有可用的标签页（浏览器起来了吗）");
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket 连不上端口 " + CDP_PORT)), { once: true });
  });
  cdp = new Cdp(ws);
  tabInfo = { title: tab.title || "", url: tab.url || "" };
  try {
    const m = await cdp.send("Page.getLayoutMetrics");
    const v = m.cssVisualViewport || m.visualViewport || {};
    viewport = { w: Math.round(v.clientWidth || 1280), h: Math.round(v.clientHeight || 900) };
  } catch (err) { /* 用默认值 */ }
}

async function screenshot() {
  const out = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: QUALITY });
  return Buffer.from(out.data, "base64");
}

const clients = new Set();
let pumping = false;

async function pump() {
  if (pumping) return;
  pumping = true;
  while (clients.size > 0) {
    try {
      if (!cdp) await connect();
      const buf = await screenshot();
      const frame = "data: " + buf.toString("base64") + "\n\n";
      for (const res of clients) { try { res.write(frame); } catch (err) { /* 断开的下轮清理 */ } }
    } catch (err) {
      cdp = null;
      const note = "event: down\ndata: " + JSON.stringify(String((err && err.message) || err)) + "\n\n";
      for (const res of clients) { try { res.write(note); } catch (e2) { /* ignore */ } }
    }
    await new Promise((r) => setTimeout(r, FPS_MS));
  }
  pumping = false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(PAGE);
    }
    if (url.pathname === "/meta") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      return res.end(JSON.stringify({ cdpPort: CDP_PORT, viewport, tab: tabInfo }));
    }
    if (url.pathname === "/shot") {
      if (!cdp) await connect();
      const buf = await screenshot();
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
      return res.end(buf);
    }
    if (url.pathname === "/frames") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write("retry: 1000\n\n");
      clients.add(res);
      req.on("close", () => { clients.delete(res); });
      pump();
      return;
    }
    if (url.pathname === "/input" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      await new Promise((r) => req.on("end", r));
      const msg = JSON.parse(body || "{}");
      if (!cdp) await connect();
      if (msg.kind === "click") {
        const base = { x: Number(msg.x) || 0, y: Number(msg.y) || 0, button: msg.button || "left", clickCount: 1 };
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: base.x, y: base.y, button: "none" });
        await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed" }, base));
        await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased" }, base));
      } else if (msg.kind === "text") {
        await cdp.send("Input.insertText", { text: String(msg.text || "") });
      } else if (msg.kind === "key") {
        const key = String(msg.key || "Enter");
        const base = {
          key: key,
          code: msg.code || key,
          windowsVirtualKeyCode: Number(msg.vk) || 0,
          nativeVirtualKeyCode: Number(msg.vk) || 0,
          modifiers: Number(msg.modifiers) || 0
        };
        if (msg.text) {
          await cdp.send("Input.dispatchKeyEvent", Object.assign({ type: "keyDown", text: String(msg.text), unmodifiedText: String(msg.text) }, base));
        } else {
          await cdp.send("Input.dispatchKeyEvent", Object.assign({ type: "keyDown" }, base));
        }
        await cdp.send("Input.dispatchKeyEvent", Object.assign({ type: "keyUp" }, base));
      } else if (msg.kind === "wheel") {
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          deltaX: Number(msg.deltaX) || 0,
          deltaY: Number(msg.deltaY) || 0
        });
      } else {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "unknown kind" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
  }
});

server.listen(LISTEN_PORT, "127.0.0.1", () => {
  console.log("远程 Chrome 窗口： http://127.0.0.1:" + LISTEN_PORT + "/   （CDP 127.0.0.1:" + CDP_PORT + "）");
});

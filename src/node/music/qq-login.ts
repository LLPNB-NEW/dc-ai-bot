/**
 * 手机 QQ 扫码登录，换 QQ 音乐 Cookie。
 *
 * 流程来自 L-1124/QQMusicApi 的 qqmusic_api/modules/login.py：
 * ptqrshow 取二维码 -> ptqrlogin 轮询 -> check_sig 取 p_skey ->
 * graph.qq.com/oauth2.0/authorize 取 code -> musicu.fcg 换 musickey。
 *
 * Cookie 只在服务端保存，poll 的结果永远不会带 Cookie。
 */
import { randomUUID } from 'node:crypto';

import type { MusicQrLoginPoll, MusicQrLoginStart } from '../../core/music/port';

const PTLOGIN_REFERER = 'https://xui.ptlogin2.qq.com/';
const QR_SHOW_URL = 'https://ssl.ptlogin2.qq.com/ptqrshow';
const QR_LOGIN_URL = 'https://ssl.ptlogin2.qq.com/ptqrlogin';
const CHECK_SIG_URL = 'https://ssl.ptlogin2.graph.qq.com/check_sig';
const AUTHORIZE_URL = 'https://graph.qq.com/oauth2.0/authorize';
const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DEFAULT_TTL_MS = 180_000;
const MAX_SESSIONS = 3;

export interface LoginRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: 'follow' | 'manual';
}

export interface LoginResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type LoginFetch = (url: string, init?: LoginRequestInit) => Promise<LoginResponse>;

export interface QrLoginManagerOptions {
  /** 登录成功后的回调；返回值会作为 done 的 message 给页面看。 */
  onLogin: (cookie: string) => Promise<string | void> | string | void;
  fetch?: LoginFetch;
  now?: () => number;
  ttlMs?: number;
}

interface LoginSession {
  qrsig: string;
  expiresAt: number;
  lastStatus?: string;
}

interface Credential {
  musicid: number;
  musickey: string;
  strMusicid: string;
}

const defaultLoginFetch: LoginFetch = (url, init) => globalThis.fetch(url, init);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** QQ 的 hash33；ptqrtoken 用初始值 0，g_tk 用 5381。 */
export function hash33(input: string, initial = 0): number {
  let hash = initial >>> 0;
  for (const char of input) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    hash = (hash * 33 + code) >>> 0;
  }
  return hash & 0x7fffffff;
}

export interface PtuiCb {
  code: number;
  url: string;
  message: string;
}

/** ptuiCB('66','0','','0','二维码未失效。','') */
export function parsePtuiCb(text: string): PtuiCb | null {
  const call = /ptuiCB\(([\s\S]*?)\)/.exec(text);
  if (call === null) return null;
  const args: string[] = [];
  const pattern = /'((?:\\.|[^'])*)'/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(call[1] ?? '')) !== null) args.push(match[1] ?? '');
  if (args.length < 2) return null;
  const code = Number(args[0]);
  if (!Number.isInteger(code)) return null;
  return { code, url: args[2] ?? '', message: args[4] ?? '' };
}

function readSetCookies(headers: Headers): string[] {
  const candidate = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof candidate.getSetCookie === 'function') {
    const values = candidate.getSetCookie();
    if (values.length > 0) return values;
  }
  const raw = headers.get('set-cookie');
  if (raw === null || raw === '') return [];
  return raw.split(/,(?=\s*[^;,=]+=)/);
}

class CookieJar {
  readonly #values = new Map<string, string>();

  apply(headers: Headers): void {
    for (const line of readSetCookies(headers)) {
      const pair = line.split(';', 1)[0] ?? '';
      const equals = pair.indexOf('=');
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();
      if (name === '') continue;
      if (/^deleted$/i.test(value)) this.#values.delete(name);
      else if (value !== '') this.#values.set(name, value);
    }
  }

  get(name: string): string {
    return this.#values.get(name) ?? '';
  }

  header(): string {
    return [...this.#values.entries()].map(([name, value]) => name + '=' + value).join('; ');
  }

  names(): string {
    return [...this.#values.keys()].join(',');
  }
}

function queryValue(url: string, key: string): string {
  try {
    return new URL(url, 'https://graph.qq.com').searchParams.get(key) ?? '';
  } catch {
    return '';
  }
}

function redirectLabel(location: string): string {
  if (location === '') return 'none';
  try {
    const url = new URL(location);
    return url.host + url.pathname;
  } catch {
    return 'invalid';
  }
}

function isQqHost(location: string, base: string): boolean {
  try {
    const host = new URL(location, base).hostname;
    return host === 'qq.com' || host.endsWith('.qq.com');
  } catch {
    return false;
  }
}

function responseCode(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '?';
  const req = (value as Record<string, unknown>).req_0;
  if (typeof req !== 'object' || req === null) return '?';
  const record = req as Record<string, unknown>;
  const data = record.data;
  const nested = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).code : undefined;
  const code = record.code ?? nested;
  return typeof code === 'number' || typeof code === 'string' ? String(code) : '?';
}

function findCredential(value: unknown, depth = 0): Credential | null {
  if (depth > 6 || typeof value !== 'object' || value === null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCredential(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const musickey = typeof record.musickey === 'string' ? record.musickey.trim() : '';
  if (musickey !== '') {
    const rawId = record.musicid;
    const musicid = typeof rawId === 'number' ? rawId : typeof rawId === 'string' ? Number(rawId) : 0;
    const strMusicid = typeof record.str_musicid === 'string' ? record.str_musicid.trim() : '';
    const validId = (Number.isFinite(musicid) && musicid > 0) || strMusicid !== '';
    if (validId) return { musicid: Number.isFinite(musicid) ? musicid : 0, musickey, strMusicid };
  }
  for (const item of Object.values(record)) {
    const found = findCredential(item, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

export class QrLoginManager {
  readonly #onLogin: QrLoginManagerOptions['onLogin'];
  readonly #fetch: LoginFetch;
  readonly #clock: () => number;
  readonly #ttlMs: number;
  readonly #sessions = new Map<string, LoginSession>();

  constructor(options: QrLoginManagerOptions) {
    this.#onLogin = options.onLogin;
    this.#fetch = options.fetch ?? defaultLoginFetch;
    this.#clock = options.now ?? (() => Date.now());
    this.#ttlMs = Math.max(30_000, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  async start(): Promise<MusicQrLoginStart> {
    this.#prune();
    if (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.#sessions.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
      if (oldest !== undefined) this.#sessions.delete(oldest[0]);
    }
    const params = new URLSearchParams({
      appid: '716027609',
      e: '2',
      l: 'M',
      s: '3',
      d: '72',
      v: '4',
      t: String(Math.random()),
      daid: '383',
      pt_3rd_aid: '100497308',
    });
    const response = await this.#fetch(QR_SHOW_URL + '?' + params.toString(), {
      headers: { referer: PTLOGIN_REFERER, 'user-agent': USER_AGENT },
    });
    if (!response.ok) throw new Error('获取 QQ 登录二维码失败（HTTP ' + String(response.status) + '）');
    const jar = new CookieJar();
    jar.apply(response.headers);
    const qrsig = jar.get('qrsig');
    if (qrsig === '') throw new Error('QQ 登录没有返回 qrsig，稍后再试。');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error('QQ 登录返回了空二维码。');
    const id = randomUUID();
    const expiresAt = this.#clock() + this.#ttlMs;
    this.#sessions.set(id, { qrsig, expiresAt });
    console.info('[music] QQ 扫码二维码已生成');
    return {
      id,
      imageDataUrl: 'data:image/png;base64,' + Buffer.from(bytes).toString('base64'),
      expiresAt,
    };
  }

  async poll(id: string): Promise<MusicQrLoginPoll> {
    const session = this.#sessions.get(id);
    if (session === undefined) return { status: 'expired', message: '二维码已经失效，重新获取一张。' };
    if (this.#clock() >= session.expiresAt) {
      this.#sessions.delete(id);
      return { status: 'expired', message: '二维码过期了，重新获取一张。' };
    }
    const note = (status: string): void => {
      if (session.lastStatus === status) return;
      session.lastStatus = status;
      console.info('[music] QQ 扫码状态：' + status);
    };
    const params = new URLSearchParams({
      u1: 'https://graph.qq.com/oauth2.0/login_jump',
      ptqrtoken: String(hash33(session.qrsig)),
      ptredirect: '0',
      h: '1',
      t: '1',
      g: '1',
      from_ui: '1',
      ptlang: '2052',
      action: '0-0-' + String(this.#clock()),
      js_ver: '20102616',
      js_type: '1',
      pt_uistyle: '40',
      aid: '716027609',
      daid: '383',
      pt_3rd_aid: '100497308',
      has_onekey: '1',
    });
    let response: LoginResponse;
    try {
      response = await this.#fetch(QR_LOGIN_URL + '?' + params.toString(), {
        headers: {
          referer: PTLOGIN_REFERER,
          'user-agent': USER_AGENT,
          cookie: 'qrsig=' + session.qrsig,
        },
      });
    } catch (error) {
      return { status: 'error', message: '连接 QQ 登录服务失败：' + errorMessage(error) };
    }
    if (!response.ok) {
      return { status: 'error', message: 'QQ 登录服务返回 HTTP ' + String(response.status) };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      return { status: 'error', message: '读取 QQ 登录结果失败：' + errorMessage(error) };
    }
    const parsed = parsePtuiCb(text);
    if (parsed === null) {
      console.warn('[music] QQ 登录返回无法识别的内容：' + text.slice(0, 200));
      return { status: 'error', message: 'QQ 登录返回了无法识别的内容。' };
    }
    if (parsed.code === 66) {
      note('waiting');
      return { status: 'waiting', message: '等待扫码。' };
    }
    if (parsed.code === 67) {
      note('scanned');
      return { status: 'scanned', message: '已扫码，请在手机上确认登录。' };
    }
    if (parsed.code === 65) {
      note('expired');
      this.#sessions.delete(id);
      return { status: 'expired', message: '二维码过期了，重新获取一张。' };
    }
    if (parsed.code === 68) {
      note('refused');
      this.#sessions.delete(id);
      return { status: 'refused', message: '登录被取消了，重新扫码即可。' };
    }
    if (parsed.code !== 0) {
      return { status: 'error', message: parsed.message || 'QQ 登录返回了未知状态（' + String(parsed.code) + '）。' };
    }
    const sigx = queryValue(parsed.url, 'ptsigx');
    const uin = queryValue(parsed.url, 'uin');
    if (sigx === '' || uin === '') {
      console.warn('[music] QQ 登录成功但缺少授权参数 uin=' + (uin === '' ? 'no' : 'yes') + ' sigx=' + (sigx === '' ? 'no' : 'yes'));
      this.#sessions.delete(id);
      return { status: 'error', message: 'QQ 登录成功但没有拿到授权参数，重新扫码试试。' };
    }
    try {
      const cookie = await this.#authorize(uin, sigx);
      const saved = await this.#onLogin(cookie);
      this.#sessions.delete(id);
      return {
        status: 'done',
        message: typeof saved === 'string' && saved.trim() !== '' ? saved.trim() : '登录成功，现在可以播放 VIP 歌曲了。',
      };
    } catch (error) {
      console.warn('[music] QQ 扫码登录失败：' + errorMessage(error));
      this.#sessions.delete(id);
      return { status: 'error', message: errorMessage(error) };
    }
  }

  #prune(): void {
    const now = this.#clock();
    for (const [id, session] of this.#sessions) {
      if (now >= session.expiresAt) this.#sessions.delete(id);
    }
  }

  async #followCheckSig(location: string, jar: CookieJar): Promise<{ pSkey: string; code: string }> {
    let current = new URL(location, CHECK_SIG_URL).toString();
    for (let hop = 1; hop <= 5; hop += 1) {
      const response = await this.#fetch(current, {
        headers: { referer: PTLOGIN_REFERER, 'user-agent': USER_AGENT, cookie: jar.header() },
        redirect: 'manual',
      });
      if (response.status >= 400) throw new Error('QQ 登录跳转失败（HTTP ' + String(response.status) + '）');
      jar.apply(response.headers);
      const pSkey = jar.get('p_skey');
      const next = response.headers.get('location') ?? '';
      const code = queryValue(next, 'code') || queryValue(current, 'code');
      console.info(
        '[music] QQ check_sig 跳转 hop=' +
          String(hop) +
          ' status=' +
          String(response.status) +
          ' to=' +
          redirectLabel(next) +
          ' p_skey=' +
          (pSkey === '' ? 'no' : 'yes') +
          ' code=' +
          (code === '' ? 'no' : 'yes'),
      );
      if (pSkey !== '' || code !== '') return { pSkey, code };
      if (next === '' || response.status < 300 || response.status >= 400) break;
      if (!isQqHost(next, current)) break;
      current = new URL(next, current).toString();
    }
    return { pSkey: jar.get('p_skey'), code: '' };
  }

  async #authorize(uin: string, sigx: string): Promise<string> {
    console.info('[music] QQ 扫码已确认，开始换取 Cookie uin=' + uin.slice(0, 3) + '***');
    const jar = new CookieJar();
    const checkParams = new URLSearchParams({
      uin,
      pttype: '1',
      service: 'ptqrlogin',
      nodirect: '0',
      ptsigx: sigx,
      s_url: 'https://graph.qq.com/oauth2.0/login_jump',
      ptlang: '2052',
      ptredirect: '100',
      aid: '716027609',
      daid: '383',
      j_later: '0',
      low_login_hour: '0',
      regmaster: '0',
      pt_login_type: '3',
      pt_aid: '0',
      pt_aaid: '16',
      pt_light: '0',
      pt_3rd_aid: '100497308',
    });
    const check = await this.#fetch(CHECK_SIG_URL + '?' + checkParams.toString(), {
      headers: { referer: PTLOGIN_REFERER, 'user-agent': USER_AGENT },
      redirect: 'manual',
    });
    if (check.status >= 400) throw new Error('QQ 登录换取 p_skey 失败（HTTP ' + String(check.status) + '）');
    jar.apply(check.headers);
    let pSkey = jar.get('p_skey');
    const checkLocation = check.headers.get('location') ?? '';
    let code = queryValue(checkLocation, 'code');
    console.info(
      '[music] QQ check_sig status=' +
        String(check.status) +
        ' location=' +
        redirectLabel(checkLocation) +
        ' p_skey=' +
        (pSkey === '' ? 'no' : 'yes') +
        ' cookies=' +
        jar.names(),
    );
    if (pSkey === '' && code === '' && checkLocation !== '') {
      const followed = await this.#followCheckSig(checkLocation, jar);
      pSkey = followed.pSkey;
      code = followed.code;
    }
    if (pSkey === '' && code === '') throw new Error('QQ 登录没有拿到 p_skey，重新扫码试试。');

    if (code === '') {
      const authParams = new URLSearchParams({
        response_type: 'code',
        client_id: '100497308',
        redirect_uri: 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/',
        scope: 'get_user_info,get_app_friends',
        state: 'state',
        switch: '',
        from_ptlogin: '1',
        src: '1',
        update_auth: '1',
        openapi: '1010_1030',
        g_tk: String(hash33(pSkey, 5381)),
        auth_time: String(Math.floor(this.#clock() / 1000) * 1000),
        ui: randomUUID(),
      });
      const auth = await this.#fetch(AUTHORIZE_URL, {
        method: 'POST',
        headers: {
          referer: PTLOGIN_REFERER,
          'user-agent': USER_AGENT,
          'content-type': 'application/x-www-form-urlencoded',
          cookie: jar.header(),
        },
        body: authParams.toString(),
        redirect: 'manual',
      });
      const location = auth.headers.get('location') ?? '';
      code = queryValue(location, 'code');
      console.info(
        '[music] QQ authorize status=' +
          String(auth.status) +
          ' location=' +
          redirectLabel(location) +
          ' code=' +
          (code === '' ? 'no' : 'yes'),
      );
      if (code === '') throw new Error('QQ 授权没有返回 code，重新扫码试试。');
    }

    const musicBody = JSON.stringify({
      comm: {
        ct: 24,
        cv: 4747474,
        platform: 'yqq.json',
        uin: '0',
        g_tk: 5381,
        g_tk_new_20200303: 5381,
        format: 'json',
        inCharset: 'utf-8',
        outCharset: 'utf-8',
        notice: 0,
        need_new_code: 1,
        tmeLoginType: 2,
      },
      req_0: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } },
    });
    const music = await this.#fetch(MUSICU_URL, {
      method: 'POST',
      headers: {
        'user-agent': USER_AGENT,
        referer: 'https://y.qq.com/',
        'content-type': 'application/json;charset=UTF-8',
      },
      body: musicBody,
    });
    console.info('[music] QQ musicu status=' + String(music.status));
    if (!music.ok) throw new Error('QQ 音乐换取登录凭证失败（HTTP ' + String(music.status) + '）');
    let payload: unknown;
    try {
      payload = await music.json();
    } catch {
      throw new Error('QQ 音乐返回了无法解析的登录凭证。');
    }
    const credential = findCredential(payload);
    console.info('[music] QQ musicu credential=' + (credential === null ? 'no' : 'yes') + ' code=' + responseCode(payload));
    if (credential === null) throw new Error('QQ 音乐没有返回登录凭证，可能是账号或接口有变化。');
    const cookieUin = credential.strMusicid || (credential.musicid > 0 ? String(credential.musicid) : '');
    if (cookieUin === '') throw new Error('QQ 音乐登录凭证缺少 uin。');
    return (
      'uin=' + cookieUin + '; qqmusic_uin=' + cookieUin + '; qm_keyst=' + credential.musickey + '; qqmusic_key=' + credential.musickey
    );
  }
}

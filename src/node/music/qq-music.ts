/// <reference types="node" />
/**
 * QQ 音乐：搜索、取播放地址。
 *
 * 只负责把「歌名」变成可播放的 URL；cookie 仅进入请求头，不写日志、不返回给调用方。
 * 播放地址会失效（QQ CDN 返回 404），所以解析后一定先 HEAD 预检。
 */

export interface Song {
  mid: string;
  /** QQ 音乐实际文件 mid；vkey 的 filename 必须用它，不能用 songmid。 */
  mediaMid: string;
  name: string;
  singers: string[];
  durationSec: number;
  /** QQ 音乐标记的付费曲目；没有 cookie 时通常取不到地址。 */
  vip: boolean;
}

export interface PlayableSong {
  song: Song;
  url: string;
}

export interface QqPlaylist {
  name: string;
  songs: Song[];
}

export class MusicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MusicError';
  }
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface QqMusicOptions {
  cookie?: string;
  uin?: string;
  fetch?: FetchLike;
  /** 一次点歌最多试几个搜索结果，默认 5。 */
  maxCandidates?: number;
}

type Quality = 'M800' | 'M500' | 'C400';

// client_search_cp 从 2026-12 起对正常请求也返回 HTTP 500；search_for_qq_cp 返回同一份结构。
const SEARCH_URL = 'https://c.y.qq.com/soso/fcgi-bin/search_for_qq_cp';
const PLAYLIST_URL = 'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg';
const VKEY_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNumber(record: Record<string, unknown> | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readArray(record: Record<string, unknown> | null, key: string): unknown[] {
  const value = record?.[key];
  return Array.isArray(value) ? value : [];
}

/** QQ 接口偶尔把表情写成数字实体，直接显示会露出 &#10049; 这种文本。 */
function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (match, code: string) => {
      const point = Number(code);
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => {
      const point = Number.parseInt(code, 16);
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseSongRecord(item: unknown): Song | null {
  const record = asRecord(item);
  // 搜索接口用 songmid/songname；歌单接口里偶尔是 mid/name/title，两个都认。
  const mid = readString(record, 'songmid') ?? readString(record, 'mid');
  const rawName = readString(record, 'songname') ?? readString(record, 'name') ?? readString(record, 'title');
  if (!mid || !rawName) return null;
  const name = decodeEntities(rawName);
  const singers = readArray(record, 'singer')
    .map((entry) => readString(asRecord(entry), 'name'))
    .filter((entry): entry is string => entry !== null)
    .map((entry) => decodeEntities(entry));
  const pay = asRecord(record?.pay);
  const mediaMid = readString(record, 'media_mid') ?? readString(record, 'strMediaMid') ?? mid;
  return {
    mid,
    mediaMid,
    name,
    singers,
    durationSec: readNumber(record, 'interval') ?? 0,
    vip: readNumber(pay, 'payplay') === 1,
  };
}

export function parseSearchPayload(payload: unknown): Song[] {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const song = asRecord(data?.song);
  const list = readArray(song, 'list');
  const songs: Song[] = [];
  for (const item of list) {
    const song = parseSongRecord(item);
    if (song !== null) songs.push(song);
  }
  return songs;
}

/** 从 QQ 歌单链接、分享文本或裸数字里取出 disstid。 */
export function parsePlaylistId(ref: string): string {
  const text = ref.trim();
  const named = /(?:^|[?&])(?:disstid|id)=(\d+)/i.exec(text);
  if (named) return named[1] ?? '';
  const path = /\/playlist\/(\d+)/i.exec(text);
  if (path) return path[1] ?? '';
  const bare = /^(\d{3,})$/.exec(text);
  return bare ? (bare[1] ?? '') : '';
}

export function parsePlaylistPayload(payload: unknown): QqPlaylist {
  const root = asRecord(payload);
  const data = asRecord(root?.data) ?? root;
  const cd = asRecord(readArray(data, 'cdlist')[0]);
  const rawName = readString(cd, 'dissname') ?? readString(cd, 'diss_name') ?? readString(cd, 'name');
  const name = rawName === null ? 'QQ 歌单' : decodeEntities(rawName);
  const songs: Song[] = [];
  for (const item of readArray(cd, 'songlist')) {
    const song = parseSongRecord(item);
    if (song !== null) songs.push(song);
  }
  return { name, songs };
}

export function buildVkeyBody(
  songmid: string,
  quality: Quality,
  uin: string,
  mediaMid: string = songmid,
): Record<string, unknown> {
  const extension = quality === 'C400' ? 'm4a' : 'mp3';
  return {
    req_1: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        filename: [`${quality}${mediaMid}.${extension}`],
        guid: '10000',
        songmid: [songmid],
        songtype: [0],
        uin,
        loginflag: 1,
        platform: '20',
      },
    },
    loginUin: uin,
    comm: { uin, format: 'json', ct: 24, cv: 0 },
  };
}

function joinUrl(base: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith('//')) return `https:${path}`;
  return `${base.endsWith('/') ? base : `${base}/`}${path.replace(/^\//, '')}`;
}

export function parseVkeyPayload(payload: unknown): string | null {
  const root = asRecord(payload);
  const request = asRecord(root?.req_1) ?? asRecord(root?.req_0);
  const data = asRecord(request?.data);
  const first = asRecord(readArray(data, 'midurlinfo')[0]);
  const purl = readString(first, 'purl');
  if (!purl) return null;
  const sip = readArray(data, 'sip').find((entry): entry is string => typeof entry === 'string');
  if (!sip) return null;
  return joinUrl(sip, purl);
}

function extractUin(cookie: string | undefined, explicit: string | undefined): string {
  if (explicit && explicit.trim().length > 0) return normalizeUin(explicit.trim());
  if (!cookie) return '0';
  const match = /(?:^|;\s*)(?:uin|qqmusic_uin)=([^;]+)/i.exec(cookie);
  return match ? normalizeUin(decodeURIComponent(match[1] ?? '')) : '0';
}

function normalizeUin(value: string): string {
  const trimmed = value.trim();
  if (/^o\d+$/i.test(trimmed)) return trimmed.slice(1);
  return trimmed.length > 0 ? trimmed : '0';
}

export class QqMusicClient {
  #cookie: string;
  #uin: string;
  readonly #fetch: FetchLike;
  readonly #maxCandidates: number;

  constructor(options: QqMusicOptions = {}) {
    this.#cookie = options.cookie?.trim() ?? '';
    this.#uin = extractUin(this.#cookie, options.uin);
    this.#fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.#maxCandidates = Math.max(1, options.maxCandidates ?? 5);
  }

  /** 扫码登录成功后替换 Cookie，不用重启进程。 */
  setCookie(cookie: string, uin?: string): void {
    this.#cookie = cookie.trim();
    this.#uin = extractUin(this.#cookie, uin);
  }

  async search(query: string, limit = 8): Promise<Song[]> {
    const keyword = query.trim();
    if (keyword.length === 0) throw new MusicError('想听什么？告诉我歌名或歌手就行。');
    const url = `${SEARCH_URL}?p=1&n=${Math.max(1, Math.min(limit, 20))}&w=${encodeURIComponent(keyword)}&format=json`;
    const payload = await this.#getJson(url, '搜索');
    const songs = parseSearchPayload(payload);
    if (songs.length === 0) throw new MusicError(`QQ 音乐没找到「${keyword}」，换个关键词试试。`);
    return songs;
  }

  /**
   * 按 QQ 音乐搜索结果顺序找第一首真的能播的。
   * 付费歌的 purl 可能是空的；免费翻唱/现场版有时能作为后备。
   */
  async find(query: string): Promise<PlayableSong> {
    const songs = await this.search(query, 8);
    let lastError: MusicError | null = null;
    for (const song of songs.slice(0, this.#maxCandidates)) {
      try {
        return { song, url: await this.resolve(song) };
      } catch (error) {
        if (error instanceof MusicError) lastError = error;
      }
    }
    if (lastError && lastError.message.includes('VIP')) throw lastError;
    throw new MusicError(`没找到能播放的「${query.trim()}」，换首歌或补全歌手名试试。`);
  }

  /** QQ 歌单：只取歌单名与曲目，播放地址等到真正播这首时再取。 */
  async playlist(ref: string): Promise<QqPlaylist> {
    const id = parsePlaylistId(ref);
    if (id === '') throw new MusicError('这不是有效的 QQ 歌单链接或 ID。');
    const url =
      PLAYLIST_URL +
      '?type=1&json=1&utf8=1&onlysong=0&disstid=' +
      encodeURIComponent(id) +
      '&format=json&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0';
    const payload = await this.#getJson(url, '歌单');
    const playlist = parsePlaylistPayload(payload);
    if (playlist.songs.length === 0) throw new MusicError('这个 QQ 歌单是空的，或者没有公开曲目。');
    return playlist;
  }

  async resolve(song: Song): Promise<string> {
    const qualities: Quality[] = this.#cookie ? ['M800', 'M500', 'C400'] : ['M500', 'C400'];
    for (const quality of qualities) {
      const payload = await this.#requestVkey(song, quality);
      const url = parseVkeyPayload(payload);
      if (url && (await this.#reachable(url))) return url;
    }
    if (song.vip && !this.#cookie) {
      throw new MusicError(`「${song.name}」需要 QQ 音乐 VIP 账号的 Cookie，或者换一首免费歌。`);
    }
    throw new MusicError(`「${song.name}」暂时没有可播放的地址（可能已下架或受版权限制）。`);
  }

  async #requestVkey(song: Song, quality: Quality): Promise<unknown> {
    const body = JSON.stringify(buildVkeyBody(song.mid, quality, this.#uin, song.mediaMid));
    const response = await this.#fetch(VKEY_URL, {
      method: 'POST',
      headers: this.#jsonHeaders(),
      body,
    });
    if (!response.ok) throw new MusicError(`QQ 音乐取播放地址失败（HTTP ${response.status}）`);
    try {
      return await response.json();
    } catch {
      throw new MusicError('QQ 音乐返回了无法解析的数据。');
    }
  }

  async #reachable(url: string): Promise<boolean> {
    try {
      const response = await this.#fetch(url, {
        method: 'HEAD',
        headers: { ...this.#audioHeaders() },
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async #getJson(url: string, label: string): Promise<unknown> {
    const response = await this.#fetch(url, { headers: this.#commonHeaders() });
    if (!response.ok) throw new MusicError(`QQ 音乐${label}失败（HTTP ${response.status}）`);
    try {
      return await response.json();
    } catch {
      throw new MusicError('QQ 音乐返回了无法解析的数据。');
    }
  }

  #commonHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'user-agent': USER_AGENT,
      referer: 'https://y.qq.com/',
      accept: 'application/json, text/plain, */*',
    };
    if (this.#cookie) headers.cookie = this.#cookie;
    return headers;
  }

  #jsonHeaders(): Record<string, string> {
    return { ...this.#commonHeaders(), 'content-type': 'application/json;charset=UTF-8' };
  }

  #audioHeaders(): Record<string, string> {
    return { 'user-agent': USER_AGENT, referer: 'https://y.qq.com/' };
  }
}

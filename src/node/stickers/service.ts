/**
 * §105 表情库的 Node 实现：抓取、认图命名、贴图、后台增删改查。
 *
 * 四条自我约束：
 *   1. 只有服务器管理员（ADMINISTRATOR 或 MANAGE_GUILD）能往库里加：抓取是写操作，
 *      成员随手 @ 一下不能把频道里的图塞进公共库；
 *   2. 认图只是命名，不是准入门槛：没有表情模型、或模型挂了，就用来源里的名字兜底，
 *      抓取本身照样成功；
 *   3. 下载走 SSRF 白名单（core/stickers/sticker.ts 的 isAllowedStickerUrl）并硬卡 512KB，
 *      用户给的链接不能把容器里的内网地址当图源；
 *   4. 库里存 base64，列表查询不带 data——后台列表和工具描述永远不拉整张图。
 */
import { createHash, randomUUID } from 'node:crypto';
import { buildDescribeRequest, parseDescribeOutput, type DescribeTarget } from '../../core/chat/emoji-describe';
import type { SqlDatabase } from '../../core/db/sql';
import type { KeyRepository, ReactionModelStore } from '../../core/ports';
import { orderKeysForModel } from '../../core/providers/key-match';
import {
  clampStickerDescription,
  clampStickerName,
  collectStickerCandidates,
  emojiCdnUrl,
  fallbackStickerName,
  isAllowedStickerUrl,
  isStickerMediaType,
  mediaTypeForUrl,
  normalizeStickerInput,
  urlPath,
} from '../../core/stickers/sticker';
import {
  STICKER_EMOJI_IMPORT_DEFAULT,
  STICKER_EMOJI_IMPORT_MAX,
  STICKER_IMPORT_MAX,
  STICKER_LIBRARY_MAX,
  STICKER_MAX_BYTES,
  STICKER_NAMING_BATCH,
  STICKER_RENAME_LIMIT,
  STICKER_RENAME_LIMIT_MAX,
} from '../../core/stickers/types';
import type {
  StickerAdminPort,
  StickerAction,
  StickerBulkResult,
  StickerCandidate,
  StickerEntry,
  StickerImportResult,
  StickerInput,
  StickerOutcome,
  StickerPort,
  StickerRenameResult,
  StickerSource,
  StickerSourceKind,
} from '../../core/stickers/types';
import type { LlmImage, LlmProvider, ProviderId, ReactionModelConfig } from '../../core/types';
import { StickerStore } from '../../workers/db/sticker-store';
import { DEFAULT_API_BASE, type ChannelRestOptions } from '../../workers/discord/rest';

export interface StickerServiceOptions {
  db: SqlDatabase;
  botToken: string;
  /** 便于测试注入；缺省时调用才读 globalThis.fetch */
  fetch?: typeof fetch;
  apiBase?: string;
  reactionModels: ReactionModelStore;
  keys: KeyRepository;
  providers: Record<ProviderId, LlmProvider>;
  now?: () => Date;
  id?: () => string;
}

export interface StickerService extends StickerPort, StickerAdminPort {}

/** ADMINISTRATOR 与 MANAGE_GUILD 两个位：任一为真就算管理员 */
const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;

/** 一次抓取最多处理几个候选：抓 6 张已经够用，再多就是误触 */
const GRAB_LIMIT = STICKER_NAMING_BATCH;

/** 提示词里最多列几个名字（§113）：模型照这份清单挑图，列太多会挤掉正文的空间 */
const STICKER_PROMPT_NAMES = 120;


/** 导入的入参归一：链接导入名字空着，表情导入带来表情名 */
interface ImportSource {
  url: string;
  label: string;
  sourceKind: StickerSourceKind;
}

interface DiscordMessagePayload {
  content?: string;
  attachments?: Array<{ url?: string; content_type?: string; filename?: string; size?: number }>;
  sticker_items?: Array<{ id?: string; name?: string; format_type?: number }>;
}

interface DiscordMemberPayload {
  roles?: string[];
}

interface DiscordRolePayload {
  id?: string;
  permissions?: string;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function base64Of(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function bytesOfBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}


/** 链接的文件名当兜底名字：识图模型没配时，至少让这些图互相分得开 */
function linkLabel(url: string): string {
  const path = urlPath(url);
  const base = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/** 批量操作的 id 清单：去空白、去重、封顶（一次最多摸一遍库的容量，别让请求无限长） */
function uniqueStickerIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (id === '') continue;
    seen.add(id);
    if (seen.size >= STICKER_LIBRARY_MAX) break;
  }
  return [...seen];
}

/** HTTP 状态码写在错误里：调用方要靠它区分「消息没了（404）」与「其它失败」 */
class DiscordHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createStickerService(options: StickerServiceOptions): StickerService {
  const store = new StickerStore(options.db);
  const now = options.now ?? ((): Date => new Date());
  const newId = options.id ?? ((): string => 'stk-' + randomUUID());

  function doFetch(): typeof fetch {
    const injected = options.fetch;
    if (injected !== undefined) return injected;
    return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init);
  }

  async function discord<T>(path: string): Promise<T> {
    const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
    const response = await doFetch()(base + path, {
      headers: { authorization: 'Bot ' + options.botToken.trim() },
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new DiscordHttpError(response.status, 'discord HTTP ' + response.status + ': ' + text.slice(0, 200));
    }
    return (await response.json()) as T;
  }

  /** 成员在服务器里的有效权限：@everyone 角色（id 等于服务器 id）加上成员自己的角色 */
  async function isGuildManager(guildId: string, userId: string): Promise<boolean> {
    const [member, roles] = await Promise.all([
      discord<DiscordMemberPayload>('/guilds/' + encodeURIComponent(guildId) + '/members/' + encodeURIComponent(userId)),
      discord<DiscordRolePayload[]>('/guilds/' + encodeURIComponent(guildId) + '/roles'),
    ]);
    const memberRoles = new Set(Array.isArray(member.roles) ? member.roles : []);
    memberRoles.add(guildId);
    let permissions = 0n;
    for (const role of Array.isArray(roles) ? roles : []) {
      const id = role.id ?? '';
      if (id === '' || !memberRoles.has(id)) continue;
      const raw = role.permissions ?? '0';
      try {
        permissions |= BigInt(raw);
      } catch {
        // 权限位是坏字符串就当这个角色没有权限，不影响其它角色
      }
    }
    const has = (mask: bigint): boolean => (permissions & mask) === mask;
    return has(ADMINISTRATOR) || has(MANAGE_GUILD);
  }

  /**
   * 下载一张图：SSRF 白名单 + 512KB 硬上限。
   * 返回 null 表示这张图不能入库（超限、不是图片、网络失败），由调用方计「跳过」。
   */
  async function download(url: string): Promise<{ data: Uint8Array; mediaType: string } | null> {
    if (!isAllowedStickerUrl(url)) {
      console.warn('[stickers] 不支持的地址：' + url.slice(0, 120));
      return null;
    }
    try {
      const response = await doFetch()(url);
      if (!response.ok) {
        console.warn('[stickers] 下载失败 status=' + String(response.status) + ' ' + url.slice(0, 120));
        return null;
      }
      const declaredLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > STICKER_MAX_BYTES) {
        console.warn('[stickers] 图片超过上限：' + String(declaredLength) + ' bytes');
        return null;
      }
      const declared = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      const mediaType = isStickerMediaType(declared) ? declared : mediaTypeForUrl(url) ?? '';
      if (!isStickerMediaType(mediaType)) {
        console.warn('[stickers] 不是图片：' + declared + ' ' + url.slice(0, 120));
        return null;
      }
      const body = response.body;
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (body === null) {
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.byteLength === 0 || buffer.byteLength > STICKER_MAX_BYTES) return null;
        return { data: buffer, mediaType };
      }
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > STICKER_MAX_BYTES) {
          await reader.cancel();
          console.warn('[stickers] 图片超过上限，已中断下载');
          return null;
        }
        chunks.push(value);
      }
      if (total === 0) return null;
      const data = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { data, mediaType };
    } catch (error) {
      console.warn('[stickers] 下载出错：' + describeError(error));
      return null;
    }
  }

  /**
   * 用一个批次让表情模型给这些图起名。任何一步失败都返回空 Map：
   * 名字有兜底，抓取不能因为模型挂了而失败。
   */
  async function nameWithVision(items: ReadonlyArray<{ mediaType: string; data: Uint8Array }>): Promise<Map<number, string>> {
    const names = new Map<number, string>();
    if (items.length === 0) return names;
    let cfg: ReactionModelConfig | null = null;
    try {
      cfg = await options.reactionModels.get();
    } catch (error) {
      console.warn('[stickers] 读表情模型配置失败：' + describeError(error));
      return names;
    }
    if (cfg === null) return names;
    const targets: DescribeTarget[] = items.map((item, index) => {
      const image: LlmImage = { mediaType: item.mediaType, base64: base64Of(item.data) };
      return { id: String(index), name: 'sticker-' + String(index + 1), image };
    });
    const request = buildDescribeRequest(cfg, targets);
    const fetchImpl = doFetch();
    try {
      const enabled = await options.keys.listEnabled(cfg.provider);
      for (const key of orderKeysForModel(enabled, cfg.model)) {
        const provider = options.providers[cfg.provider];
        if (provider === undefined) break;
        try {
          const response = await provider.chat(request, { apiKey: key.apiKey, baseUrl: key.baseUrl, fetch: fetchImpl });
          for (const entry of parseDescribeOutput(response.text, targets)) {
            const index = Number(entry.emojiId);
            const name = clampStickerName(entry.description);
            if (Number.isInteger(index) && name !== '') names.set(index, name);
          }
          break;
        } catch (error) {
          console.warn('[stickers] 认图命名失败：' + describeError(error));
        }
      }
    } catch (error) {
      console.warn('[stickers] 认图命名失败：' + describeError(error));
    }
    return names;
  }

  /**
   * 重名会让模型和后台都分不清，入库前补一个序号。
   * exceptId 用于改名：自己占着旧名字不算撞，否则每张都会变成「名字 2」。
   */
  async function uniqueNameExcept(guildId: string, base: string, exceptId: string): Promise<string> {
    const wanted = clampStickerName(base) || '表情';
    let candidate = wanted;
    for (let index = 2; index <= 20; index += 1) {
      const existing = await store.findByName(guildId, candidate);
      if (existing === null || existing.id === exceptId) return candidate;
      candidate = clampStickerName(wanted + ' ' + String(index));
    }
    return clampStickerName(wanted + ' ' + String(Date.now() % 1000));
  }

  async function uniqueName(guildId: string, base: string): Promise<string> {
    return uniqueNameExcept(guildId, base, '');
  }

  async function grab(guildId: string, source: StickerSource): Promise<StickerOutcome> {
    if (guildId.trim() === '') return { ok: false, message: '这个功能要在服务器里用。' };
    const channelId = source.channelId.trim();
    const targetId = source.replyMessageId.trim() !== '' ? source.replyMessageId.trim() : source.messageId.trim();
    if (channelId === '' || targetId === '') {
      return { ok: false, message: '要抓哪条消息？回复那张图再 @我 说「抓表情」。' };
    }
    try {
      if (!(await isGuildManager(guildId, source.userId))) {
        return { ok: false, message: '只有服务器管理员能往表情库里加东西。' };
      }
    } catch (error) {
      console.warn('[stickers] 查权限失败：' + describeError(error));
      return { ok: false, message: '查不到你在这个服务器的权限，先确认机器人有查看成员的权限。' };
    }

    let payload: DiscordMessagePayload;
    try {
      payload = await discord<DiscordMessagePayload>(
        '/channels/' + encodeURIComponent(channelId) + '/messages/' + encodeURIComponent(targetId),
      );
    } catch (error) {
      if (error instanceof DiscordHttpError && error.status === 404) {
        return { ok: false, message: '读不到那条消息，可能已经删了。' };
      }
      console.warn('[stickers] 读消息失败：' + describeError(error));
      return { ok: false, message: '读那条消息失败，稍后再试。' };
    }

    const candidates: StickerCandidate[] = collectStickerCandidates({
      attachments: (payload.attachments ?? []).map((item) => ({
        url: item.url ?? '',
        mediaType: item.content_type ?? '',
        name: item.filename ?? '',
      })),
      stickers: (payload.sticker_items ?? []).map((item) => ({
        id: item.id ?? '',
        name: item.name ?? '',
        formatType: Number(item.format_type ?? 0),
      })),
      content: payload.content ?? '',
    }).slice(0, GRAB_LIMIT);

    if (candidates.length === 0) {
      return { ok: false, message: '这条消息里没有能抓的图、贴图或表情链接。' };
    }

    const skipped: string[] = [];
    const accepted: Array<{ candidate: StickerCandidate; data: Uint8Array; mediaType: string; sha256: string }> = [];
    let libraryFull = false;
    let total = await store.count(guildId);
    for (const candidate of candidates) {
      if (total >= STICKER_LIBRARY_MAX) {
        libraryFull = true;
        break;
      }
      const downloaded = await download(candidate.sourceUrl);
      if (downloaded === null) {
        skipped.push('下载不了或不是图片');
        continue;
      }
      const sha256 = sha256Hex(downloaded.data);
      const existing = await store.findByDigest(guildId, sha256);
      if (existing !== null) {
        skipped.push('「' + existing.name + '」已经在库里');
        continue;
      }
      accepted.push({ candidate, data: downloaded.data, mediaType: downloaded.mediaType, sha256 });
      total += 1;
    }

    if (accepted.length === 0) {
      const why = skipped.length > 0 ? '：' + skipped.join('；') : '';
      return {
        ok: false,
        message: libraryFull ? '表情库满了（上限 ' + String(STICKER_LIBRARY_MAX) + ' 张），先删几张再抓。' : '这次没有抓到新的图' + why + '。',
      };
    }

    const described = await nameWithVision(accepted.map((item) => ({ mediaType: item.mediaType, data: item.data })));
    const createdAt = now().toISOString();
    const created: StickerEntry[] = [];
    for (let index = 0; index < accepted.length; index += 1) {
      const item = accepted[index];
      const baseName = described.get(index) ?? fallbackStickerName(item.candidate);
      const name = await uniqueName(guildId, baseName);
      const entry: StickerEntry = {
        id: newId(),
        guildId,
        // 聊天里抓的图默认只给本服用：要不要全服共享是后台的事
        isGlobal: false,
        name,
        description: clampStickerDescription(''),
        sourceKind: item.candidate.sourceKind,
        sourceUrl: item.candidate.sourceUrl,
        mediaType: item.mediaType,
        bytes: item.data.byteLength,
        sha256: item.sha256,
        createdBy: source.userName.trim(),
        createdAt,
        sentCount: 0,
      };
      try {
        await store.insert(entry, base64Of(item.data));
        created.push(entry);
      } catch (error) {
        // 并发抓同一张图时唯一索引会抛：按「已经在库里」处理，不让整次抓取失败
        console.warn('[stickers] 入库失败：' + describeError(error));
        skipped.push('「' + name + '」入库失败');
      }
    }

    if (created.length === 0) {
      return { ok: false, message: '这次没有抓到新的图' + (skipped.length > 0 ? '：' + skipped.join('；') : '') + '。' };
    }
    const names = created.map((entry) => entry.name).join('、');
    const tail = skipped.length > 0 ? '（跳过 ' + String(skipped.length) + ' 个：' + skipped.join('；') + '）' : '';
    const message =
      '抓到 ' + String(created.length) + ' 张：' + names + (libraryFull ? '。库满了，后面的没抓。' : '') + tail;
    console.info('[stickers] 已入库 guild=' + guildId + ' count=' + String(created.length) + ' names=' + names);
    return { ok: true, message };
  }

  /**
   * 批量导入：后台粘一批链接，按 STICKER_IMPORT_MAX 截断后一张张下载入库。
   * 命名照旧走识图，但按 STICKER_NAMING_BATCH 分批问——上百张塞进一次请求会认错号。
   */
  async function importUrls(
    guildId: string,
    urls: readonly string[],
    createdBy: string,
    global = false,
  ): Promise<StickerImportResult> {
    if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
    const sources: ImportSource[] = [];
    const seen = new Set<string>();
    for (const raw of urls) {
      const url = raw.trim();
      if (url === '' || seen.has(url)) continue;
      seen.add(url);
      sources.push({ url, label: '', sourceKind: 'link' });
      if (sources.length >= STICKER_IMPORT_MAX) break;
    }
    return importCandidates(guildId, sources, createdBy, true, global);
  }

  /**
   * 本服自定义表情一键入库：名字同样交给识图模型（sticker-library-4 起），
   * 模型没配或认不出来时回落表情名，几百张的代价是慢，不是失败。
   * 表情清单只能读 bot 已在的服务器，不在的服还得把 bot 拉进去，或继续粘链接。
   */
  async function importEmojis(
    guildId: string,
    limit: number,
    createdBy: string,
    global = false,
  ): Promise<StickerImportResult> {
    if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
    const wanted = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit), 1), STICKER_EMOJI_IMPORT_MAX)
      : STICKER_EMOJI_IMPORT_DEFAULT;
    const listed = await discord<unknown>('/guilds/' + encodeURIComponent(guildId) + '/emojis');
    const sources: ImportSource[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(listed) ? listed : []) {
      if (typeof raw !== 'object' || raw === null) continue;
      const emoji = raw as { id?: unknown; name?: unknown; animated?: unknown };
      const id = typeof emoji.id === 'string' ? emoji.id.trim() : '';
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      sources.push({
        url: emojiCdnUrl(id, emoji.animated === true),
        label: typeof emoji.name === 'string' ? emoji.name : '',
        sourceKind: 'emoji',
      });
      if (sources.length >= wanted) break;
    }
    return importCandidates(guildId, sources, createdBy, true, global);
  }

  /** 下载 → 判重 → （可选）识图命名 → 入库：链接导入与表情导入共用这一条路径 */
  async function importCandidates(
    guildId: string,
    pending: readonly ImportSource[],
    createdBy: string,
    useVision: boolean,
    global: boolean,
  ): Promise<StickerImportResult> {
    const skipped: Array<{ url: string; reason: string }> = [];
    const accepted: Array<{ source: ImportSource; data: Uint8Array; mediaType: string; sha256: string }> = [];
    // 同一批里两张链接指向同一张图时，库里还查不到（尚未 insert），只能自己记一遍
    const acceptedDigests = new Set<string>();
    const total = await store.count(guildId);
    const room = Math.max(0, STICKER_LIBRARY_MAX - total);
    let full = room === 0;
    let index = 0;
    for (; index < pending.length; index += 1) {
      if (accepted.length >= room) {
        full = true;
        break;
      }
      const source = pending[index];
      const downloaded = await download(source.url);
      if (downloaded === null) {
        skipped.push({ url: source.url, reason: '下载不了或不是图片' });
        continue;
      }
      const sha256 = sha256Hex(downloaded.data);
      const existing = await store.findByDigest(guildId, sha256);
      if (existing !== null) {
        skipped.push({ url: source.url, reason: '「' + existing.name + '」已经在库里' });
        continue;
      }
      if (acceptedDigests.has(sha256)) {
        skipped.push({ url: source.url, reason: '这一批里重复的图' });
        continue;
      }
      acceptedDigests.add(sha256);
      accepted.push({ source, data: downloaded.data, mediaType: downloaded.mediaType, sha256 });
    }

    const imported: Array<{ id: string; name: string }> = [];
    const createdAt = now().toISOString();
    for (let start = 0; start < accepted.length; start += STICKER_NAMING_BATCH) {
      const slice = accepted.slice(start, start + STICKER_NAMING_BATCH);
      const described = useVision
        ? await nameWithVision(slice.map((item) => ({ mediaType: item.mediaType, data: item.data })))
        : null;
      for (let offset = 0; offset < slice.length; offset += 1) {
        const item = slice[offset];
        const label = item.source.label.trim() !== '' ? item.source.label : linkLabel(item.source.url);
        const fallback = fallbackStickerName({ sourceKind: item.source.sourceKind, sourceUrl: item.source.url, label });
        const proposed = described?.get(offset) ?? fallback;
        const name = await uniqueName(guildId, proposed);
        const entry: StickerEntry = {
          id: newId(),
          guildId,
          isGlobal: global,
          name,
          description: clampStickerDescription(''),
          sourceKind: item.source.sourceKind,
          sourceUrl: item.source.url,
          mediaType: item.mediaType,
          bytes: item.data.byteLength,
          sha256: item.sha256,
          createdBy: createdBy.trim(),
          createdAt,
          sentCount: 0,
        };
        try {
          await store.insert(entry, base64Of(item.data));
          imported.push({ id: entry.id, name: entry.name });
        } catch (error) {
          console.warn('[stickers] 批量导入入库失败：' + describeError(error));
          skipped.push({ url: item.source.url, reason: '入库失败' });
        }
      }
    }

    const after = await store.count(guildId);
    console.info(
      '[stickers] 批量导入完成 guild=' + guildId + ' imported=' + String(imported.length) +
        ' skipped=' + String(skipped.length) + ' full=' + String(full),
    );
    return { imported, skipped, full, remaining: full ? pending.length - index : 0, total: after };
  }

  /**
   * 库里已有的表情重新认一遍名字：给早期「用表情原名入库」的那批补上描述性名字。
   * 只改 name，备注、来源、使用次数都不动；模型没给名字的那张保持原样。
   *
   * 一次只处理一小批（默认 STICKER_RENAME_LIMIT 张），由界面按 id 游标循环调用：
   * 整库一次跑完会顶到反代/Cloudflare 的 100 秒上限，用户在后台看到的是 HTTP 524。
   * 游标按 id 升序，改名不会把排序搅乱（按 name 排就不行）。
   */
  async function recognize(guildId: string, cursor: string, limit: number): Promise<StickerRenameResult> {
    if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
    const total = await store.count(guildId);
    // limit 没给、给 0 或给坏了都按默认一页走，别退化成一张一张地爬
    const wanted = Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.trunc(limit), STICKER_RENAME_LIMIT_MAX)
      : STICKER_RENAME_LIMIT;
    const entries = await store.listForRename(guildId, cursor.trim(), wanted);
    let renamed = 0;
    let kept = 0;
    let usedModel = false;
    const items: Array<{ entry: StickerEntry; data: Uint8Array }> = [];
    for (const entry of entries) {
      const found = await store.findData(guildId, entry.id);
      if (found === null) continue;
      items.push({ entry, data: bytesOfBase64(found.data) });
    }
    if (items.length > 0) {
      const described = await nameWithVision(
        items.map((item) => ({ mediaType: item.entry.mediaType, data: item.data })),
      );
      if (described.size > 0) usedModel = true;
      for (let offset = 0; offset < items.length; offset += 1) {
        const item = items[offset];
        const proposed = described.get(offset);
        if (proposed === undefined) {
          kept += 1;
          continue;
        }
        const name = await uniqueNameExcept(guildId, proposed, item.entry.id);
        if (name === item.entry.name) {
          kept += 1;
          continue;
        }
        try {
          await store.rename(guildId, item.entry.id, { name, description: item.entry.description });
          renamed += 1;
        } catch (error) {
          console.warn('[stickers] 重新识图改名失败：' + describeError(error));
          kept += 1;
        }
      }
    }
    const nextCursor = entries.length < wanted ? '' : entries[entries.length - 1].id;
    console.info(
      '[stickers] 重新识图完成 guild=' + guildId + ' cursor=' + cursor.trim() + ' processed=' +
        String(entries.length) + ' wanted=' + String(wanted) + ' renamed=' + String(renamed) +
        ' kept=' + String(kept) + ' model=' + String(usedModel) + ' next=' + nextCursor,
    );
    return { total, processed: entries.length, renamed, kept, usedModel, nextCursor };
  }

  async function send(guildId: string, query: string): Promise<StickerOutcome> {
    if (guildId.trim() === '') return { ok: false, message: '这个功能要在服务器里用。' };
    const wanted = query.trim().slice(0, 60);
    // 没点名就随机挑一张：模型按场景自己决定了要贴，但说不出具体名字时也得贴得出来。
    let entry: StickerEntry | null = null;
    if (wanted === '') {
      const entries = await store.list(guildId);
      if (entries.length === 0) return { ok: false, message: '库里还没有表情，管理员可以先回复一张图说「抓表情」。' };
      entry = entries[Math.floor(Math.random() * entries.length)];
    } else {
      const matches = await store.search(guildId, wanted);
      if (matches.length === 0) {
        return { ok: false, message: '库里没有叫「' + wanted + '」的表情。' };
      }
      entry = matches[0];
    }
    const found = await store.findData(guildId, entry.id);
    if (found === null) return { ok: false, message: '那张表情刚刚被删了。' };
    try {
      await store.bumpSent(guildId, entry.id);
    } catch (error) {
      console.warn('[stickers] 记使用次数失败：' + describeError(error));
    }
    console.info('[stickers] 已贴出 guild=' + guildId + ' name=' + entry.name);
    return {
      ok: true,
      message: '贴了「' + entry.name + '」。',
      image: { data: bytesOfBase64(found.data), mime: entry.mediaType, prompt: '库表情：' + entry.name },
    };
  }

  async function describe(guildId: string): Promise<string> {
    if (guildId.trim() === '') return '';
    const entries = await store.list(guildId);
    if (entries.length === 0) return '库里还没有表情，管理员可以回复一张图 @我说「抓表情」。';
    const names = entries.slice(0, STICKER_PROMPT_NAMES).map((entry) => entry.name);
    const suffix = entries.length > names.length ? ' 等 ' + String(entries.length) + ' 张' : '';
    const shared = entries.filter((entry) => entry.isGlobal).length;
    const scope = shared > 0 ? '，其中 ' + String(shared) + ' 张所有服务器通用' : '';
    return '库里 ' + String(entries.length) + ' 张' + scope + '：' + names.join('、') + suffix;
  }


  async function setGlobalMany(
    guildId: string,
    ids: readonly string[],
    isGlobal: boolean,
  ): Promise<StickerBulkResult> {
    if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
    const wanted = uniqueStickerIds(ids);
    if (wanted.length === 0) throw new Error('至少要选一张表情。');
    let done = 0;
    let missing = 0;
    let failed = 0;
    for (const id of wanted) {
      try {
        const updated = await store.setGlobal(guildId, id, isGlobal);
        if (updated === null) missing += 1;
        else done += 1;
      } catch (error) {
        failed += 1;
        console.warn('[stickers] 批量改共享范围失败 id=' + id + '：' + describeError(error));
      }
    }
    console.info(
      '[stickers] 批量共享范围 guild=' + guildId + ' global=' + String(isGlobal) +
        ' done=' + String(done) + ' missing=' + String(missing) + ' failed=' + String(failed),
    );
    return { done, missing, failed };
  }

  async function removeMany(guildId: string, ids: readonly string[]): Promise<StickerBulkResult> {
    if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
    const wanted = uniqueStickerIds(ids);
    if (wanted.length === 0) throw new Error('至少要选一张表情。');
    let done = 0;
    let missing = 0;
    let failed = 0;
    for (const id of wanted) {
      try {
        const removed = await store.remove(guildId, id);
        if (removed) done += 1;
        else missing += 1;
      } catch (error) {
        failed += 1;
        console.warn('[stickers] 批量删除失败 id=' + id + '：' + describeError(error));
      }
    }
    console.info(
      '[stickers] 批量删除 guild=' + guildId + ' done=' + String(done) +
        ' missing=' + String(missing) + ' failed=' + String(failed),
    );
    return { done, missing, failed };
  }

  return {
    available(guildId: string): boolean {
      return guildId.trim() !== '';
    },

    describe,

    async execute(guildId: string, action: StickerAction, source: StickerSource): Promise<StickerOutcome> {
      if (action.action === 'grab') return grab(guildId, source);
      if (action.action === 'send') return send(guildId, action.query ?? '');
      return { ok: true, message: await describe(guildId) };
    },

    async list(guildId: string): Promise<StickerEntry[]> {
      return store.list(guildId);
    },

    async rename(guildId: string, id: string, input: StickerInput): Promise<StickerEntry> {
      const normalized = normalizeStickerInput(input);
      if (normalized.name === '') throw new Error('名字不能为空。');
      const updated = await store.rename(guildId, id, normalized);
      if (updated === null) throw new Error('找不到这张表情。');
      return updated;
    },

    async remove(guildId: string, id: string): Promise<void> {
      const removed = await store.remove(guildId, id);
      if (!removed) throw new Error('找不到这张表情。');
    },

    async read(guildId: string, id: string): Promise<{ entry: StickerEntry; data: Uint8Array } | null> {
      const found = await store.findData(guildId, id);
      return found === null ? null : { entry: found.entry, data: bytesOfBase64(found.data) };
    },

    async setGlobal(guildId: string, id: string, isGlobal: boolean): Promise<StickerEntry> {
      if (guildId.trim() === '') throw new Error('服务器 ID 不能为空。');
      const updated = await store.setGlobal(guildId, id, isGlobal);
      if (updated === null) throw new Error('找不到这张表情。');
      console.info(
        '[stickers] 共享范围已改 guild=' + guildId + ' id=' + id + ' global=' + String(isGlobal),
      );
      return updated;
    },

    setGlobalMany,
    removeMany,
    importUrls,
    importEmojis,
    recognize,
  };
}

/**
 * §105 表情库的纯函数：URL 识别、名字裁长、SSRF 白名单判断。
 * 这里不碰网络、不碰数据库，测试可以直接跑；下载与认图在 src/node/stickers/service.ts。
 */
import { STICKER_NAME_MAX, STICKER_DESCRIPTION_MAX, STICKER_MEDIA_TYPES } from './types';
import type { StickerCandidate, StickerInput, StickerSourceKind } from './types';

/** 图片扩展名 → 媒体类型：链接抓取只认这一张表，不做网页 og:image */
const EXTENSION_MEDIA_TYPES: ReadonlyArray<readonly [string, string]> = [
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.apng', 'image/apng'],
];

/** Discord 的表情 CDN：自定义表情按 id 取原图，animated 走 gif */
export const EMOJI_CDN_PREFIX = 'https://cdn.discordapp.com/emojis/';

/** Discord 的贴图 CDN：pngthumb 也能取，但原图更适合当表情用 */
export const STICKER_CDN_PREFIX = 'https://media.discordapp.net/stickers/';

/** 消息里的自定义表情：<:名字:id> 与动图 <a:名字:id> */
const CUSTOM_EMOJI_PATTERN = /<(a?):([A-Za-z0-9_~]+):(\d{15,25})>/g;

/** 消息里的裸链接：截到空白或尖括号为止，尾部标点单独剥 */
const LINK_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;

/** 链接尾部常被中文标点黏住，判定扩展名前先剥掉 */
const TRAILING_PUNCTUATION = /[),.;!?，。；！？、）】》"'\`]+$/;

export function clampStickerName(text: string): string {
  return text.trim().slice(0, STICKER_NAME_MAX);
}

export function clampStickerDescription(text: string): string {
  return text.trim().slice(0, STICKER_DESCRIPTION_MAX);
}

/** 后台改名字/备注的统一收窄：名字不能为空（空名字的图在工具描述里没法选） */
export function normalizeStickerInput(input: StickerInput): StickerInput {
  const name = clampStickerName(input.name);
  return { name, description: clampStickerDescription(input.description ?? '') };
}

export function isStickerMediaType(mediaType: string): boolean {
  const base = mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
  return STICKER_MEDIA_TYPES.includes(base);
}

/** 去掉查询串与锚点后的路径，用来判扩展名 */
export function urlPath(url: string): string {
  const cut = url.search(/[?#]/);
  return cut < 0 ? url : url.slice(0, cut);
}

/** 按扩展名判媒体类型；不是图片返回 null */
export function mediaTypeForUrl(url: string): string | null {
  const path = urlPath(url).toLowerCase();
  for (const [extension, mediaType] of EXTENSION_MEDIA_TYPES) {
    if (path.endsWith(extension)) return mediaType;
  }
  return null;
}

/** 自定义表情原图地址 */
export function emojiCdnUrl(id: string, animated: boolean): string {
  return EMOJI_CDN_PREFIX + id + (animated ? '.gif' : '.png');
}

/**
 * 贴图原图地址：format_type 1=PNG、2=APNG、4=GIF，3 是 Lottie（不是图片，抓不了）。
 * Discord 对 APNG 也只回 png，媒体类型按 png 记。
 */
export function stickerCdnUrl(id: string, formatType: number): string | null {
  if (formatType === 3) return null;
  return STICKER_CDN_PREFIX + id + (formatType === 4 ? '.gif' : '.png');
}

/** 消息里的自定义表情（同一个 id 只留一次） */
export function extractCustomEmojis(content: string): Array<{ name: string; id: string; animated: boolean }> {
  const found: Array<{ name: string; id: string; animated: boolean }> = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(CUSTOM_EMOJI_PATTERN)) {
    const id = match[3] ?? '';
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    found.push({ name: match[2] ?? '', id, animated: match[1] === 'a' });
  }
  return found;
}

/** 消息里指向图片文件的链接（同一地址只留一次） */
export function extractImageLinks(content: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(LINK_PATTERN)) {
    const raw = (match[0] ?? '').replace(TRAILING_PUNCTUATION, '');
    if (raw === '' || seen.has(raw)) continue;
    if (mediaTypeForUrl(raw) === null) continue;
    seen.add(raw);
    found.push(raw);
  }
  return found;
}

/** 从 Discord 消息里凑出所有候选项：附件 → 贴图 → 自定义表情 → 链接（顺序即入库顺序） */
export function collectStickerCandidates(input: {
  attachments?: ReadonlyArray<{ url?: string; mediaType?: string; name?: string }>;
  stickers?: ReadonlyArray<{ id?: string; name?: string; formatType?: number }>;
  content?: string;
}): StickerCandidate[] {
  const candidates: StickerCandidate[] = [];
  for (const attachment of input.attachments ?? []) {
    const url = (attachment.url ?? '').trim();
    if (url === '') continue;
    const mediaType = (attachment.mediaType ?? '').trim().toLowerCase();
    if (mediaType !== '' && isStickerMediaType(mediaType)) {
      candidates.push({ sourceKind: 'attachment', sourceUrl: url, label: attachment.name ?? '' });
      continue;
    }
    if (mediaType === '' && mediaTypeForUrl(url) !== null) {
      candidates.push({ sourceKind: 'attachment', sourceUrl: url, label: attachment.name ?? '' });
    }
  }
  for (const sticker of input.stickers ?? []) {
    const id = (sticker.id ?? '').trim();
    if (id === '') continue;
    const url = stickerCdnUrl(id, Number(sticker.formatType ?? 0));
    if (url === null) continue;
    candidates.push({ sourceKind: 'sticker', sourceUrl: url, label: sticker.name ?? '' });
  }
  const content = input.content ?? '';
  for (const emoji of extractCustomEmojis(content)) {
    candidates.push({ sourceKind: 'emoji', sourceUrl: emojiCdnUrl(emoji.id, emoji.animated), label: emoji.name });
  }
  for (const link of extractImageLinks(content)) {
    candidates.push({ sourceKind: 'link', sourceUrl: link, label: '' });
  }
  return candidates;
}

/** 依据来源类型给一张占位名字：模型还没命名时用，最长按名字上限裁 */
export function fallbackStickerName(candidate: StickerCandidate): string {
  const fromLabel = clampStickerName(candidate.label.replace(/\.[A-Za-z0-9]+$/, ''));
  if (fromLabel !== '') return fromLabel;
  const labels: Record<StickerSourceKind, string> = {
    attachment: '抓到的图',
    sticker: '贴图',
    emoji: '表情',
    link: '链接图片',
  };
  return labels[candidate.sourceKind];
}

/**
 * SSRF 白名单：只放行 http/https，且目标不是本机/内网字面量。
 * 抓链接是用户给的地址，不能让它把容器里的 127.0.0.1 或内网服务当成图片源。
 */
export function isAllowedStickerUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return false;
  if (host === '::1' || host.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(host)) return false;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4 !== null) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    if (first === 0 || first === 10 || first === 127) return false;
    if (first === 169 && second === 254) return false;
    if (first === 172 && second >= 16 && second <= 31) return false;
    if (first === 192 && second === 168) return false;
    if (first === 100 && second >= 64 && second <= 127) return false;
    if (first === 198 && second >= 18 && second <= 19) return false;
  }
  return true;
}


/** 贴图指令前缀（§113）：模型在正文里写 `[[sticker:名字]]`，core 剥掉后去库里取那张当附件 */
export const STICKER_DIRECTIVE_PREFIX = '[[sticker:';

/**
 * `[[sticker:` + 任意非 `]`、非换行字符 + `]]`；可同行、可独占一行。
 * 这里不设长度上限：模型写超长名字也要整段剥掉（再按 STICKER_NAME_MAX 裁），
 * 否则一段没匹配上的语法会原样漏进用户看到的消息里。
 */
const STICKER_DIRECTIVE_PATTERN = /\[\[sticker:([^\]\n]+)\]\]/gu;

/**
 * 剥掉正文里所有 `[[sticker:…]]`：返回干净正文与第一个名字（一轮最多贴一张，后面的忽略）。
 * 独占一行的指令整行删掉、行尾空白剥掉、连续空行压成一个、整体 trim——与 §28 的 [[react:]] 同一套规则。
 */
export function splitStickerDirective(raw: string): { text: string; name: string } {
  let name = '';
  const lines: string[] = [];
  for (const line of raw.split('\n')) {
    let stripped = false;
    const text = line
      .replace(STICKER_DIRECTIVE_PATTERN, (_match: string, inner: string): string => {
        const value = clampStickerName(inner.trim());
        if (name === '' && value !== '') name = value;
        stripped = true;
        return '';
      })
      .replace(/[ \t\r]+$/, '');
    if (stripped && text === '') continue;
    if (text === '' && lines.length > 0 && lines[lines.length - 1] === '') continue;
    lines.push(text);
  }
  return { text: lines.join('\n').trim(), name };
}

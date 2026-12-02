/**
 * 表情库后台接口：只驱动 StickerAdminPort，不 import node:*。
 * 未装配时整组回 501；抓取与贴图只发生在聊天工具里，这里只做列表、改名、删除、取原图。
 */
import type { Context, Hono } from 'hono';

import { extractImageLinks } from '../../core/stickers/sticker';
import type { StickerAdminPort } from '../../core/stickers/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function readText(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** urls 数组与整段粘贴文本两种都收：后台发数组，脚本直接糊一坨文本也行 */
function readUrls(body: Record<string, unknown>): string[] {
  const raw = body['urls'];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string');
  const text = readText(body, 'text');
  return text === '' ? [] : extractImageLinks(text);
}

/** 批量操作的 id 清单：只收字符串，空串与前后空白丢掉 */
function readIds(body: Record<string, unknown>): string[] {
  const raw = body['ids'];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** 数量框：非数字就交给服务层取默认值，不在路由里报错 */
function readCount(body: Record<string, unknown>): number {
  const value = body['limit'];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

/** 开关：true/false，字符串 true/false、1/0 也认，其它一律当 false */
function readFlag(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1') return true;
  }
  return false;
}

function readGuildId(c: Context, body?: Record<string, unknown> | null): string {
  const fromQuery = c.req.query('guildId');
  if (typeof fromQuery === 'string' && fromQuery.trim() !== '') return fromQuery.trim();
  return body === undefined || body === null ? '' : readText(body, 'guildId');
}

function badRequest(c: Context): Response {
  return c.json({ error: 'BAD_REQUEST' }, 400);
}

function unavailable(c: Context): Response {
  return c.json({ error: 'STICKERS_UNAVAILABLE' }, 501);
}

function failure(c: Context, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (/不能为空|找不到/.test(message)) return c.json({ error: 'BAD_REQUEST', message }, 400);
  return c.json({ error: 'STICKERS_FAILED', message }, 500);
}

export function registerStickerRoutes(app: Hono, stickers: StickerAdminPort | undefined): void {
  app.get('/api/stickers', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    try {
      const list = await stickers.list(guildId);
      return c.json({ ok: true, stickers: list });
    } catch (error) {
      return failure(c, error);
    }
  });

  // 批量导入：后台粘一批链接，一次最多 STICKER_IMPORT_MAX 条，前端自己分组循环
  app.post('/api/stickers/import', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    const urls = body === null ? [] : readUrls(body);
    if (guildId === '' || urls.length === 0) return badRequest(c);
    // 勾了「所有服务器可用」就把这一批都标成全局
    const global = body === null ? false : readFlag(body, 'global');
    try {
      const result = await stickers.importUrls(guildId, urls, '后台导入', global);
      return c.json({ ok: true, ...result });
    } catch (error) {
      return failure(c, error);
    }
  });

  // 本服自定义表情一键入库：后台点一下，服务层去拉 /guilds/{id}/emojis 再走同一条导入路径
  app.post('/api/stickers/import-emojis', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    const limit = body === null ? Number.NaN : readCount(body);
    const global = body === null ? false : readFlag(body, 'global');
    try {
      const result = await stickers.importEmojis(guildId, limit, '表情导入', global);
      return c.json({ ok: true, ...result });
    } catch (error) {
      return failure(c, error);
    }
  });

  // 重新识图命名：给库里已有的表情（尤其是早期用表情原名入库的那批）补描述性名字
  app.post('/api/stickers/recognize', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    // 一次只认一小批：整库一次跑完会顶到反代 100 秒上限（HTTP 524），界面按 id 游标循环调
    const cursor = body === null ? '' : readText(body, 'cursor');
    const limit = body === null ? Number.NaN : readCount(body);
    try {
      const result = await stickers.recognize(guildId, cursor, limit);
      return c.json({ ok: true, ...result });
    } catch (error) {
      return failure(c, error);
    }
  });

  // 批量操作：多选之后一次改共享范围或一次删除；逐张做，缺的/坏的计数后照样继续
  app.post('/api/stickers/bulk', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    const ids = body === null ? [] : readIds(body);
    if (guildId === '' || ids.length === 0) return badRequest(c);
    const action = body === null ? '' : readText(body, 'action');
    // 改范围必须显式说清改成什么，漏传 global 就 400，别把「收回本服」当默认
    if (action === 'scope' && (body === null || !('global' in body))) return badRequest(c);
    try {
      if (action === 'scope' && body !== null) {
        const result = await stickers.setGlobalMany(guildId, ids, readFlag(body, 'global'));
        return c.json({ ok: true, ...result });
      }
      if (action === 'delete') {
        const result = await stickers.removeMany(guildId, ids);
        return c.json({ ok: true, ...result });
      }
      return badRequest(c);
    } catch (error) {
      return failure(c, error);
    }
  });

  // 共享范围：把某条表情标成「所有服务器可用」或收回本服
  app.post('/api/stickers/:id/scope', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    // global 必须显式给：漏传就 400，别把「收回本服」当成默认动作
    if (body === null || guildId === '' || id === '' || !('global' in body)) return badRequest(c);
    try {
      const sticker = await stickers.setGlobal(guildId, id, readFlag(body, 'global'));
      return c.json({ ok: true, sticker });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/找不到/.test(message)) return c.json({ error: 'STICKER_NOT_FOUND', message }, 404);
      return failure(c, error);
    }
  });

  // 原图：后台用 <img src> 直接指向这里；data 只在库里是 base64，出站转回字节。
  app.get('/api/stickers/:id/file', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      const found = await stickers.read(guildId, id);
      if (found === null) return c.json({ error: 'STICKER_NOT_FOUND' }, 404);
      // 复制成新的 Uint8Array：Hono 的 c.body 只收 ArrayBuffer 背后的字节
      const bytes = new Uint8Array(found.data.byteLength);
      bytes.set(found.data);
      return c.body(bytes, 200, {
        'Content-Type': found.entry.mediaType,
        'Content-Length': String(bytes.byteLength),
        // 改名不改字节：按 id 缓存几分钟，后台翻页不用重复下载
        'Cache-Control': 'private, max-age=300',
      });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.patch('/api/stickers/:id', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const body = await readBody(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    if (body === null || guildId === '' || id === '') return badRequest(c);
    try {
      const sticker = await stickers.rename(guildId, id, {
        name: readText(body, 'name'),
        description: readText(body, 'description'),
      });
      return c.json({ ok: true, sticker });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.delete('/api/stickers/:id', async (c) => {
    if (stickers === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      await stickers.remove(guildId, id);
      return c.json({ ok: true });
    } catch (error) {
      return failure(c, error);
    }
  });
}

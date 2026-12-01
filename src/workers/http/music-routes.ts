/**
 * 语音房音乐控制卡的 HTTP 面：只读写 MusicPort，不 import node:*。
 * Workers 不装配 music，整组端点统一回 501；路由注册放在 app.ts 末尾。
 *
 * 房间级动作都要 body 里的 guildId（一次可以有多间在放）；收藏歌单与扫码登录是全局的，不要 guildId。
 */
import type { Context, Hono } from 'hono';

import type { MusicOutcome, MusicPort, MusicRepeatMode } from '../../core/music/port';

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

function readText(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' ? value.trim() : undefined;
}

function readFlag(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  return typeof value === 'boolean' ? value : undefined;
}

function badRequest(c: Context): Response {
  return c.json({ error: 'BAD_REQUEST' }, 400);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unavailable(c: Context): Response {
  return c.json({ error: 'MUSIC_UNAVAILABLE' }, 501);
}

/** 失败仍回 200 + ok:false：前端要展示的是音乐服务的原因，不是又一个 HTTP 错误码 */
function outcome(c: Context, result: MusicOutcome): Response {
  return c.json(result);
}

/** 房间级端点共用：body 里必须有 guildId。 */
async function readGuildBody(c: Context): Promise<{ body: Record<string, unknown>; guildId: string } | null> {
  const body = await readBody(c);
  if (body === null) return null;
  const guildId = readText(body, 'guildId');
  if (guildId === undefined || guildId === '') return null;
  return { body, guildId };
}

export function registerMusicRoutes(app: Hono, music: MusicPort | undefined): void {
  app.get('/api/music/status', async (c) => {
    if (music === undefined) return unavailable(c);
    return c.json(await music.status());
  });

  app.post('/api/music/guilds/enable', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    // channelId 可省：先启用这间，频道拿到房间状态后再选。
    const channelId = readText(parsed.body, 'channelId');
    return outcome(c, await music.enableGuild(parsed.guildId, channelId === '' ? undefined : channelId));
  });

  app.post('/api/music/guilds/disable', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    return outcome(c, await music.disableGuild(parsed.guildId));
  });

  app.post('/api/music/guilds/channel', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    const channelId = readText(parsed.body, 'channelId');
    if (channelId === undefined || channelId === '') return badRequest(c);
    return outcome(c, await music.setGuildChannel(parsed.guildId, channelId));
  });

  app.post('/api/music/login/qr', async (c) => {
    if (music === undefined || music.startQrLogin === undefined) return unavailable(c);
    try {
      return c.json(await music.startQrLogin());
    } catch (error) {
      return c.json({ error: 'QR_LOGIN_FAILED', message: errorMessage(error) }, 502);
    }
  });

  app.get('/api/music/login/qr/:id', async (c) => {
    if (music === undefined || music.pollQrLogin === undefined) return unavailable(c);
    const id = c.req.param('id').trim();
    if (id === '') return badRequest(c);
    try {
      return c.json(await music.pollQrLogin(id));
    } catch (error) {
      return c.json({ status: 'error', message: errorMessage(error) });
    }
  });

  app.post('/api/music/join', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    // channelId 可省：不传就进这间的默认频道
    const channelId = readText(parsed.body, 'channelId');
    return outcome(c, await music.join(parsed.guildId, channelId === '' ? undefined : channelId));
  });

  app.post('/api/music/leave', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    return outcome(c, await music.leave(parsed.guildId));
  });

  app.post('/api/music/skip', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    return outcome(c, await music.skip(parsed.guildId));
  });

  app.post('/api/music/mode', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    const { body, guildId } = parsed;
    let shuffle: boolean | undefined;
    if ('shuffle' in body) {
      if (typeof body.shuffle !== 'boolean') return badRequest(c);
      shuffle = body.shuffle;
    }
    let repeat: MusicRepeatMode | undefined;
    if ('repeat' in body) {
      const value = body.repeat;
      if (value !== 'off' && value !== 'one' && value !== 'all') return badRequest(c);
      repeat = value;
    }
    if (shuffle === undefined && repeat === undefined) return badRequest(c);
    return outcome(c, await music.setMode(guildId, shuffle, repeat));
  });

  app.post('/api/music/stop', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    return outcome(c, await music.stop(parsed.guildId));
  });

  app.post('/api/music/clear', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    return outcome(c, await music.clearQueue(parsed.guildId));
  });

  app.post('/api/music/play', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    const query = readText(parsed.body, 'query');
    if (query === undefined || query === '') return badRequest(c);
    if ('priority' in parsed.body && readFlag(parsed.body, 'priority') === undefined) return badRequest(c);
    return outcome(c, await music.play(parsed.guildId, query, readFlag(parsed.body, 'priority') === true));
  });

  app.post('/api/music/playlist', async (c) => {
    if (music === undefined) return unavailable(c);
    const parsed = await readGuildBody(c);
    if (parsed === null) return badRequest(c);
    const ref = readText(parsed.body, 'ref');
    if (ref === undefined || ref === '') return badRequest(c);
    if ('priority' in parsed.body && readFlag(parsed.body, 'priority') === undefined) return badRequest(c);
    return outcome(c, await music.playPlaylist(parsed.guildId, ref, readFlag(parsed.body, 'priority') === true));
  });

  app.get('/api/music/playlists', async (c) => {
    if (music === undefined) return unavailable(c);
    const status = await music.status();
    return c.json({ items: status.playlists });
  });

  app.post('/api/music/playlists', async (c) => {
    if (music === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const name = readText(body, 'name');
    const source = readText(body, 'source') ?? '';
    if (name === undefined || name === '') return badRequest(c);
    return outcome(c, await music.createPlaylist(name, source));
  });

  app.post('/api/music/playlists/:id/songs', async (c) => {
    if (music === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const query = readText(body, 'query');
    if (query === undefined || query === '') return badRequest(c);
    return outcome(c, await music.addPlaylistSong(c.req.param('id'), query));
  });

  app.delete('/api/music/playlists/:id/songs/:index', async (c) => {
    if (music === undefined) return unavailable(c);
    const index = Number(c.req.param('index'));
    if (!Number.isInteger(index) || index < 0) return badRequest(c);
    return outcome(c, await music.deletePlaylistSong(c.req.param('id'), index));
  });

  app.delete('/api/music/playlists/:id', async (c) => {
    if (music === undefined) return unavailable(c);
    return outcome(c, await music.deletePlaylist(c.req.param('id')));
  });
}

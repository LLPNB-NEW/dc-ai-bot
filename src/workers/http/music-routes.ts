/**
 * 语音房音乐控制卡的 HTTP 面：只读写 MusicPort，不 import node:*。
 * Workers 不装配 music，整组端点统一回 501；路由注册放在 app.ts 末尾。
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

export function registerMusicRoutes(app: Hono, music: MusicPort | undefined): void {
  app.get('/api/music/status', async (c) => {
    if (music === undefined) return unavailable(c);
    return c.json(await music.status());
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
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const channelId = readText(body, 'channelId');
    if (channelId === '') return badRequest(c);
    return outcome(c, await music.join(channelId));
  });

  app.post('/api/music/leave', async (c) => {
    if (music === undefined) return unavailable(c);
    return outcome(c, await music.leave());
  });

  app.post('/api/music/skip', async (c) => {
    if (music === undefined) return unavailable(c);
    return outcome(c, await music.skip());
  });

  app.post('/api/music/mode', async (c) => {
    if (music === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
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
    return outcome(c, await music.setMode(shuffle, repeat));
  });

  app.post('/api/music/stop', async (c) => {
    if (music === undefined) return unavailable(c);
    return outcome(c, await music.stop());
  });

  app.post('/api/music/play', async (c) => {
    if (music === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const query = readText(body, 'query');
    if (query === undefined || query === '') return badRequest(c);
    if ('priority' in body && readFlag(body, 'priority') === undefined) return badRequest(c);
    return outcome(c, await music.play(query, readFlag(body, 'priority') === true));
  });

  app.post('/api/music/playlist', async (c) => {
    if (music === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const ref = readText(body, 'ref');
    if (ref === undefined || ref === '') return badRequest(c);
    if ('priority' in body && readFlag(body, 'priority') === undefined) return badRequest(c);
    return outcome(c, await music.playPlaylist(ref, readFlag(body, 'priority') === true));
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

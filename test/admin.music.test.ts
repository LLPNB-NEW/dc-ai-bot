import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { MusicOutcome, MusicPort, MusicQrLoginPoll, MusicQrLoginStart, MusicStatus } from '../src/core/music/port';
import { registerMusicRoutes } from '../src/workers/http/music-routes';

const JSON_HEADERS = { 'content-type': 'application/json' };

const STATUS: MusicStatus = {
  configured: true,
  guilds: [
    { id: 'g-1', name: '一号服' },
    { id: 'g-2', name: '二号服' },
  ],
  rooms: [
    {
      guildId: 'g-1',
      guildName: '一号服',
      connected: true,
      channelId: 'voice-1',
      channelName: '常规',
      defaultChannelId: 'voice-1',
      current: { mid: 'mid-1', name: '晴天', singers: ['周杰伦'], durationSec: 269 },
      queue: [],
      channels: [{ id: 'voice-1', name: '常规' }],
      shuffle: false,
      repeat: 'off',
    },
  ],
  playlists: [{ id: 'pl_1', name: '深夜循环', count: 2, createdAt: '2026-11-20T00:00:00.000Z' }],
  cookieConfigured: true,
};

function outcome(message: string): MusicOutcome {
  return { ok: true, message };
}

function fakeMusic(calls: string[], overrides: Partial<MusicPort> = {}): MusicPort {
  return {
    available: () => true,
    describe: async () => '语音房：已连接「常规」',
    execute: async () => outcome('ok'),
    status: async () => STATUS,
    enableGuild: async (guildId, channelId) => {
      calls.push('enable:' + guildId + ':' + String(channelId));
      return outcome('已启用');
    },
    disableGuild: async (guildId) => {
      calls.push('disable:' + guildId);
      return outcome('已停用');
    },
    setGuildChannel: async (guildId, channelId) => {
      calls.push('channel:' + guildId + ':' + channelId);
      return outcome('已改频道');
    },
    join: async (guildId, channelId) => {
      calls.push('join:' + guildId + ':' + String(channelId));
      return outcome('已进入语音频道');
    },
    leave: async (guildId) => {
      calls.push('leave:' + guildId);
      return outcome('已退出语音频道');
    },
    skip: async (guildId) => {
      calls.push('skip:' + guildId);
      return outcome('已切歌');
    },
    stop: async (guildId) => {
      calls.push('stop:' + guildId);
      return outcome('已停止');
    },
    clearQueue: async (guildId) => {
      calls.push('clear:' + guildId);
      return outcome('已清空待播队列');
    },
    setMode: async (guildId, shuffle, repeat) => {
      calls.push('mode:' + guildId + ':' + String(shuffle) + ':' + String(repeat));
      return outcome('已切换');
    },
    play: async (guildId, query, priority) => {
      calls.push('play:' + guildId + ':' + query + (priority === true ? ':priority' : ''));
      return outcome('正在播放：' + query);
    },
    playPlaylist: async (guildId, ref, priority) => {
      calls.push('playlist:' + guildId + ':' + ref + (priority === true ? ':priority' : ''));
      return outcome('已加入歌单');
    },
    createPlaylist: async (name, source) => {
      calls.push('create:' + name + ':' + source);
      return outcome('已创建');
    },
    addPlaylistSong: async (playlistId, query) => {
      calls.push('add:' + playlistId + ':' + query);
      return outcome('已加歌');
    },
    deletePlaylist: async (playlistId) => {
      calls.push('delete:' + playlistId);
      return outcome('已删除');
    },
    deletePlaylistSong: async (playlistId, index) => {
      calls.push('remove:' + playlistId + ':' + String(index));
      return outcome('已移除');
    },
    startQrLogin: async (): Promise<MusicQrLoginStart> => {
      calls.push('qr:start');
      return { id: 'qr-1', imageDataUrl: 'data:image/png;base64,AA==', expiresAt: 123 };
    },
    pollQrLogin: async (id: string): Promise<MusicQrLoginPoll> => {
      calls.push('qr:poll:' + id);
      return { status: 'waiting', message: '等待扫码。' };
    },
    ...overrides,
  };
}

function makeApp(music: MusicPort | undefined): Hono {
  const app = new Hono();
  registerMusicRoutes(app, music);
  return app;
}

async function bodyOf(response: Response): Promise<unknown> {
  return await response.json();
}

async function post(app: Hono, path: string, body: unknown): Promise<Response> {
  return await app.request(path, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('音乐控制卡 HTTP：未接线统一 501', () => {
  it('所有 /api/music 端点都回 MUSIC_UNAVAILABLE', async () => {
    const app = makeApp(undefined);
    const requests: Array<[string, string, RequestInit | undefined]> = [
      ['GET', '/api/music/status', undefined],
      ['POST', '/api/music/guilds/enable', undefined],
      ['POST', '/api/music/guilds/disable', undefined],
      ['POST', '/api/music/guilds/channel', undefined],
      ['POST', '/api/music/join', undefined],
      ['POST', '/api/music/leave', undefined],
      ['POST', '/api/music/skip', undefined],
      ['POST', '/api/music/stop', undefined],
      ['POST', '/api/music/mode', undefined],
      ['POST', '/api/music/play', undefined],
      ['POST', '/api/music/playlist', undefined],
      ['GET', '/api/music/playlists', undefined],
      ['POST', '/api/music/login/qr', undefined],
      ['GET', '/api/music/login/qr/qr-1', undefined],
      ['POST', '/api/music/playlists', undefined],
      ['POST', '/api/music/playlists/pl_1/songs', undefined],
      ['DELETE', '/api/music/playlists/pl_1/songs/0', undefined],
      ['DELETE', '/api/music/playlists/pl_1', undefined],
    ];
    for (const [method, path, init] of requests) {
      const response = await app.request(path, init === undefined ? { method } : { method, ...init });
      expect(response.status).toBe(501);
      expect(await bodyOf(response)).toEqual({ error: 'MUSIC_UNAVAILABLE' });
    }
  });
});

describe('音乐控制卡 HTTP：扫码登录', () => {
  it('没有扫码能力时按未接线处理，会话异常回 502 与错误信息', async () => {
    const noLogin = makeApp(fakeMusic([], { startQrLogin: undefined, pollQrLogin: undefined }));
    const start = await noLogin.request('/api/music/login/qr', { method: 'POST' });
    expect(start.status).toBe(501);

    const failed = makeApp(
      fakeMusic([], {
        startQrLogin: async () => {
          throw new Error('QQ 登录服务不可用');
        },
      }),
    );
    const startFailed = await failed.request('/api/music/login/qr', { method: 'POST' });
    expect(startFailed.status).toBe(502);
    expect(await bodyOf(startFailed)).toEqual({ error: 'QR_LOGIN_FAILED', message: 'QQ 登录服务不可用' });

    const pollFailed = makeApp(
      fakeMusic([], {
        pollQrLogin: async () => {
          throw new Error('会话不存在');
        },
      }),
    );
    const poll = await pollFailed.request('/api/music/login/qr/qr-1');
    expect(poll.status).toBe(200);
    expect(await bodyOf(poll)).toEqual({ status: 'error', message: '会话不存在' });

    const emptyId = await pollFailed.request('/api/music/login/qr/%20');
    expect(emptyId.status).toBe(400);
    expect(await bodyOf(emptyId)).toEqual({ error: 'BAD_REQUEST' });
  });
});

describe('音乐控制卡 HTTP：房间与歌单', () => {
  it('状态与收藏歌单直接从 MusicPort 读出，播放列表只回摘要', async () => {
    const app = makeApp(fakeMusic([]));
    const status = await app.request('/api/music/status');
    expect(status.status).toBe(200);
    expect(await bodyOf(status)).toEqual(STATUS);

    const playlists = await app.request('/api/music/playlists');
    expect(await bodyOf(playlists)).toEqual({ items: STATUS.playlists });
  });

  it('启用、停用服务器与改默认频道把参数原样交给端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const enable = await post(app, '/api/music/guilds/enable', { guildId: ' g-2 ', channelId: ' voice-2 ' });
    expect(enable.status).toBe(200);
    expect(await bodyOf(enable)).toEqual({ ok: true, message: '已启用' });

    // 省略频道 = 先启用，频道稍后再选
    const enableBare = await post(app, '/api/music/guilds/enable', { guildId: 'g-3' });
    expect(enableBare.status).toBe(200);
    const enableBlank = await post(app, '/api/music/guilds/enable', { guildId: 'g-4', channelId: '  ' });
    expect(enableBlank.status).toBe(200);

    const channel = await post(app, '/api/music/guilds/channel', { guildId: 'g-2', channelId: 'voice-3' });
    expect(channel.status).toBe(200);

    const disable = await post(app, '/api/music/guilds/disable', { guildId: 'g-2' });
    expect(disable.status).toBe(200);
    expect(await bodyOf(disable)).toEqual({ ok: true, message: '已停用' });

    expect(calls).toEqual([
      'enable:g-2:voice-2',
      'enable:g-3:undefined',
      'enable:g-4:undefined',
      'channel:g-2:voice-3',
      'disable:g-2',
    ]);

    for (const body of [{}, { guildId: '  ' }, { guildId: 7 }, '[]', '{bad json']) {
      const badEnable = await post(app, '/api/music/guilds/enable', body);
      expect(badEnable.status).toBe(400);
      const badChannel = await post(app, '/api/music/guilds/channel', body);
      expect(badChannel.status).toBe(400);
    }
    expect((await post(app, '/api/music/guilds/disable', {})).status).toBe(400);
    expect(calls).toEqual([
      'enable:g-2:voice-2',
      'enable:g-3:undefined',
      'enable:g-4:undefined',
      'channel:g-2:voice-3',
      'disable:g-2',
    ]);
  });

  it('点歌、进房、切歌与停止带着 guildId 到端口，结果按 200 + ok 返回', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const play = await post(app, '/api/music/play', { guildId: 'g-1', query: ' 晴天 ' });
    expect(play.status).toBe(200);
    expect(await bodyOf(play)).toEqual({ ok: true, message: '正在播放：晴天' });

    const join = await post(app, '/api/music/join', { guildId: 'g-1', channelId: ' voice-1 ' });
    expect(join.status).toBe(200);
    expect(await bodyOf(join)).toEqual({ ok: true, message: '已进入语音频道' });

    // 不带频道就交给这间的默认频道
    const joinDefault = await post(app, '/api/music/join', { guildId: 'g-1' });
    expect(joinDefault.status).toBe(200);

    const skip = await post(app, '/api/music/skip', { guildId: 'g-1' });
    expect(await bodyOf(skip)).toEqual({ ok: true, message: '已切歌' });
    const stop = await post(app, '/api/music/stop', { guildId: 'g-2' });
    expect(await bodyOf(stop)).toEqual({ ok: true, message: '已停止' });

    expect(calls).toEqual(['play:g-1:晴天', 'join:g-1:voice-1', 'join:g-1:undefined', 'skip:g-1', 'stop:g-2']);
  });

  it('插队标志原样交给点歌与歌单端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const play = await post(app, '/api/music/play', { guildId: 'g-1', query: '晴天', priority: true });
    expect(play.status).toBe(200);

    const playlist = await post(app, '/api/music/playlist', { guildId: 'g-1', ref: 'pl-1', priority: false });
    expect(playlist.status).toBe(200);

    expect(calls).toEqual(['play:g-1:晴天:priority', 'playlist:g-1:pl-1']);
  });

  it('随机与循环模式把布尔值和枚举原样交给端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const both = await post(app, '/api/music/mode', { guildId: 'g-1', shuffle: true, repeat: 'all' });
    expect(both.status).toBe(200);
    expect(await bodyOf(both)).toEqual({ ok: true, message: '已切换' });

    const only = await post(app, '/api/music/mode', { guildId: 'g-1', repeat: 'one' });
    expect(only.status).toBe(200);
    expect(calls).toEqual(['mode:g-1:true:all', 'mode:g-1:undefined:one']);

    const badBodies = [
      JSON.stringify({ guildId: 'g-1' }),
      JSON.stringify({ guildId: 'g-1', shuffle: 'yes' }),
      JSON.stringify({ guildId: 'g-1', shuffle: true, repeat: 'random' }),
      JSON.stringify({ guildId: 'g-1', repeat: 1 }),
      JSON.stringify({ shuffle: true }),
      '[]',
      '{bad json',
    ];
    for (const body of badBodies) {
      const response = await post(app, '/api/music/mode', body);
      expect(response.status).toBe(400);
      expect(await bodyOf(response)).toEqual({ error: 'BAD_REQUEST' });
    }
    expect(calls).toEqual(['mode:g-1:true:all', 'mode:g-1:undefined:one']);
  });

  it('歌单播放、创建、加歌与删歌路由都能到达端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const playlist = await post(app, '/api/music/playlist', {
      guildId: 'g-1',
      ref: 'https://y.qq.com/n/ryqq/playlist/123',
    });
    expect(playlist.status).toBe(200);

    const create = await post(app, '/api/music/playlists', { name: '通勤', source: '123456' });
    expect(create.status).toBe(200);

    const add = await post(app, '/api/music/playlists/pl_1/songs', { query: '夜曲' });
    expect(add.status).toBe(200);

    const removeSong = await app.request('/api/music/playlists/pl_1/songs/2', { method: 'DELETE' });
    expect(removeSong.status).toBe(200);

    const remove = await app.request('/api/music/playlists/pl_1', { method: 'DELETE' });
    expect(remove.status).toBe(200);

    expect(calls).toEqual([
      'playlist:g-1:https://y.qq.com/n/ryqq/playlist/123',
      'create:通勤:123456',
      'add:pl_1:夜曲',
      'remove:pl_1:2',
      'delete:pl_1',
    ]);
  });

  it('缺字段、空字符串、坏 JSON 与非法删除下标回 400，不调用端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const cases: Array<[string, string, string | undefined]> = [
      ['POST', '/api/music/join', JSON.stringify({})],
      ['POST', '/api/music/play', JSON.stringify({ guildId: 'g-1' })],
      ['POST', '/api/music/play', JSON.stringify({ guildId: 'g-1', query: '晴天', priority: 'yes' })],
      ['POST', '/api/music/playlist', JSON.stringify({ guildId: 'g-1', ref: '' })],
      ['POST', '/api/music/playlist', JSON.stringify({ guildId: 'g-1', ref: 'pl_1', priority: 1 })],
      ['POST', '/api/music/playlists', JSON.stringify({ name: '' })],
      ['POST', '/api/music/playlists/pl_1/songs', JSON.stringify({ query: '' })],
      ['POST', '/api/music/play', JSON.stringify({ guildId: 'g-1', query: '', })],
      ['POST', '/api/music/play', '{not json'],
      ['POST', '/api/music/play', '[]'],
      ['DELETE', '/api/music/playlists/pl_1/songs/abc', undefined],
      ['DELETE', '/api/music/playlists/pl_1/songs/-1', undefined],
      ['DELETE', '/api/music/playlists/pl_1/songs/1.5', undefined],
    ];
    for (const [method, path, body] of cases) {
      const response = await app.request(path, {
        method,
        headers: JSON_HEADERS,
        ...(body === undefined ? {} : { body }),
      });
      expect(response.status).toBe(400);
      expect(await bodyOf(response)).toEqual({ error: 'BAD_REQUEST' });
    }
    expect(calls).toEqual([]);
  });
});

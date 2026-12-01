import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { MusicOutcome, MusicPort, MusicQrLoginPoll, MusicQrLoginStart, MusicStatus } from '../src/core/music/port';
import { registerMusicRoutes } from '../src/workers/http/music-routes';

const JSON_HEADERS = { 'content-type': 'application/json' };

const STATUS: MusicStatus = {
  configured: true,
  connected: true,
  channelId: 'voice-1',
  channelName: '常规',
  current: { mid: 'mid-1', name: '晴天', singers: ['周杰伦'], durationSec: 269 },
  queue: [],
  channels: [{ id: 'voice-1', name: '常规' }],
  playlists: [{ id: 'pl_1', name: '深夜循环', count: 2, createdAt: '2026-11-20T00:00:00.000Z' }],
  shuffle: false,
  repeat: 'off',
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
    join: async (channelId) => {
      calls.push('join:' + String(channelId));
      return outcome('已进入语音频道');
    },
    leave: async () => {
      calls.push('leave');
      return outcome('已退出语音频道');
    },
    skip: async () => {
      calls.push('skip');
      return outcome('已切歌');
    },
    stop: async () => {
      calls.push('stop');
      return outcome('已停止');
    },
    setMode: async (shuffle, repeat) => {
      calls.push('mode:' + String(shuffle) + ':' + String(repeat));
      return outcome('已切换');
    },
    play: async (query, priority) => {
      calls.push('play:' + query + (priority === true ? ':priority' : ''));
      return outcome('正在播放：' + query);
    },
    playPlaylist: async (ref, priority) => {
      calls.push('playlist:' + ref + (priority === true ? ':priority' : ''));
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

describe('音乐控制卡 HTTP：未接线统一 501', () => {
  it('所有 /api/music 端点都回 MUSIC_UNAVAILABLE', async () => {
    const app = makeApp(undefined);
    const requests: Array<[string, string, RequestInit | undefined]> = [
      ['GET', '/api/music/status', undefined],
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

describe('音乐控制卡 HTTP：状态与操作', () => {
  it('扫码登录：开始与轮询原样交给端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const start = await app.request('/api/music/login/qr', { method: 'POST' });
    expect(start.status).toBe(200);
    expect(await bodyOf(start)).toEqual({
      id: 'qr-1',
      imageDataUrl: 'data:image/png;base64,AA==',
      expiresAt: 123,
    });

    const poll = await app.request('/api/music/login/qr/qr-1');
    expect(poll.status).toBe(200);
    expect(await bodyOf(poll)).toEqual({ status: 'waiting', message: '等待扫码。' });
    expect(calls).toEqual(['qr:start', 'qr:poll:qr-1']);
  });

  it('扫码登录：开始失败回 502，轮询异常回 error 状态，空 id 回 400', async () => {
    const startFailed = makeApp(
      fakeMusic([], {
        startQrLogin: async () => {
          throw new Error('QQ 登录服务不可用');
        },
      }),
    );
    const start = await startFailed.request('/api/music/login/qr', { method: 'POST' });
    expect(start.status).toBe(502);
    expect(await bodyOf(start)).toEqual({ error: 'QR_LOGIN_FAILED', message: 'QQ 登录服务不可用' });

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

  it('状态与收藏歌单直接从 MusicPort 读出，播放列表只回摘要', async () => {
    const app = makeApp(fakeMusic([]));
    const status = await app.request('/api/music/status');
    expect(status.status).toBe(200);
    expect(await bodyOf(status)).toEqual(STATUS);

    const playlists = await app.request('/api/music/playlists');
    expect(await bodyOf(playlists)).toEqual({ items: STATUS.playlists });
  });

  it('点歌、进房、切歌与停止把参数原样交给端口，结果按 200 + ok 返回', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const play = await app.request('/api/music/play', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ query: ' 晴天 ' }),
    });
    expect(play.status).toBe(200);
    expect(await bodyOf(play)).toEqual({ ok: true, message: '正在播放：晴天' });

    const join = await app.request('/api/music/join', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ channelId: ' voice-1 ' }),
    });
    expect(join.status).toBe(200);
    expect(await bodyOf(join)).toEqual({ ok: true, message: '已进入语音频道' });

    const joinDefault = await app.request('/api/music/join', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(joinDefault.status).toBe(200);

    const skip = await app.request('/api/music/skip', { method: 'POST' });
    expect(await bodyOf(skip)).toEqual({ ok: true, message: '已切歌' });
    const stop = await app.request('/api/music/stop', { method: 'POST' });
    expect(await bodyOf(stop)).toEqual({ ok: true, message: '已停止' });

    expect(calls).toEqual(['play:晴天', 'join:voice-1', 'join:undefined', 'skip', 'stop']);
  });

  it('插队标志原样交给点歌与歌单端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const play = await app.request('/api/music/play', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ query: '晴天', priority: true }),
    });
    expect(play.status).toBe(200);

    const playlist = await app.request('/api/music/playlist', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ ref: 'pl_1', priority: false }),
    });
    expect(playlist.status).toBe(200);

    expect(calls).toEqual(['play:晴天:priority', 'playlist:pl_1']);
  });

  it('随机与循环模式把布尔值和枚举原样交给端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const both = await app.request('/api/music/mode', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ shuffle: true, repeat: 'all' }),
    });
    expect(both.status).toBe(200);
    expect(await bodyOf(both)).toEqual({ ok: true, message: '已切换' });

    const only = await app.request('/api/music/mode', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ repeat: 'one' }),
    });
    expect(only.status).toBe(200);
    expect(calls).toEqual(['mode:true:all', 'mode:undefined:one']);

    const badBodies = [
      JSON.stringify({}),
      JSON.stringify({ shuffle: 'yes' }),
      JSON.stringify({ shuffle: true, repeat: 'random' }),
      JSON.stringify({ repeat: 1 }),
      '[]',
      '{bad json',
    ];
    for (const body of badBodies) {
      const response = await app.request('/api/music/mode', {
        method: 'POST',
        headers: JSON_HEADERS,
        body,
      });
      expect(response.status).toBe(400);
      expect(await bodyOf(response)).toEqual({ error: 'BAD_REQUEST' });
    }
    expect(calls).toEqual(['mode:true:all', 'mode:undefined:one']);
  });

  it('歌单播放、创建、加歌与删歌路由都能到达端口', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeMusic(calls));

    const playlist = await app.request('/api/music/playlist', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ ref: 'https://y.qq.com/n/ryqq/playlist/123' }),
    });
    expect(playlist.status).toBe(200);

    const create = await app.request('/api/music/playlists', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: '通勤', source: '123456' }),
    });
    expect(create.status).toBe(200);

    const add = await app.request('/api/music/playlists/pl_1/songs', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ query: '夜曲' }),
    });
    expect(add.status).toBe(200);

    const removeSong = await app.request('/api/music/playlists/pl_1/songs/2', { method: 'DELETE' });
    expect(removeSong.status).toBe(200);

    const remove = await app.request('/api/music/playlists/pl_1', { method: 'DELETE' });
    expect(remove.status).toBe(200);

    expect(calls).toEqual([
      'playlist:https://y.qq.com/n/ryqq/playlist/123',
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
      ['POST', '/api/music/join', JSON.stringify({ channelId: '  ' })],
      ['POST', '/api/music/play', JSON.stringify({})],
      ['POST', '/api/music/play', JSON.stringify({ query: '晴天', priority: 'yes' })],
      ['POST', '/api/music/playlist', JSON.stringify({ ref: '' })],
      ['POST', '/api/music/playlist', JSON.stringify({ ref: 'pl_1', priority: 1 })],
      ['POST', '/api/music/playlists', JSON.stringify({ name: '' })],
      ['POST', '/api/music/playlists/pl_1/songs', JSON.stringify({ query: '' })],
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

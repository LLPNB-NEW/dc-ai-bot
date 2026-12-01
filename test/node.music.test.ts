import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../src/node/db/migrate';
import { createSqliteDatabase } from '../src/node/db/sqlite';
import { PlaylistStore } from '../src/node/music/playlists';
import { MusicSettingsStore, normalizeRepeatMode } from '../src/node/music/settings';
import { requeueFinished } from '../src/node/music/service';
import {
  buildVkeyBody,
  parsePlaylistId,
  parsePlaylistPayload,
  parseSearchPayload,
  parseVkeyPayload,
  QqMusicClient,
  type Song,
} from '../src/node/music/qq-music';

const SONG: Song = { mid: '0039MnYb0qxYhV', mediaMid: '003Qui1q2u1Zho', name: '晴天', singers: ['周杰伦'], durationSec: 269, vip: true };
const SONG_TWO: Song = { mid: '0039MnYb0qxYhW', mediaMid: '0039MnYb0qxYhW', name: '夜曲', singers: ['周杰伦'], durationSec: 226, vip: false };

const tempDirs: string[] = [];

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function tempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dc-music-'));
  tempDirs.push(dir);
  return join(dir, 'music-playlists.json');
}

/** 收藏歌单落库（迁移 0051）：建一个跑完全部迁移的临时库，再在它上面开 PlaylistStore */
async function tempStore(): Promise<{ store: PlaylistStore; dbPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dc-music-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  return { store: new PlaylistStore(createSqliteDatabase(dbPath)), dbPath };
}

/** 换一个新连接重开同一个库：验证「重启后还在」 */
async function reopenStore(dbPath: string): Promise<PlaylistStore> {
  return new PlaylistStore(createSqliteDatabase(dbPath));
}

afterEach(async () => {
  // 收藏歌单现在落在 sqlite 里：SqlDatabase 契约没有 close()，Windows 上库文件删不掉就留给系统临时目录
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        // EBUSY：连接还开着，断言不受影响
      }
    }),
  );
});

describe('QQ 音乐响应解析', () => {
  it('搜索响应保留歌名、歌手、时长和付费标记，跳过缺字段条目', () => {
    const songs = parseSearchPayload({
      data: {
        song: {
          list: [
            {
              songmid: 'mid-1',
              media_mid: 'file-1',
              songname: '晴天',
              singer: [{ name: '周杰伦' }, { name: '另一位' }],
              interval: 269,
              pay: { payplay: 1 },
            },
            { songname: '没有 mid' },
            { songmid: 'mid-2', songname: '免费歌', interval: 0 },
          ],
        },
      },
    });
    expect(songs).toEqual([
      { mid: 'mid-1', mediaMid: 'file-1', name: '晴天', singers: ['周杰伦', '另一位'], durationSec: 269, vip: true },
      { mid: 'mid-2', mediaMid: 'mid-2', name: '免费歌', singers: [], durationSec: 0, vip: false },
    ]);
  });

  it('搜索改走 search_for_qq_cp，响应仍按 song.list 解析', async () => {
    const urls: string[] = [];
    const client = new QqMusicClient({
      fetch: async (url) => {
        urls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              song: {
                list: [
                  {
                    songmid: 'mid-1',
                    media_mid: 'file-1',
                    songname: '晴天',
                    singer: [{ name: '周杰伦' }],
                    interval: 269,
                  },
                ],
              },
            },
          }),
        };
      },
    });
    const songs = await client.search('晴天');
    expect(urls[0]).toContain('/soso/fcgi-bin/search_for_qq_cp?');
    expect(songs).toEqual([
      { mid: 'mid-1', mediaMid: 'file-1', name: '晴天', singers: ['周杰伦'], durationSec: 269, vip: false },
    ]);
  });

  it('vkey 响应拼出完整播放地址，缺 purl 或 sip 返回 null', () => {
    expect(
      parseVkeyPayload({
        req_1: {
          data: {
            sip: ['https://isure.stream.qqmusic.qq.com/'],
            midurlinfo: [{ purl: 'M5000039MnYb0qxYhV.mp3?vkey=abc' }],
          },
        },
      }),
    ).toBe('https://isure.stream.qqmusic.qq.com/M5000039MnYb0qxYhV.mp3?vkey=abc');
    expect(parseVkeyPayload({ req_1: { data: { sip: ['https://x/'], midurlinfo: [{ purl: '' }] } } })).toBeNull();
    expect(parseVkeyPayload({ req_1: { data: { sip: [], midurlinfo: [{ purl: 'a.mp3' }] } } })).toBeNull();
    expect(parseVkeyPayload({})).toBeNull();
  });

  it('vkey 请求体使用 guid=10000、loginflag=1 与对应后缀', () => {
    const body = buildVkeyBody('mid-1', 'M500', '123', 'file-1');
    expect(body).toMatchObject({
      req_1: {
        param: {
          filename: ['M500file-1.mp3'],
          guid: '10000',
          songmid: ['mid-1'],
          uin: '123',
          loginflag: 1,
        },
      },
      loginUin: '123',
    });
    const c400 = buildVkeyBody('mid-1', 'C400', '0', 'file-1');
    expect(c400).toMatchObject({ req_1: { param: { filename: ['C400file-1.m4a'] } } });
    expect(buildVkeyBody('mid-2', 'M500', '0')).toMatchObject({ req_1: { param: { filename: ['M500mid-2.mp3'] } } });
  });

  it('歌单链接、分享文本和裸数字都能取到 disstid，普通文本返回空串', () => {
    expect(parsePlaylistId('https://y.qq.com/n/ryqq/playlist/8123456789')).toBe('8123456789');
    expect(parsePlaylistId('https://i.y.qq.com/n2/m/share/details/taoge.html?disstid=123456&hosteuin=abc')).toBe(
      '123456',
    );
    expect(parsePlaylistId('id=987654')).toBe('987654');
    expect(parsePlaylistId(' 123456 ')).toBe('123456');
    expect(parsePlaylistId('12')).toBe('');
    expect(parsePlaylistId('id=abc')).toBe('');
    expect(parsePlaylistId('晴天')).toBe('');
  });

  it('歌单响应取歌单名和曲目，缺字段条目跳过，空歌单名回退', () => {
    expect(
      parsePlaylistPayload({
        data: {
          cdlist: [
            {
              dissname: '深夜循环',
              songlist: [
                { songmid: 'mid-1', media_mid: 'file-1', songname: '晴天', singer: [{ name: '周杰伦' }], interval: 269 },
                { songname: '没有 mid' },
                { songmid: 'mid-2', songname: '夜曲', interval: 226 },
                { mid: 'mid-3', name: '稻香', singer: [{ name: '周杰伦' }], interval: 223 },
              ],
            },
          ],
        },
      }),
    ).toEqual({
      name: '深夜循环',
      songs: [
        { mid: 'mid-1', mediaMid: 'file-1', name: '晴天', singers: ['周杰伦'], durationSec: 269, vip: false },
        { mid: 'mid-2', mediaMid: 'mid-2', name: '夜曲', singers: [], durationSec: 226, vip: false },
        { mid: 'mid-3', mediaMid: 'mid-3', name: '稻香', singers: ['周杰伦'], durationSec: 223, vip: false },
      ],
    });
    expect(parsePlaylistPayload({ data: { cdlist: [{ songlist: [] }] } })).toEqual({
      name: 'QQ 歌单',
      songs: [],
    });
    expect(
      parsePlaylistPayload({
        cdlist: [
          {
            dissname: '温柔&#10049;循环',
            songlist: [{ songmid: 'mid-4', songname: 'A&amp;B', singer: [{ name: 'X&#39;Y' }] }],
          },
        ],
      }),
    ).toEqual({
      name: '温柔❁循环',
      songs: [{ mid: 'mid-4', mediaMid: 'mid-4', name: 'A&B', singers: ["X'Y"], durationSec: 0, vip: false }],
    });
    expect(parsePlaylistPayload({})).toEqual({ name: 'QQ 歌单', songs: [] });
  });
});

describe('收藏歌单存储', () => {
  it('新建、按 id/名字查找、加歌去重与列表摘要', async () => {
    const { store } = await tempStore();
    expect(await store.list()).toEqual([]);

    const playlist = await store.create(' 深夜循环 ', [SONG]);
    expect(playlist.name).toBe('深夜循环');
    expect(playlist.id.startsWith('pl_')).toBe(true);
    expect(await store.list()).toEqual([
      { id: playlist.id, name: '深夜循环', count: 1, createdAt: playlist.createdAt },
    ]);
    expect((await store.find(playlist.id))?.name).toBe('深夜循环');
    expect((await store.find(' 深夜循环 '))?.id).toBe(playlist.id);
    expect(await store.find('不存在')).toBeNull();
    await expect(store.create('深夜循环', [])).rejects.toThrow('已经有同名歌单了');

    await store.addSong(playlist.id, SONG_TWO);
    expect((await store.find(playlist.id))?.songs.map((song) => song.name)).toEqual(['晴天', '夜曲']);
    await expect(store.addSong(playlist.id, SONG)).rejects.toThrow('歌单里已经有这首歌了');
  });

  it('持久化后重新加载、删歌与删歌单', async () => {
    const { store: first, dbPath } = await tempStore();
    const created = await first.create('通勤', [SONG, SONG_TWO]);
    await first.removeSong(created.id, 0);

    const second = await reopenStore(dbPath);
    expect((await second.find(created.id))?.songs.map((song) => song.name)).toEqual(['夜曲']);
    await second.remove(created.id);
    expect(await second.list()).toEqual([]);

    const third = await reopenStore(dbPath);
    expect(await third.list()).toEqual([]);
    await expect(third.remove('missing')).rejects.toThrow('找不到这个歌单');
    await expect(third.removeSong(created.id, 0)).rejects.toThrow('找不到这个歌单');
  });

  it('房间配置缺文件为空，保存后新实例能读回每间的模式与频道', async () => {
    const file = (await tempFile()) + '.settings.json';
    const first = new MusicSettingsStore(file);
    expect(await first.load()).toEqual({ rooms: {}, seeded: false });
    await first.save({
      rooms: { 'g-1': { shuffle: true, repeat: 'all', channelId: 'c-1' } },
      seeded: true,
    });
    expect(await new MusicSettingsStore(file).load()).toEqual({
      rooms: { 'g-1': { shuffle: true, repeat: 'all', channelId: 'c-1' } },
      seeded: true,
    });
  });

  it('旧扁平文件读成 legacy 默认，坏 JSON 与非法循环值回退', async () => {
    const file = (await tempFile()) + '.settings.json';
    await writeFile(file, '{not json', 'utf8');
    expect(await new MusicSettingsStore(file).load()).toEqual({ rooms: {}, seeded: false });
    await writeFile(file, JSON.stringify({ shuffle: true, repeat: 'random' }), 'utf8');
    expect(await new MusicSettingsStore(file).load()).toEqual({
      rooms: {},
      seeded: false,
      legacy: { shuffle: true, repeat: 'off' },
    });
    expect(normalizeRepeatMode('one')).toBe('one');
    expect(normalizeRepeatMode('all')).toBe('all');
    expect(normalizeRepeatMode(undefined)).toBe('off');
  });

  it('越界或非整数下标拒绝删歌，空名字拒绝新建', async () => {
    const { store } = await tempStore();
    const playlist = await store.create('测试', [SONG]);
    await expect(store.removeSong(playlist.id, 1)).rejects.toThrow('这首歌不在歌单里');
    await expect(store.removeSong(playlist.id, -1)).rejects.toThrow('这首歌不在歌单里');
    await expect(store.removeSong(playlist.id, 0.5)).rejects.toThrow('这首歌不在歌单里');
    await expect(store.create('   ', [])).rejects.toThrow('歌单需要一个名字');
  });
});

describe('播放队列收尾', () => {
  interface Entry {
    name: string;
    priority?: boolean;
  }

  it('单曲循环把当前歌放回连续插队块之后，插队歌本身只播一次', () => {
    const queue: Entry[] = [
      { name: '插队一', priority: true },
      { name: '插队二', priority: true },
    ];
    const current: Entry = { name: '当前歌' };
    expect(requeueFinished(queue, current, 'one', false)).toBe(false);
    expect(queue.map((entry) => entry.name)).toEqual(['插队一', '插队二', '当前歌']);

    const priority = queue.shift();
    expect(priority?.name).toBe('插队一');
    expect(requeueFinished(queue, priority as Entry, 'one', false)).toBe(true);
    expect(queue.map((entry) => entry.name)).toEqual(['插队二', '当前歌']);
  });

  it('列表循环与手动切歌都进历史，不插回队列', () => {
    const queue: Entry[] = [{ name: '后面的歌' }];
    expect(requeueFinished(queue, { name: '当前歌' }, 'all', false)).toBe(true);
    expect(requeueFinished(queue, { name: '当前歌' }, 'one', true)).toBe(true);
    expect(queue.map((entry) => entry.name)).toEqual(['后面的歌']);
  });
});

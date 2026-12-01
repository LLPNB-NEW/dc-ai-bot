/// <reference types="node" />
/**
 * 收藏歌单落库（迁移 0051）：以前是 dirname(DB_PATH)/music-playlists.json，现在每次读写都过库。
 *
 * 这组跑在 vitest.node.config.ts（真磁盘 + node:sqlite）：workerd 池里没有 node:sqlite，
 * 与 vitest.config.ts 的 exclude 一一对应。
 */
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { rmSync } from 'node:fs';

import { runMigrations } from '../src/node/db/migrate';
import { createSqliteDatabase } from '../src/node/db/sqlite';
import { PlaylistStore } from '../src/node/music/playlists';
import type { Song } from '../src/node/music/qq-music';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

function song(mid: string, name = '晴天', singers: string[] = ['周杰伦'], durationSec = 269, vip = false): Song {
  return { mid, mediaMid: mid + '_media', name, singers, durationSec, vip };
}

let dir = '';
let dbPath = '';
let store: PlaylistStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dc-playlists-'));
  dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  store = new PlaylistStore(createSqliteDatabase(dbPath));
});

afterEach(() => {
  // 同 node.sqlite.test.ts：库连接没有 close()，Windows 上删不掉就留给系统临时目录
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // EBUSY：连接还开着，断言不受影响
  }
});

describe('收藏歌单：增删查', () => {
  it('新建后 list 带歌数与创建时间，find 认 id 也认名字（大小写与空白无关）', async () => {
    const created = await store.create('深夜循环', [song('a'), song('b', '七里香')]);
    expect(created.id.startsWith('pl_')).toBe(true);
    expect(created.songs).toHaveLength(2);

    const summaries = await store.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ id: created.id, name: '深夜循环', count: 2, createdAt: created.createdAt });

    expect((await store.find(created.id))?.name).toBe('深夜循环');
    expect((await store.find('  深夜循环 '))?.id).toBe(created.id);
    expect(await store.find('')).toBeNull();
    expect(await store.find('没有这个歌单')).toBeNull();
  });

  it('同名歌单被拒：去空白 + 不区分大小写，与旧 JSON 版口径相同', async () => {
    await store.create('深夜循环', []);
    await expect(store.create(' 深夜循环 ', [])).rejects.toThrow('已经有同名歌单了。');
    await expect(store.create('Deep Night', [])).resolves.toMatchObject({ name: 'Deep Night' });
    await expect(store.create('deep night', [])).rejects.toThrow('已经有同名歌单了。');
    expect(await store.list()).toHaveLength(2);
  });

  it('建歌单时同一首歌出现两次只留一条（QQ 歌单里会重复）', async () => {
    const created = await store.create('去重', [song('a'), song('a')]);
    expect(created.songs.map((item) => item.mid)).toEqual(['a']);
  });

  it('addSong 追加到末尾；重复的 mid 被拒；歌手名与 VIP 标记原样带回', async () => {
    const created = await store.create('加歌', [song('a')]);
    const added = await store.addSong(created.id, song('b', '搁浅', ['周杰伦', '袁咏琳'], 240, true));
    expect(added.songs.map((item) => item.mid)).toEqual(['a', 'b']);
    expect(added.songs[1]).toMatchObject({ mid: 'b', name: '搁浅', singers: ['周杰伦', '袁咏琳'], durationSec: 240, vip: true });

    await expect(store.addSong(created.id, song('a'))).rejects.toThrow('歌单里已经有这首歌了。');
    await expect(store.addSong('pl_不存在', song('c'))).rejects.toThrow('找不到这个歌单。');
  });

  it('removeSong 按下标删，后面的整体前移一格；越界被拒', async () => {
    const created = await store.create('删歌', [song('a'), song('b'), song('c')]);
    const after = await store.removeSong(created.id, 1);
    expect(after.songs.map((item) => item.mid)).toEqual(['a', 'c']);

    await expect(store.removeSong(created.id, 5)).rejects.toThrow('这首歌不在歌单里。');
    await expect(store.removeSong(created.id, -1)).rejects.toThrow('这首歌不在歌单里。');
  });

  it('删除歌单连同它的歌一起删；删不存在的报「找不到」', async () => {
    const created = await store.create('要删的', [song('a'), song('b')]);
    await store.remove(created.id);
    expect(await store.list()).toHaveLength(0);
    expect(await store.find(created.id)).toBeNull();
    await expect(store.remove(created.id)).rejects.toThrow('找不到这个歌单。');
  });

  it('换一个连接重开（重启）：收藏还在——不再是进程内存里的那份', async () => {
    const created = await store.create('重启后还在', [song('a'), song('b')]);
    const reopened = new PlaylistStore(createSqliteDatabase(dbPath));
    const found = await reopened.find('重启后还在');
    expect(found?.id).toBe(created.id);
    expect(found?.songs.map((item) => item.mid)).toEqual(['a', 'b']);
    expect((await reopened.list())[0]).toMatchObject({ name: '重启后还在', count: 2 });
  });
});

describe('旧 JSON 一次性导入（importLegacy）', () => {
  const legacyPath = (): string => join(dir, 'music-playlists.json');

  async function writeLegacy(playlists: unknown): Promise<void> {
    await writeFile(legacyPath(), JSON.stringify({ version: 1, playlists }, null, 2), 'utf8');
  }

  it('导入旧文件：歌单与歌都进库，文件改名成 .imported，再跑一次不重复导', async () => {
    await writeLegacy([
      { id: 'pl_old1', name: '老歌单', createdAt: '2026-11-01T00:00:00.000Z', songs: [song('a'), song('b')] },
      { id: 'pl_old2', name: '第二份', createdAt: '2026-11-02T00:00:00.000Z', songs: [] },
    ]);

    expect(await store.importLegacy(legacyPath())).toBe(2);
    expect((await store.find('老歌单'))?.songs.map((item) => item.mid)).toEqual(['a', 'b']);
    expect((await store.find('pl_old2'))?.createdAt).toBe('2026-11-02T00:00:00.000Z');

    expect(existsSync(legacyPath())).toBe(false);
    expect(existsSync(legacyPath() + '.imported')).toBe(true);
    expect(await store.importLegacy(legacyPath())).toBe(0);
    expect(await store.list()).toHaveLength(2);
  });

  it('撞名或撞 id 的旧歌单跳过，其余照常导入', async () => {
    await store.create('已在库里', []);
    await writeLegacy([
      { id: 'pl_dup', name: '已在库里', createdAt: '2026-11-01T00:00:00.000Z', songs: [song('a')] },
      { id: 'pl_new', name: '新的', createdAt: '2026-11-03T00:00:00.000Z', songs: [song('c')] },
    ]);

    expect(await store.importLegacy(legacyPath())).toBe(1);
    expect((await store.find('已在库里'))?.songs).toHaveLength(0);
    expect((await store.find('新的'))?.songs.map((item) => item.mid)).toEqual(['c']);
  });

  it('旧文件不是合法 JSON：不改名、不导入（那是唯一副本，留给人看）', async () => {
    await writeFile(legacyPath(), '{ 坏掉的', 'utf8');
    expect(await store.importLegacy(legacyPath())).toBe(0);
    expect(existsSync(legacyPath())).toBe(true);
    expect(await store.list()).toHaveLength(0);
  });

  it('没有旧文件时静默返回 0', async () => {
    expect(await store.importLegacy(join(dir, '不存在.json'))).toBe(0);
  });
});

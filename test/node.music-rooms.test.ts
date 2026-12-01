import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../src/node/db/migrate';
import { createSqliteDatabase } from '../src/node/db/sqlite';
import { createMusicService } from '../src/node/music/service';
import { MusicSettingsStore } from '../src/node/music/settings';
import type { ChannelClient, DiscordChannel, DiscordGuild } from '../src/workers/gateway/channel-rest';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const tempDirs: string[] = [];

const GUILDS: DiscordGuild[] = [
  { id: 'g-1', name: '一号服' },
  { id: 'g-2', name: '二号服' },
];
const CHANNELS: Record<string, DiscordChannel[]> = {
  'g-1': [
    { id: 'c-1', name: '大厅', type: 2, position: 0 },
    { id: 'c-1b', name: '分会场', type: 2, position: 1 },
  ],
  'g-2': [{ id: 'c-2', name: '二号大厅', type: 2, position: 0 }],
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        // SqlDatabase 没有 close()，Windows 上删不掉就留给系统临时目录
      }
    }),
  );
});

async function tempPaths(): Promise<{ dbPath: string; settingsPath: string; cookiePath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dc-music-rooms-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  return {
    dbPath,
    settingsPath: join(dir, 'music-settings.json'),
    cookiePath: join(dir, 'qq-music-cookie.json'),
  };
}

const fakeChannelClient: ChannelClient = {
  sendMessage: async () => undefined,
  sendTyping: async () => undefined,
  createMessage: async () => 'm',
  editMessage: async () => undefined,
  listGuildChannels: async (guildId: string) => CHANNELS[guildId] ?? [],
  listGuilds: async () => GUILDS,
};

async function makeService(
  paths: { dbPath: string; settingsPath: string; cookiePath: string },
  env: { guildId?: string; channelId?: string } = {},
) {
  return createMusicService({
    defaultGuildId: env.guildId,
    defaultChannelId: env.channelId,
    botToken: 'bot-token',
    db: createSqliteDatabase(paths.dbPath),
    settingsPath: paths.settingsPath,
    cookiePath: paths.cookiePath,
    send: () => undefined,
    channelClient: fakeChannelClient,
  });
}

describe('多服务器语音房', () => {
  it('首次启动把 env 里的服务器补成默认房间，其余服务器可以之后启用', async () => {
    const paths = await tempPaths();
    const music = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });

    const status = await music.status();
    expect(status.configured).toBe(true);
    expect(status.guilds).toEqual(GUILDS);
    expect(status.rooms.map((room) => room.guildId)).toEqual(['g-1']);
    expect(status.rooms[0]).toMatchObject({
      guildName: '一号服',
      connected: false,
      channelId: 'c-1',
      channelName: '大厅',
      defaultChannelId: 'c-1',
      shuffle: false,
      repeat: 'off',
    });
    expect(music.available('g-1')).toBe(true);
    expect(music.available('g-2')).toBe(false);

    expect(await music.enableGuild('g-2', 'c-2')).toMatchObject({ ok: true });
    expect(music.available('g-2')).toBe(true);
    const after = await music.status();
    expect(after.rooms.map((room) => room.guildId).sort()).toEqual(['g-1', 'g-2']);
    // 每间各带自己的频道列表
    expect(after.rooms.find((room) => room.guildId === 'g-2')?.channels).toEqual([
      { id: 'c-2', name: '二号大厅' },
    ]);
    await music.shutdown();
  });

  it('启用的服务器写进配置文件，重启后还在；停用后不会被 env 补回来', async () => {
    const paths = await tempPaths();
    const first = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });
    expect(await first.enableGuild('g-2', 'c-2')).toMatchObject({ ok: true });
    const saved = await new MusicSettingsStore(paths.settingsPath).load();
    expect(Object.keys(saved.rooms).sort()).toEqual(['g-1', 'g-2']);
    expect(saved.seeded).toBe(true);
    await first.shutdown();

    const second = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });
    expect((await second.status()).rooms.map((room) => room.guildId).sort()).toEqual(['g-1', 'g-2']);
    expect(await second.disableGuild('g-1')).toMatchObject({ ok: true });
    expect(second.available('g-1')).toBe(false);
    await second.shutdown();

    const third = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });
    expect((await third.status()).rooms.map((room) => room.guildId)).toEqual(['g-2']);
    await third.shutdown();
  });

  it('频道必须属于该服务器；默认频道能改且写进配置', async () => {
    const paths = await tempPaths();
    const music = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });

    expect(await music.enableGuild('g-2', 'c-1')).toMatchObject({
      ok: false,
      message: '这个频道不在该服务器的语音频道里。',
    });
    expect(await music.enableGuild('g-9', 'c-1')).toMatchObject({
      ok: false,
      message: 'bot 不在这个服务器里，先把它邀请进去。',
    });

    expect(await music.setGuildChannel('g-1', 'c-1b')).toMatchObject({ ok: true });
    expect((await music.status()).rooms[0]?.defaultChannelId).toBe('c-1b');
    expect((await new MusicSettingsStore(paths.settingsPath).load()).rooms['g-1']?.channelId).toBe('c-1b');
    expect(await music.setGuildChannel('g-2', 'c-2')).toMatchObject({ ok: false });
    await music.shutdown();
  });

  it('房间级动作只作用到那间：没启用的服务器统一说不支持', async () => {
    const paths = await tempPaths();
    const music = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });

    expect(await music.execute('g-2', { action: 'now' })).toEqual({
      ok: false,
      message: '这个服务器没有启用语音房音乐。',
    });
    expect(await music.play('g-2', '晴天')).toMatchObject({ ok: false });
    expect(await music.execute('g-1', { action: 'now' })).toEqual({ ok: true, message: '现在没有在放歌。' });
    expect(await music.execute('g-1', { action: 'queue' })).toEqual({ ok: true, message: '现在没有在放歌。' });
    await expect(music.describe('g-2')).resolves.toBe('');
    await expect(music.describe('g-1')).resolves.toContain('语音房：未连接（默认频道 大厅）');
    await music.shutdown();
    expect(music.available('g-1')).toBe(false);
    expect((await music.status()).configured).toBe(false);
  });

  it('clear 只清待播队列：空队列时话说清楚，没启用的服务器照旧拒绝', async () => {
    const paths = await tempPaths();
    const music = await makeService(paths, { guildId: 'g-1', channelId: 'c-1' });

    expect(await music.execute('g-1', { action: 'clear' })).toEqual({
      ok: true,
      message: '待播队列本来就是空的。',
    });
    expect(await music.clearQueue('g-1')).toEqual({ ok: true, message: '待播队列本来就是空的。' });
    expect(await music.clearQueue('g-2')).toEqual({ ok: false, message: '这个服务器没有启用语音房音乐。' });
    await music.shutdown();
  });
});

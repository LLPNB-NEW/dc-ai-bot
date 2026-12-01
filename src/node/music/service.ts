/// <reference types="node" />
/**
 * 语音房音乐：QQ 音乐搜索 + 收藏歌单 + 多服务器各一间语音房。
 *
 * 平台边界：这个文件只在 Node 自托管入口使用。Workers 侧不 import 它；
 * 聊天只通过 core/music/port 的 MusicPort 调用，gateway 只转发语音事件。
 *
 * 房间（guild）是配置单位：启用哪些服务器写在 music-settings.json 里，
 * 每个房间有自己的默认频道与随机/循环；收藏歌单、QQ Cookie、扫码登录是全局共享的。
 * 这里不再解析任何文本命令：要不要点歌由主模型判断，本文件只执行动作。
 */
import './ws-proxy';

import type { SqlDatabase } from '../../core/db/sql';
import type {
  MusicAction,
  MusicChannelInfo,
  MusicGuildInfo,
  MusicOutcome,
  MusicPlaylistSummary,
  MusicPort,
  MusicQrLoginPoll,
  MusicQrLoginStart,
  MusicRepeatMode,
  MusicStatus,
} from '../../core/music/port';
import { createChannelClient, type ChannelClient } from '../../workers/gateway/channel-rest';
import { loadQqCookie, saveQqCookie } from './qq-cookie';
import { QrLoginManager, type LoginFetch } from './qq-login';
import { MusicError, QqMusicClient, type FetchLike, type Song } from './qq-music';
import { PlaylistStore } from './playlists';
import { createMusicRoom, requeueFinished, type MusicRoom } from './room';
import {
  DEFAULT_MUSIC_ROOM_SETTINGS,
  MusicSettingsStore,
  type MusicRoomSettings,
} from './settings';

export { requeueFinished };

export interface MusicServiceOptions {
  /** env 里的 DISCORD_VOICE_GUILD_ID：首次启动时自动启用这间（之后以配置文件为准）。 */
  defaultGuildId?: string;
  /** env 里的 DISCORD_VOICE_CHANNEL_ID：给上面那间当初始默认频道。 */
  defaultChannelId?: string;
  botToken: string;
  qqCookie?: string;
  qqUin?: string;
  ffmpegPath?: string;
  /** 收藏歌单落库用的那个库（迁移 0051 建表）；以前是一个 JSON 文件 */
  db: SqlDatabase;
  /** 旧的 music-playlists.json 路径：有就导一次，导完改名成 .imported 留档 */
  legacyPlaylistPath?: string;
  /** 房间配置 JSON 路径；与收藏歌单同目录 */
  settingsPath: string;
  /** 扫码登录保存的 Cookie JSON 路径；与收藏歌单同目录 */
  cookiePath: string;
  send: (payload: string) => void;
  fetch?: FetchLike;
  /** 扫码登录用的 fetch；默认 globalThis.fetch */
  loginFetch?: LoginFetch;
  channelClient?: ChannelClient;
  idleLeaveMs?: number;
}

export interface MusicService extends MusicPort {
  /** 由 gateway 把 VOICE_STATE_UPDATE / VOICE_SERVER_UPDATE 原样转进来。 */
  handleVoiceEvent(name: string, data: unknown): void;
  /** 进程退出：与 stop() 不同，它不再接收任何调用。 */
  shutdown(): Promise<void>;
}

const DEFAULT_IDLE_LEAVE_MS = 5 * 60 * 1000;
const GUILD_CACHE_MS = 5 * 60 * 1000;
const MISSING_ROOM = '这个服务器没有启用语音房音乐。';

function ok(message: string): MusicOutcome {
  return { ok: true, message };
}

function fail(message: string): MusicOutcome {
  return { ok: false, message };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 语音事件里带着 guild_id；没有就分不清是哪个房间，直接丢掉。 */
function guildIdOf(data: unknown): string {
  if (!isRecord(data)) return '';
  const value = data.guild_id;
  return typeof value === 'string' ? value.trim() : '';
}

export async function createMusicService(options: MusicServiceOptions): Promise<MusicService> {
  const storedCookie = await loadQqCookie(options.cookiePath);
  const initialCookie = (storedCookie?.cookie ?? options.qqCookie ?? '').trim();
  let cookieConfigured = initialCookie !== '';
  const channelClient =
    options.channelClient ?? createChannelClient({ botToken: options.botToken, fetch: options.fetch as never });
  const qq = new QqMusicClient({ cookie: initialCookie, uin: options.qqUin, fetch: options.fetch });
  const login = new QrLoginManager({
    fetch: options.loginFetch,
    onLogin: async (cookie) => {
      qq.setCookie(cookie);
      cookieConfigured = true;
      console.info('[music] QQ 扫码登录成功，Cookie 已更新');
      try {
        await saveQqCookie(options.cookiePath, cookie);
        console.info('[music] QQ 扫码 Cookie 已写入文件');
        return '登录成功，Cookie 已保存，现在可以播放 VIP 歌曲了。';
      } catch (error) {
        console.warn('[music] QQ 扫码 Cookie 保存失败：' + errorMessage(error));
        return '登录成功，但 Cookie 保存失败（' + errorMessage(error) + '），重启后需要重新扫码。';
      }
    },
  });
  const playlists = new PlaylistStore(options.db);
  if (options.legacyPlaylistPath !== undefined) {
    const imported = await playlists.importLegacy(options.legacyPlaylistPath);
    if (imported > 0) console.log('[music] 旧收藏歌单已导入 ' + String(imported) + ' 份');
  }
  const settingsStore = new MusicSettingsStore(options.settingsPath);
  const ffmpegPath = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const idleLeaveMs = options.idleLeaveMs ?? DEFAULT_IDLE_LEAVE_MS;

  let disposed = false;
  let guildsCache: MusicGuildInfo[] = [];
  let guildsCachedAt = 0;

  const stored = await settingsStore.load();
  let roomSettings: Record<string, MusicRoomSettings> = { ...stored.rooms };
  const envGuildId = (options.defaultGuildId ?? '').trim();
  const envChannelId = (options.defaultChannelId ?? '').trim();
  let seededNow = false;
  // 首次启动（或从只有一个服务器的旧文件升级）：把 env 那间补成默认房间；管理员之后停用不会被加回来。
  if (!stored.seeded && envGuildId !== '' && roomSettings[envGuildId] === undefined) {
    roomSettings[envGuildId] = {
      shuffle: stored.legacy?.shuffle ?? DEFAULT_MUSIC_ROOM_SETTINGS.shuffle,
      repeat: stored.legacy?.repeat ?? DEFAULT_MUSIC_ROOM_SETTINGS.repeat,
      channelId: envChannelId,
    };
    seededNow = true;
  }
  if (seededNow) {
    try {
      await settingsStore.save({ rooms: roomSettings, seeded: true });
    } catch (error) {
      console.warn('[music] 写入房间配置失败：' + errorMessage(error));
    }
  }

  const rooms = new Map<string, MusicRoom>();

  async function persistSettings(): Promise<string> {
    try {
      await settingsStore.save({ rooms: roomSettings, seeded: true });
      return '';
    } catch (error) {
      console.warn('[music] 保存房间配置失败：' + errorMessage(error));
      return '（配置保存失败，重启后会恢复上一次）';
    }
  }

  function addRoom(guildId: string, settings: MusicRoomSettings): MusicRoom {
    const room = createMusicRoom({
      guildId,
      defaultChannelId: settings.channelId,
      channelClient,
      qq,
      playlists,
      send: options.send,
      ffmpegPath,
      idleLeaveMs,
      shuffle: settings.shuffle,
      repeat: settings.repeat,
      persistMode: async (shuffle, repeat) => {
        const currentSettings = roomSettings[guildId];
        if (currentSettings === undefined) return '';
        roomSettings = { ...roomSettings, [guildId]: { ...currentSettings, shuffle, repeat } };
        return persistSettings();
      },
    });
    rooms.set(guildId, room);
    return room;
  }

  for (const [guildId, settings] of Object.entries(roomSettings)) addRoom(guildId, settings);

  async function listGuilds(force = false): Promise<MusicGuildInfo[]> {
    if (!force && guildsCachedAt !== 0 && Date.now() - guildsCachedAt < GUILD_CACHE_MS) return guildsCache;
    try {
      guildsCache = (await channelClient.listGuilds?.()) ?? [];
      guildsCachedAt = Date.now();
    } catch (error) {
      console.warn('[music] 读取服务器列表失败：' + errorMessage(error));
    }
    return guildsCache;
  }

  function guildNameOf(guildId: string): string {
    return guildsCache.find((guild) => guild.id === guildId)?.name ?? '';
  }

  function roomOf(guildId: string): MusicRoom | null {
    if (disposed) return null;
    return rooms.get(guildId.trim()) ?? null;
  }

  /** 频道必须在这个服务器里；读不到频道列表时不拦，交给 join 时的 Discord 报错。 */
  async function checkChannel(guildId: string, channelId: string): Promise<MusicOutcome | null> {
    let channels: MusicChannelInfo[] = [];
    try {
      channels = (await channelClient.listGuildChannels?.(guildId)) ?? [];
    } catch (error) {
      console.warn('[music] 读取频道列表失败：' + errorMessage(error));
      return null;
    }
    if (channels.length === 0) return null;
    const found = channels.find((channel) => channel.id === channelId);
    if (found === undefined) return fail('这个频道不在该服务器的语音频道里。');
    return null;
  }

  async function enableGuild(guildId: string, channelId?: string): Promise<MusicOutcome> {
    const id = guildId.trim();
    const channel = (channelId ?? '').trim();
    if (id === '') return fail('要启用哪个服务器？');
    const existing = rooms.get(id);
    if (existing !== null && existing !== undefined) {
      // 已经启用过的服务器：省略频道就是「什么都不改」，带了就顺手改默认频道。
      if (channel === '') return ok('这间已经启用了语音房音乐，默认频道还是原来的。');
      return setGuildChannel(id, channel);
    }
    const guilds = await listGuilds();
    if (guilds.length > 0 && !guilds.some((guild) => guild.id === id)) {
      return fail('bot 不在这个服务器里，先把它邀请进去。');
    }
    // 频道可以留到启用之后再选：后台拿到房间状态就能画出这台服务器的频道列表。
    if (channel !== '') {
      const badChannel = await checkChannel(id, channel);
      if (badChannel !== null) return badChannel;
    }
    const settings: MusicRoomSettings = { ...DEFAULT_MUSIC_ROOM_SETTINGS, channelId: channel };
    const previousSettings = roomSettings;
    roomSettings = { ...roomSettings, [id]: settings };
    const warning = await persistSettings();
    if (warning !== '') {
      roomSettings = previousSettings;
      return fail('房间配置保存失败，这次启用没有生效。');
    }
    addRoom(id, settings);
    const name = guildNameOf(id);
    const prefix = '已启用' + (name === '' ? '' : '「' + name + '」') + '的语音房';
    if (channel === '') return ok(prefix + '，接着选一个默认语音频道。');
    return ok(prefix + '，默认频道已设为 ' + channel + '。');
  }

  async function disableGuild(guildId: string): Promise<MusicOutcome> {
    const id = guildId.trim();
    const room = rooms.get(id);
    if (room === undefined) return ok('这个服务器本来就没启用语音房音乐。');
    await room.shutdown();
    rooms.delete(id);
    const previousSettings = roomSettings;
    const nextSettings = { ...roomSettings };
    delete nextSettings[id];
    roomSettings = nextSettings;
    const warning = await persistSettings();
    return ok('已停用这间的语音房，并退出了语音频道。' + warning);
  }

  async function setGuildChannel(guildId: string, channelId: string): Promise<MusicOutcome> {
    const id = guildId.trim();
    const channel = channelId.trim();
    if (channel === '') return fail('要换成哪个频道？');
    const room = rooms.get(id);
    if (room === undefined) return fail('先启用这个服务器的语音房。');
    const badChannel = await checkChannel(id, channel);
    if (badChannel !== null) return badChannel;
    const currentSettings = roomSettings[id];
    if (currentSettings === undefined) return fail('这间的配置丢了，停用再重新启用一次。');
    const previousSettings = roomSettings;
    roomSettings = { ...roomSettings, [id]: { ...currentSettings, channelId: channel } };
    const warning = await persistSettings();
    if (warning !== '') {
      roomSettings = previousSettings;
      return fail('默认频道保存失败，这次没有改动。');
    }
    room.setDefaultChannel(channel);
    const name = room.channelNameOf(channel);
    return ok('默认语音频道已改为「' + (name === '' ? channel : name) + '」。' + warning);
  }

  async function status(): Promise<MusicStatus> {
    const guilds = await listGuilds();
    let summaries: MusicPlaylistSummary[] = [];
    try {
      summaries = await playlists.list();
    } catch (error) {
      console.warn('[music] 读取收藏歌单失败：' + errorMessage(error));
    }
    const roomStatuses = await Promise.all(
      [...rooms.values()].map((room) => room.status(guildNameOf(room.guildId))),
    );
    roomStatuses.sort((left, right) =>
      (left.guildName || left.guildId).localeCompare(right.guildName || right.guildId, 'zh-Hans-CN'),
    );
    return {
      configured: !disposed && rooms.size > 0,
      rooms: roomStatuses,
      guilds,
      playlists: summaries,
      cookieConfigured,
    };
  }

  async function describe(guildId: string): Promise<string> {
    const room = roomOf(guildId);
    if (room === null) return '';
    const lines = [await room.describe()];
    let summaries: MusicPlaylistSummary[] = [];
    try {
      summaries = await playlists.list();
    } catch (error) {
      console.warn('[music] 读取收藏歌单失败：' + errorMessage(error));
    }
    if (summaries.length > 0) {
      lines.push('收藏歌单：' + summaries.map((playlist) => playlist.name + '(' + String(playlist.count) + ' 首)').join('、'));
    }
    return lines.join('\n');
  }

  function available(guildId: string): boolean {
    return !disposed && rooms.has(guildId.trim());
  }

  async function execute(guildId: string, action: MusicAction): Promise<MusicOutcome> {
    const room = roomOf(guildId);
    if (room === null) return fail(MISSING_ROOM);
    try {
      let modeNote = '';
      if (action.action !== 'mode' && (action.shuffle !== undefined || action.repeat !== undefined)) {
        const mode = await room.setMode(action.shuffle, action.repeat);
        if (!mode.ok) return mode;
        modeNote = mode.message;
      }
      const withMode = (result: MusicOutcome): MusicOutcome =>
        modeNote !== '' && result.ok ? ok(modeNote + '；' + result.message) : result;
      switch (action.action) {
        case 'play':
          // 模型有时把歌单链接塞进 play 的 playlist 字段；有 playlist 就按歌单处理，不再当歌名搜。
          if (action.playlist !== undefined) {
            return withMode(
              await room.playPlaylist(action.playlist, action.priority === true, action.replace === true),
            );
          }
          return withMode(await room.play(action.query ?? '', action.priority === true, action.replace === true));
        case 'playlist':
          return withMode(
            await room.playPlaylist(
              action.playlist ?? action.query ?? '',
              action.priority === true,
              action.replace === true,
            ),
          );
        case 'skip':
          return withMode(await room.skip());
        case 'stop':
          return withMode(await room.stop());
        case 'clear':
          return withMode(await room.clearQueue());
        case 'queue':
          return withMode(await room.queueStatus());
        case 'now':
          return withMode(room.now());
        case 'join':
          return withMode(await room.join(action.channelId));
        case 'leave':
          return withMode(await room.leave());
        case 'mode':
          return await room.setMode(action.shuffle, action.repeat);
      }
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function createPlaylist(name: string, source: string): Promise<MusicOutcome> {
    try {
      let songs: Song[] = [];
      if (source.trim() !== '') {
        const remote = await qq.playlist(source);
        songs = remote.songs;
      }
      const playlist = await playlists.create(name, songs);
      return ok('已创建歌单「' + playlist.name + '」（' + String(playlist.songs.length) + ' 首）。');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function addPlaylistSong(playlistId: string, query: string): Promise<MusicOutcome> {
    const keyword = query.trim();
    if (keyword === '') return fail('要加哪首歌？');
    try {
      const found = await qq.search(keyword, 1);
      const song = found[0];
      if (song === undefined) return fail('QQ 音乐没找到这首歌。');
      const playlist = await playlists.addSong(playlistId, song);
      return ok('已把「' + song.singers.join('/') + ' - ' + song.name + '」加入歌单「' + playlist.name + '」。');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function deletePlaylist(playlistId: string): Promise<MusicOutcome> {
    try {
      await playlists.remove(playlistId);
      return ok('已删除歌单。');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function deletePlaylistSong(playlistId: string, index: number): Promise<MusicOutcome> {
    try {
      const playlist = await playlists.removeSong(playlistId, index);
      return ok('已从「' + playlist.name + '」移除这首歌。');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  return {
    available,
    describe,
    execute,
    status,
    enableGuild,
    disableGuild,
    setGuildChannel,

    async startQrLogin(): Promise<MusicQrLoginStart> {
      if (disposed) throw new MusicError('音乐服务已经停止了。');
      try {
        return await login.start();
      } catch (error) {
        console.warn('[music] QQ 二维码获取失败：' + errorMessage(error));
        throw error;
      }
    },

    async pollQrLogin(id: string): Promise<MusicQrLoginPoll> {
      if (disposed) return { status: 'error', message: '音乐服务已经停止了。' };
      return await login.poll(id);
    },

    async join(guildId: string, channelId?: string): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.join(channelId);
    },

    async leave(guildId: string): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.leave();
    },

    async skip(guildId: string): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.skip();
    },

    async stop(guildId: string): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.stop();
    },

    async clearQueue(guildId: string): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.clearQueue();
    },

    async play(guildId: string, query: string, priority?: boolean): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.play(query, priority === true);
    },

    async playPlaylist(guildId: string, ref: string, priority?: boolean): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.playPlaylist(ref, priority === true);
    },

    async setMode(guildId: string, shuffle?: boolean, repeat?: MusicRepeatMode): Promise<MusicOutcome> {
      const room = roomOf(guildId);
      return room === null ? fail(MISSING_ROOM) : room.setMode(shuffle, repeat);
    },

    createPlaylist,
    addPlaylistSong,
    deletePlaylist,
    deletePlaylistSong,

    handleVoiceEvent(name: string, data: unknown): void {
      const guildId = guildIdOf(data);
      if (guildId === '') return;
      rooms.get(guildId)?.handleVoiceEvent(name, data);
    },

    async shutdown(): Promise<void> {
      disposed = true;
      const active = [...rooms.values()];
      rooms.clear();
      await Promise.all(active.map((room) => room.shutdown()));
    },
  };
}

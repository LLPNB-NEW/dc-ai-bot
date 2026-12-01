/// <reference types="node" />
/**
 * 语音房音乐：QQ 音乐搜索 + 收藏歌单 + @discordjs/voice 播放。
 *
 * 平台边界：这个文件只在 Node 自托管入口使用。Workers 侧不 import 它；
 * 聊天只通过 core/music/port 的 MusicPort 调用，gateway 只转发语音事件。
 *
 * 这里不再解析任何文本命令：要不要点歌由主模型判断，本文件只执行动作。
 */
import './ws-proxy';

import { spawn } from 'node:child_process';

import type {
  AudioPlayer,
  DiscordGatewayAdapterCreator,
  DiscordGatewayAdapterLibraryMethods,
  VoiceConnection,
} from '@discordjs/voice';

// 必须在 @discordjs/voice 之前执行：它用 CJS require('ws') 建连，静态 import 会被提升到补丁前。
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = await import('@discordjs/voice');

import type {
  MusicAction,
  MusicChannelInfo,
  MusicOutcome,
  MusicPlaylistSummary,
  MusicPort,
  MusicQrLoginPoll,
  MusicQrLoginStart,
  MusicRepeatMode,
  MusicStatus,
  MusicTrackInfo,
} from '../../core/music/port';
import type { SqlDatabase } from '../../core/db/sql';
import { createChannelClient, type ChannelClient, type DiscordChannel } from '../../workers/gateway/channel-rest';
import { loadQqCookie, saveQqCookie } from './qq-cookie';
import { QrLoginManager, type LoginFetch } from './qq-login';
import { MusicError, QqMusicClient, type FetchLike, type Song } from './qq-music';
import { PlaylistStore } from './playlists';
import { MusicSettingsStore } from './settings';

type VoiceServerUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceServerUpdate']>[0];
type VoiceStateUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0];

export interface MusicServiceOptions {
  guildId: string;
  voiceChannelId: string;
  botToken: string;
  qqCookie?: string;
  qqUin?: string;
  ffmpegPath?: string;
  /** 收藏歌单落库用的那个库（迁移 0051 建表）；以前是一个 JSON 文件 */
  db: SqlDatabase;
  /** 旧的 music-playlists.json 路径：有就导一次，导完改名成 .imported 留档 */
  legacyPlaylistPath?: string;
  /** 随机 / 循环模式 JSON 路径；与收藏歌单同目录 */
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

interface QueueEntry {
  song: Song;
  /** 单曲点歌时已经解析过；歌单批量入队时留空，轮到它再解析。 */
  url?: string;
  /** 插队入队：单曲循环时也先让它播完。 */
  priority?: boolean;
}

/**
 * 播完的歌放回队列：返回 true 表示该进历史。
 * 手动切歌、插队歌只播一次；单曲循环下当前歌回到连续插队块之后，避免插队歌互相循环。
 */
export function requeueFinished<T extends { priority?: boolean }>(
  queue: T[],
  finished: T,
  repeat: MusicRepeatMode,
  skipped: boolean,
): boolean {
  if (skipped || finished.priority === true) return true;
  if (repeat !== 'one') return true;
  let insertAt = 0;
  while (insertAt < queue.length && queue[insertAt]?.priority === true) insertAt += 1;
  queue.splice(insertAt, 0, finished);
  return false;
}

const DEFAULT_IDLE_LEAVE_MS = 5 * 60 * 1000;
const CHANNEL_CACHE_MS = 5 * 60 * 1000;
const FFMPEG_ARGS = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-nostdin',
  '-reconnect',
  '1',
  '-reconnect_streamed',
  '1',
  '-reconnect_delay_max',
  '5',
  '-headers',
  'Referer: https://y.qq.com/\nUser-Agent: Mozilla/5.0\n',
  '-i',
];

function trackOf(song: Song): MusicTrackInfo {
  return {
    mid: song.mid,
    name: song.name,
    singers: song.singers,
    durationSec: song.durationSec,
  };
}

function songLine(song: Song): string {
  return song.singers.length > 0 ? song.name + ' - ' + song.singers.join('/') : song.name;
}

function trackLine(track: MusicTrackInfo): string {
  return track.singers.length > 0 ? track.name + ' - ' + track.singers.join('/') : track.name;
}

function shuffled<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    const value = copy[index];
    copy[index] = copy[swap] as T;
    copy[swap] = value as T;
  }
  return copy;
}

function repeatLabel(mode: MusicRepeatMode): string {
  return mode === 'one' ? '单曲循环' : mode === 'all' ? '列表循环' : '不循环';
}

function ok(message: string): MusicOutcome {
  return { ok: true, message };
}

function fail(message: string): MusicOutcome {
  return { ok: false, message };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  const storedSettings = await settingsStore.load();
  const ffmpegPath = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const idleLeaveMs = options.idleLeaveMs ?? DEFAULT_IDLE_LEAVE_MS;

  let adapter: DiscordGatewayAdapterLibraryMethods | null = null;
  let connection: VoiceConnection | null = null;
  let player: AudioPlayer | null = null;
  let ffmpeg: ReturnType<typeof spawn> | null = null;
  let current: MusicTrackInfo | null = null;
  let currentEntry: QueueEntry | null = null;
  let queue: QueueEntry[] = [];
  /** 本轮已经播完的歌；列表循环时用它重排下一轮。 */
  let history: QueueEntry[] = [];
  let shuffle = storedSettings.shuffle;
  let repeat: MusicRepeatMode = storedSettings.repeat;
  /** 手动切歌不能触发单曲循环，否则按跳过会原地重播。 */
  let skipRequested = false;
  let activeChannelId = '';
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let playGeneration = 0;
  let disposed = false;
  let channelsCache: MusicChannelInfo[] = [];
  let channelsCachedAt = 0;

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function modeLine(): string {
    return (shuffle ? '随机播放' : '顺序播放') + '，' + repeatLabel(repeat);
  }

  async function persistMode(): Promise<string> {
    try {
      await settingsStore.save({ shuffle, repeat });
      return '';
    } catch (error) {
      console.warn('[music] 保存播放模式失败：' + errorMessage(error));
      return '（模式保存失败，重启后会恢复默认）';
    }
  }

  function killFfmpeg(): void {
    const process = ffmpeg;
    ffmpeg = null;
    if (process && !process.killed) {
      try {
        process.kill('SIGKILL');
      } catch {
        // 已经退出
      }
    }
  }

  function destroyVoice(): void {
    playGeneration += 1;
    killFfmpeg();
    current = null;
    currentEntry = null;
    history = [];
    skipRequested = false;
    const activePlayer = player;
    player = null;
    if (activePlayer) {
      activePlayer.removeAllListeners();
      try {
        activePlayer.stop(true);
      } catch {
        // 已经销毁
      }
    }
    const activeConnection = connection;
    connection = null;
    adapter = null;
    activeChannelId = '';
    if (activeConnection) {
      activeConnection.removeAllListeners();
      try {
        activeConnection.destroy();
      } catch {
        // 已经销毁
      }
    }
  }

  async function listChannels(force = false): Promise<MusicChannelInfo[]> {
    if (!force && channelsCachedAt !== 0 && Date.now() - channelsCachedAt < CHANNEL_CACHE_MS) {
      return channelsCache;
    }
    try {
      const channels: DiscordChannel[] = (await channelClient.listGuildChannels?.(options.guildId)) ?? [];
      channelsCache = channels.map((channel) => ({ id: channel.id, name: channel.name }));
      channelsCachedAt = Date.now();
    } catch (error) {
      console.warn('[music] 读取语音频道列表失败：' + errorMessage(error));
    }
    return channelsCache;
  }

  function channelNameOf(channelId: string): string {
    return channelsCache.find((channel) => channel.id === channelId)?.name ?? '';
  }

  async function ensureConnection(channelId?: string): Promise<void> {
    if (disposed) throw new MusicError('音乐服务已经停止。');
    const target = (channelId ?? '').trim() || options.voiceChannelId;
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
      if (activeChannelId === target) {
        if (connection.state.status === VoiceConnectionStatus.Ready) return;
        await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
        return;
      }
      // 换频道必须先销毁旧连接：一个 guild 只能有一个 voice connection
      destroyVoice();
    }

    const adapterCreator: DiscordGatewayAdapterCreator = (methods) => {
      adapter = methods;
      return {
        sendPayload: (payload: unknown): boolean => {
          try {
            options.send(JSON.stringify(payload));
            return true;
          } catch (error) {
            console.error('[music] 发送语音网关载荷失败：', error);
            return false;
          }
        },
        destroy: (): void => {
          if (adapter === methods) adapter = null;
        },
      };
    };

    const nextConnection = joinVoiceChannel({
      channelId: target,
      guildId: options.guildId,
      adapterCreator,
      selfDeaf: true,
      selfMute: false,
    });
    connection = nextConnection;
    activeChannelId = target;

    const nextPlayer = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Play },
    });
    player = nextPlayer;
    nextConnection.subscribe(nextPlayer);

    nextPlayer.on(AudioPlayerStatus.Idle, () => {
      if (disposed) return;
      const finished = currentEntry;
      current = null;
      currentEntry = null;
      killFfmpeg();
      if (finished !== null && requeueFinished(queue, finished, repeat, skipRequested)) {
        history.push(finished);
      }
      skipRequested = false;
      void playNext();
    });

    nextPlayer.on('error', (error: Error) => {
      console.error('[music] 播放器错误：', error);
      if (disposed) return;
      current = null;
      currentEntry = null;
      skipRequested = false;
      killFfmpeg();
      void playNext();
    });

    nextConnection.on('error', (error: Error) => {
      console.error('[music] 语音连接错误：', error);
    });

    nextConnection.on(VoiceConnectionStatus.Destroyed, () => {
      if (connection === nextConnection) {
        connection = null;
        player = null;
        adapter = null;
        activeChannelId = '';
      }
    });

    try {
      await entersState(nextConnection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      console.error('[music] 进入语音频道失败：', error);
      destroyVoice();
      throw new MusicError('进语音频道失败了，检查一下频道权限和网络。');
    }
  }

  function scheduleIdleLeave(): void {
    if (disposed || idleLeaveMs <= 0 || connection === null) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (current === null && queue.length === 0 && connection !== null) {
        destroyVoice();
      }
    }, idleLeaveMs);
    idleTimer.unref();
  }

  async function playNext(): Promise<void> {
    if (disposed || current !== null) return;
    // 列表循环：队列播空后把本轮历史重新排一遍；随机模式每轮重新洗牌。
    if (queue.length === 0 && repeat === 'all' && history.length > 0) {
      const replay = history;
      history = [];
      queue = shuffle ? shuffled(replay) : replay;
    }
    if (player === null) {
      try {
        await ensureConnection();
      } catch (error) {
        console.warn('[music] 队列有歌但无法进语音频道：' + errorMessage(error));
        return;
      }
    }
    const activePlayer = player;
    if (!activePlayer) return;
    const entry = queue.shift();
    if (!entry) {
      scheduleIdleLeave();
      return;
    }
    clearIdleTimer();
    currentEntry = entry;
    current = trackOf(entry.song);
    const generation = ++playGeneration;

    try {
      const url = entry.url ?? (await qq.resolve(entry.song));
      if (disposed || generation !== playGeneration) return;
      const process = spawn(
        ffmpegPath,
        [...FFMPEG_ARGS, url, '-vn', '-c:a', 'libopus', '-b:a', '96k', '-ar', '48000', '-ac', '2', '-f', 'ogg', 'pipe:1'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      ffmpeg = process;
      if (!process.stdout) throw new Error('ffmpeg stdout 不可用');

      let stderr = '';
      process.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-800);
      });
      process.once('error', (error: Error) => {
        console.error('[music] ffmpeg 启动失败：', error);
        if (generation !== playGeneration) return;
        current = null;
        currentEntry = null;
        killFfmpeg();
        void playNext();
      });
      process.once('close', (code: number | null) => {
        if (code !== null && code !== 0 && generation === playGeneration) {
          console.warn('[music] ffmpeg 退出 code=' + String(code) + '：' + stderr.trim());
        }
      });

      const resource = createAudioResource(process.stdout, { inputType: StreamType.OggOpus });
      activePlayer.play(resource);
    } catch (error) {
      console.warn('[music] 播放「' + entry.song.name + '」失败，跳过：' + errorMessage(error));
      if (generation === playGeneration) {
        current = null;
        currentEntry = null;
        killFfmpeg();
        void playNext();
      }
    }
  }

  async function join(channelId?: string): Promise<MusicOutcome> {
    try {
      await ensureConnection(channelId);
      await listChannels();
      const name = channelNameOf(activeChannelId) || activeChannelId;
      return ok('已进入语音频道「' + name + '」。');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function leave(): Promise<MusicOutcome> {
    if (connection === null) return ok('我现在不在语音频道里。');
    queue = [];
    clearIdleTimer();
    destroyVoice();
    return ok('已退出语音频道。');
  }

  async function play(query: string, priority = false): Promise<MusicOutcome> {
    const keyword = query.trim();
    if (keyword === '') return fail('想听什么？给我一个歌名吧。');
    try {
      const playable = await qq.find(keyword);
      if (connection === null) await ensureConnection();
      const idleBefore = current === null && queue.length === 0;
      const hadCurrent = current !== null;
      if (idleBefore) history = [];
      const entry: QueueEntry = { song: playable.song, url: playable.url, ...(priority ? { priority: true } : {}) };
      if (priority) queue.unshift(entry);
      else queue.push(entry);
      if (current === null) await playNext();
      if (
        !hadCurrent &&
        current !== null &&
        current.mid === playable.song.mid &&
        (idleBefore || priority)
      ) {
        return ok('正在播放：' + songLine(playable.song));
      }
      if (priority) return ok('已插队，下一首播放：' + songLine(playable.song));
      return ok('已加入队列：' + songLine(playable.song) + '（第 ' + String(queue.length) + ' 首待播）');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function playPlaylist(ref: string, priority = false): Promise<MusicOutcome> {
    const key = ref.trim();
    if (key === '') return fail('要放哪个歌单？给我 QQ 歌单链接或收藏歌单名字。');
    try {
      let name = '';
      let songs: Song[] = [];
      const local = await playlists.find(key);
      if (local !== null) {
        name = local.name;
        songs = local.songs.slice();
      } else {
        const remote = await qq.playlist(key);
        name = remote.name;
        songs = remote.songs;
      }
      if (songs.length === 0) return fail('这个歌单里没有歌。');
      if (connection === null) await ensureConnection();
      const idleBefore = current === null && queue.length === 0;
      const hadCurrent = current !== null;
      if (idleBefore) history = [];
      const entries: QueueEntry[] = songs.map((song) => ({ song }));
      const ordered = (shuffle ? shuffled(entries) : entries).map((entry) =>
        priority ? { ...entry, priority: true } : entry,
      );
      if (priority) queue.unshift(...ordered);
      else queue.push(...ordered);
      if (current === null) await playNext();
      const playingNow = !hadCurrent && current !== null && (idleBefore || priority);
      return ok(
        (playingNow ? '正在播放歌单「' : priority ? '已插队歌单「' : '已加入歌单「') +
          name +
          '」的 ' +
          String(songs.length) +
          ' 首' +
          (priority && !playingNow ? '，接下来播放' : '') +
          (shuffle ? '，随机播放' : '') +
          '。',
      );
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function queueStatus(): Promise<MusicOutcome> {
    if (current === null && queue.length === 0) return ok('现在没有在放歌。');
    const lines: string[] = [];
    if (current !== null) lines.push('正在播放：' + (current.singers.length > 0 ? current.name + ' - ' + current.singers.join('/') : current.name));
    if (queue.length > 0) {
      lines.push('队列 ' + String(queue.length) + ' 首：');
      for (const [index, entry] of queue.slice(0, 10).entries()) {
        lines.push(String(index + 1) + '. ' + songLine(entry.song));
      }
      if (queue.length > 10) lines.push('…还有 ' + String(queue.length - 10) + ' 首');
    }
    lines.push('播放模式：' + modeLine());
    return ok(lines.join('\n'));
  }

  async function status(): Promise<MusicStatus> {
    const channels = await listChannels();
    let summaries: MusicPlaylistSummary[] = [];
    try {
      summaries = await playlists.list();
    } catch (error) {
      console.warn('[music] 读取收藏歌单失败：' + errorMessage(error));
    }
    const connected = connection !== null && connection.state.status === VoiceConnectionStatus.Ready;
    return {
      configured: !disposed,
      connected,
      channelId: activeChannelId,
      channelName: channelNameOf(activeChannelId),
      current,
      queue: queue.map((entry) => trackOf(entry.song)),
      channels,
      playlists: summaries,
      shuffle,
      repeat,
      cookieConfigured,
    };
  }

  async function describe(guildId: string): Promise<string> {
    if (!available(guildId)) return '';
    const currentStatus = await status();
    const lines: string[] = [];
    lines.push(
      currentStatus.connected
        ? '语音房：已连接「' + (currentStatus.channelName || currentStatus.channelId) + '」'
        : '语音房：未连接（默认频道 ' + (channelNameOf(options.voiceChannelId) || options.voiceChannelId) + '）',
    );
    if (currentStatus.current !== null) {
      lines.push('正在播放：' + trackLine(currentStatus.current));
    } else if (currentStatus.queue.length > 0) {
      lines.push('队列里有 ' + String(currentStatus.queue.length) + ' 首。');
    }
    lines.push('播放模式：' + modeLine());
    if (currentStatus.channels.length > 0) {
      lines.push('可用语音频道：' + currentStatus.channels.map((channel) => channel.name + '(' + channel.id + ')').join('、'));
    }
    if (currentStatus.playlists.length > 0) {
      lines.push(
        '收藏歌单：' +
          currentStatus.playlists.map((playlist) => playlist.name + '(' + String(playlist.count) + ' 首)').join('、'),
      );
    }
    return lines.join('\n');
  }

  function available(guildId: string): boolean {
    return !disposed && guildId === options.guildId;
  }

  async function skipPlayback(): Promise<MusicOutcome> {
    if (player === null || (current === null && queue.length === 0)) return ok('现在没有在放的歌。');
    skipRequested = true;
    player.stop(true);
    return ok(repeat === 'one' ? '已切歌（单曲循环已临时跳过）。' : '已切歌。');
  }

  async function setMode(nextShuffle?: boolean, nextRepeat?: MusicRepeatMode): Promise<MusicOutcome> {
    if (nextShuffle === undefined && nextRepeat === undefined) return fail('要切换成什么播放模式？');
    const notes: string[] = [];
    if (nextShuffle !== undefined && nextShuffle !== shuffle) {
      shuffle = nextShuffle;
      // 随机开关只影响还没播的队列；正在播的这首不打断。
      if (shuffle && queue.length > 1) queue = shuffled(queue);
      notes.push(shuffle ? '已开启随机播放' : '已关闭随机播放');
    }
    if (nextRepeat !== undefined && nextRepeat !== repeat) {
      repeat = nextRepeat;
      notes.push(repeat === 'off' ? '已关闭循环' : '已开启' + repeatLabel(repeat));
    }
    if (notes.length === 0) return ok('播放模式已经是' + modeLine() + '。');
    const warning = await persistMode();
    return ok(notes.join('；') + '，现在是' + modeLine() + '。' + warning);
  }

  async function execute(guildId: string, action: MusicAction): Promise<MusicOutcome> {
    if (!available(guildId)) return fail('这个服务器没有启用语音房音乐。');
    try {
      let modeNote = '';
      if (action.action !== 'mode' && (action.shuffle !== undefined || action.repeat !== undefined)) {
        const mode = await setMode(action.shuffle, action.repeat);
        if (!mode.ok) return mode;
        modeNote = mode.message;
      }
      const withMode = (result: MusicOutcome): MusicOutcome =>
        modeNote !== '' && result.ok ? ok(modeNote + '；' + result.message) : result;

      switch (action.action) {
        case 'play':
          // 模型有时把歌单链接塞进 play 的 playlist 字段；有 playlist 就按歌单处理，不再当歌名搜。
          if (action.playlist !== undefined) return withMode(await playPlaylist(action.playlist, action.priority === true));
          return withMode(await play(action.query ?? '', action.priority === true));
        case 'playlist':
          return withMode(await playPlaylist(action.playlist ?? action.query ?? '', action.priority === true));
        case 'skip':
          return withMode(await skipPlayback());
        case 'stop':
          queue = [];
          history = [];
          currentEntry = null;
          clearIdleTimer();
          if (connection === null) return withMode(ok('现在没有在放歌。'));
          destroyVoice();
          return withMode(ok('已停止播放并退出语音频道。'));
        case 'queue':
          return withMode(await queueStatus());
        case 'now':
          return withMode(current === null ? ok('现在没有在放歌。') : ok('正在播放：' + trackLine(current)));
        case 'join':
          return withMode(await join(action.channelId));
        case 'leave':
          return withMode(await leave());
        case 'mode':
          return await setMode(action.shuffle, action.repeat);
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
      return ok('已把「' + songLine(song) + '」加入歌单「' + playlist.name + '」。');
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
    join,
    leave,
    async skip(): Promise<MusicOutcome> {
      return skipPlayback();
    },
    async stop(): Promise<MusicOutcome> {
      return execute(options.guildId, { action: 'stop' });
    },
    play,
    playPlaylist,
    setMode,
    createPlaylist,
    addPlaylistSong,
    deletePlaylist,
    deletePlaylistSong,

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

    handleVoiceEvent(name: string, data: unknown): void {
      const active = adapter;
      if (!active) return;
      try {
        if (name === 'VOICE_SERVER_UPDATE') {
          active.onVoiceServerUpdate(data as VoiceServerUpdate);
        } else if (name === 'VOICE_STATE_UPDATE') {
          active.onVoiceStateUpdate(data as VoiceStateUpdate);
        }
      } catch (error) {
        console.error('[music] 处理语音事件失败：', error);
      }
    },

    async shutdown(): Promise<void> {
      disposed = true;
      queue = [];
      clearIdleTimer();
      destroyVoice();
    },
  };
}

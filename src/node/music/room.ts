/// <reference types="node" />
/**
 * 一个服务器的语音房：语音连接、队列、播放模式都只属于这间。
 *
 * 平台边界：只在 Node 自托管入口使用。多服务器时由 service.ts 按 guild 各建一个，
 * 收藏歌单、QQ 客户端、发网关载荷的函数是外面共享传进来的。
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
  MusicChannelInfo,
  MusicOutcome,
  MusicRepeatMode,
  MusicRoomStatus,
  MusicTrackInfo,
} from '../../core/music/port';
import type { ChannelClient, DiscordChannel } from '../../workers/gateway/channel-rest';
import { MusicError, type QqMusicClient, type Song } from './qq-music';
import type { PlaylistStore } from './playlists';

type VoiceServerUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceServerUpdate']>[0];
type VoiceStateUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0];

export interface MusicRoomOptions {
  guildId: string;
  /** 这间的默认语音频道；空串表示进房时必须临时指定。 */
  defaultChannelId: string;
  channelClient: ChannelClient;
  qq: QqMusicClient;
  playlists: PlaylistStore;
  send: (payload: string) => void;
  ffmpegPath: string;
  idleLeaveMs: number;
  shuffle: boolean;
  repeat: MusicRepeatMode;
  /** 保存播放模式；返回给用户看的警告，空串表示已存好。 */
  persistMode: (shuffle: boolean, repeat: MusicRepeatMode) => Promise<string>;
}

export interface MusicRoom {
  readonly guildId: string;
  defaultChannelId: string;
  connected(): boolean;
  /** 正在连的频道；没连时是默认频道。 */
  activeChannelId(): string;
  channels(force?: boolean): Promise<MusicChannelInfo[]>;
  channelNameOf(channelId: string): string;
  mode(): { shuffle: boolean; repeat: MusicRepeatMode };
  status(guildName: string): Promise<MusicRoomStatus>;
  join(channelId?: string): Promise<MusicOutcome>;
  leave(): Promise<MusicOutcome>;
  stop(): Promise<MusicOutcome>;
  /** 只清空待播队列：正在播的这首、语音连接与播放模式都不动。 */
  clearQueue(): Promise<MusicOutcome>;
  skip(): Promise<MusicOutcome>;
  /** replace=true 时先清空待播队列再放，正在播的这首不打断。 */
  play(query: string, priority?: boolean, replace?: boolean): Promise<MusicOutcome>;
  /** replace=true 时先清空待播队列再放；歌单解析失败时不动原队列。 */
  playPlaylist(ref: string, priority?: boolean, replace?: boolean): Promise<MusicOutcome>;
  queueStatus(): Promise<MusicOutcome>;
  now(): MusicOutcome;
  setMode(shuffle?: boolean, repeat?: MusicRepeatMode): Promise<MusicOutcome>;
  /** 不含收藏歌单：歌单是全局的，由服务拼在后面。 */
  describe(): Promise<string>;
  setDefaultChannel(channelId: string): void;
  handleVoiceEvent(name: string, data: unknown): void;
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

export function createMusicRoom(options: MusicRoomOptions): MusicRoom {
  let adapter: DiscordGatewayAdapterLibraryMethods | null = null;
  let connection: VoiceConnection | null = null;
  let player: AudioPlayer | null = null;
  let ffmpeg: ReturnType<typeof spawn> | null = null;
  let current: MusicTrackInfo | null = null;
  let currentEntry: QueueEntry | null = null;
  let queue: QueueEntry[] = [];
  /** 本轮已经播完的歌；列表循环时用它重排下一轮。 */
  let history: QueueEntry[] = [];
  let shuffle = options.shuffle;
  let repeat: MusicRepeatMode = options.repeat;
  /** 手动切歌不能触发单曲循环，否则按跳过会原地重播。 */
  let skipRequested = false;
  let activeChannelId = '';
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let playGeneration = 0;
  let disposed = false;
  let channelsCache: MusicChannelInfo[] = [];
  let channelsCachedAt = 0;
  let defaultChannelId = options.defaultChannelId;

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function modeLine(): string {
    return (shuffle ? '随机播放' : '顺序播放') + '，' + repeatLabel(repeat);
  }

  /** replace 的收尾：清空待播队列，返回给用户看的前缀；当前曲目与连接都不动。 */
  function clearForReplace(): string {
    const count = queue.length;
    queue = [];
    return count === 0 ? '' : '已清空待播队列（' + String(count) + ' 首）；';
  }

  async function persistMode(): Promise<string> {
    try {
      return await options.persistMode(shuffle, repeat);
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
      const channels: DiscordChannel[] = (await options.channelClient.listGuildChannels?.(options.guildId)) ?? [];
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
    const target = (channelId ?? '').trim() || defaultChannelId;
    if (target === '') throw new MusicError('这间还没选默认语音频道，先指定一个频道再进。');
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
    if (disposed || options.idleLeaveMs <= 0 || connection === null) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (current === null && queue.length === 0 && connection !== null) {
        destroyVoice();
      }
    }, options.idleLeaveMs);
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
      const url = entry.url ?? (await options.qq.resolve(entry.song));
      if (disposed || generation !== playGeneration) return;
      const process = spawn(
        options.ffmpegPath,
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

  async function stop(): Promise<MusicOutcome> {
    queue = [];
    history = [];
    currentEntry = null;
    clearIdleTimer();
    if (connection === null) return ok('现在没有在放歌。');
    destroyVoice();
    return ok('已停止播放并退出语音频道。');
  }

  async function clearQueue(): Promise<MusicOutcome> {
    const count = queue.length;
    queue = [];
    if (count === 0) {
      return current === null ? ok('待播队列本来就是空的。') : ok('待播队列本来就是空的，当前这首继续放。');
    }
    const tail = current === null ? '，接下来点歌会从空队列排起。' : '，当前这首继续放完。';
    return ok('已清空待播队列（' + String(count) + ' 首）' + tail);
  }

  async function play(query: string, priority = false, replace = false): Promise<MusicOutcome> {
    const keyword = query.trim();
    if (keyword === '') return fail('想听什么？给我一个歌名吧。');
    try {
      // 先解析再清空：歌名搜不到时，原来的待播队列不会被清掉。
      const playable = await options.qq.find(keyword);
      if (connection === null) await ensureConnection();
      const replaced = replace ? clearForReplace() : '';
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
        return ok(replaced + '正在播放：' + songLine(playable.song));
      }
      if (priority) return ok(replaced + '已插队，下一首播放：' + songLine(playable.song));
      return ok(replaced + '已加入队列：' + songLine(playable.song) + '（第 ' + String(queue.length) + ' 首待播）');
    } catch (error) {
      return fail(errorMessage(error));
    }
  }

  async function playPlaylist(ref: string, priority = false, replace = false): Promise<MusicOutcome> {
    const key = ref.trim();
    if (key === '') return fail('要放哪个歌单？给我 QQ 歌单链接或收藏歌单名字。');
    try {
      let name = '';
      let songs: Song[] = [];
      const local = await options.playlists.find(key);
      if (local !== null) {
        name = local.name;
        songs = local.songs.slice();
      } else {
        const remote = await options.qq.playlist(key);
        name = remote.name;
        songs = remote.songs;
      }
      if (songs.length === 0) return fail('这个歌单里没有歌。');
      if (connection === null) await ensureConnection();
      // 跑到这里说明歌单已经取到了；清空放在解析之后，取不到时原队列不动。
      const replaced = replace ? clearForReplace() : '';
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
        replaced +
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
    if (current !== null) lines.push('正在播放：' + trackLine(current));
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

  async function status(guildName: string): Promise<MusicRoomStatus> {
    const channels = await listChannels();
    const connected = connection !== null && connection.state.status === VoiceConnectionStatus.Ready;
    const channelId = activeChannelId || defaultChannelId;
    return {
      guildId: options.guildId,
      guildName,
      connected,
      channelId,
      channelName: channelNameOf(channelId),
      defaultChannelId,
      current,
      queue: queue.map((entry) => trackOf(entry.song)),
      channels,
      shuffle,
      repeat,
    };
  }

  async function describe(): Promise<string> {
    await listChannels();
    const lines: string[] = [];
    lines.push(
      connected()
        ? '语音房：已连接「' + (channelNameOf(activeChannelId) || activeChannelId) + '」'
        : '语音房：未连接（默认频道 ' +
          (channelNameOf(defaultChannelId) || defaultChannelId || '未选') +
          '）',
    );
    if (current !== null) {
      lines.push('正在播放：' + trackLine(current));
    } else if (queue.length > 0) {
      lines.push('队列里有 ' + String(queue.length) + ' 首。');
    }
    lines.push('播放模式：' + modeLine());
    if (channelsCache.length > 0) {
      lines.push('可用语音频道：' + channelsCache.map((channel) => channel.name + '(' + channel.id + ')').join('、'));
    }
    return lines.join('\n');
  }

  function connected(): boolean {
    return connection !== null && connection.state.status === VoiceConnectionStatus.Ready;
  }

  function handleVoiceEvent(name: string, data: unknown): void {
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
  }

  return {
    guildId: options.guildId,
    get defaultChannelId(): string {
      return defaultChannelId;
    },
    set defaultChannelId(value: string) {
      defaultChannelId = value.trim();
    },
    connected,
    activeChannelId: () => activeChannelId || defaultChannelId,
    channels: listChannels,
    channelNameOf,
    mode: () => ({ shuffle, repeat }),
    status,
    join,
    leave,
    stop,
    clearQueue,
    skip: skipPlayback,
    play,
    playPlaylist,
    queueStatus,
    now: () => (current === null ? ok('现在没有在放歌。') : ok('正在播放：' + trackLine(current))),
    setMode,
    describe,
    setDefaultChannel: (channelId: string) => {
      defaultChannelId = channelId.trim();
    },
    handleVoiceEvent,
    async shutdown(): Promise<void> {
      disposed = true;
      queue = [];
      clearIdleTimer();
      destroyVoice();
    },
  };
}

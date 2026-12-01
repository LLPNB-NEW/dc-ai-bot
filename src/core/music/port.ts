/**
 * 语音房音乐端口：core 只认这组类型，Node 侧实现（QQ 音乐 + @discordjs/voice）在 src/node/music。
 *
 * Workers 也会装配 AdminApp / ChatService，所以这里不能 import node:* 或 @discordjs/voice。
 * 一个进程可以同时进多个服务器的语音房：状态按房间（guild）分开，收藏歌单与 QQ Cookie 是全局的。
 */

export type MusicActionKind =
  | 'play'
  | 'playlist'
  | 'skip'
  | 'stop'
  | 'clear'
  | 'queue'
  | 'now'
  | 'join'
  | 'leave'
  | 'mode';

/** 循环方式：off 顺序播完就停，one 单曲循环，all 列表循环。 */
export type MusicRepeatMode = 'off' | 'one' | 'all';

export interface MusicTrackInfo {
  mid: string;
  name: string;
  singers: string[];
  durationSec: number;
}

export interface MusicAction {
  action: MusicActionKind;
  /** play 的歌名；playlist 也可用它兜底（模型偶尔把歌单链接塞进 query）。 */
  query?: string;
  /** playlist 的 QQ 歌单链接 / ID，或收藏歌单名字 / ID。 */
  playlist?: string;
  /** join 的目标语音频道 ID；省略 = 这个服务器的默认频道。 */
  channelId?: string;
  /** mode：随机播放开关；play / playlist 也可携带，先切换再播放。 */
  shuffle?: boolean;
  /** mode：循环方式；play / playlist 也可携带，先切换再播放。 */
  repeat?: MusicRepeatMode;
  /** play / playlist：true = 插到当前歌之后，下一首播放；不打断正在播放的歌。 */
  priority?: boolean;
  /** play / playlist：true = 先清空这间的待播队列再放，正在播的这首不打断。 */
  replace?: boolean;
}

export interface MusicOutcome {
  ok: boolean;
  message: string;
}

export interface MusicChannelInfo {
  id: string;
  name: string;
}

export interface MusicGuildInfo {
  id: string;
  name: string;
}

export interface MusicPlaylistSummary {
  id: string;
  name: string;
  count: number;
  createdAt: string;
}

/** 手机 QQ 扫码登录状态；scanned 表示已扫、等手机确认。 */
export type MusicQrLoginStatus = 'waiting' | 'scanned' | 'expired' | 'refused' | 'done' | 'error';

export interface MusicQrLoginStart {
  id: string;
  /** image/png 的 data URL，浏览器直接放进 img。 */
  imageDataUrl: string;
  expiresAt: number;
}

export interface MusicQrLoginPoll {
  status: MusicQrLoginStatus;
  /** 给页面看的提示；登录成功时是保存结果。 */
  message?: string;
}

/** 一个服务器的语音房：连接、队列、播放模式都是这间自己的。 */
export interface MusicRoomStatus {
  guildId: string;
  /** bot 那边读到的服务器名；读不到时是空串。 */
  guildName: string;
  connected: boolean;
  /** 正在连的频道；没连时是这间的默认频道。 */
  channelId: string;
  channelName: string;
  defaultChannelId: string;
  current: MusicTrackInfo | null;
  queue: MusicTrackInfo[];
  channels: MusicChannelInfo[];
  shuffle: boolean;
  repeat: MusicRepeatMode;
}

export interface MusicStatus {
  /** 是否至少启用了一个服务器（也就是音乐能力是否打开）。 */
  configured: boolean;
  /** 已启用的房间，按服务器名排序。 */
  rooms: MusicRoomStatus[];
  /** bot 已加入的服务器，供后台选择启用；读不到时是空列表。 */
  guilds: MusicGuildInfo[];
  playlists: MusicPlaylistSummary[];
  /** 是否已有可用的 QQ 音乐 Cookie（环境变量或扫码登录保存的）。 */
  cookieConfigured?: boolean;
}

/**
 * ChatService 只用到 available / describe / execute；后台控制卡用其余方法。
 * 除收藏歌单与扫码登录是全局的，其余方法都要先说清是哪个服务器的房间。
 * 所有方法都返回可展示的中文结果，不把底层异常直接抛给聊天模型。
 */
export interface MusicPort {
  /** 这个 guild 是否启用了音乐（未启用 = false，聊天不挂 music 工具）。 */
  available(guildId: string): boolean;
  /** 给模型看的当前状态短描述；失败时返回空串，本轮不带 music 工具。 */
  describe(guildId: string): Promise<string>;
  execute(guildId: string, action: MusicAction): Promise<MusicOutcome>;

  status(): Promise<MusicStatus>;
/** 启用一个服务器：channelId 可省，启用后再从后台选默认频道。 */
  enableGuild(guildId: string, channelId?: string): Promise<MusicOutcome>;
  /** 停用一个服务器：先退出它的语音房，再从启用列表里删掉。 */
  disableGuild(guildId: string): Promise<MusicOutcome>;
  /** 只改默认语音频道；正在连的频道不动。 */
  setGuildChannel(guildId: string, channelId: string): Promise<MusicOutcome>;

  /** 取一张手机 QQ 登录二维码；未实现时后台隐藏登录入口。 */
  startQrLogin?(): Promise<MusicQrLoginStart>;
  /** 轮询扫码状态；成功后 Cookie 已在服务端保存，不会返回给浏览器。 */
  pollQrLogin?(id: string): Promise<MusicQrLoginPoll>;

  join(guildId: string, channelId?: string): Promise<MusicOutcome>;
  leave(guildId: string): Promise<MusicOutcome>;
  skip(guildId: string): Promise<MusicOutcome>;
  stop(guildId: string): Promise<MusicOutcome>;
  /** 只清空待播队列：正在播的这首、语音连接与播放模式都不动。 */
  clearQueue(guildId: string): Promise<MusicOutcome>;
  /** priority=true 时插到当前歌之后，下一首播放。 */
  play(guildId: string, query: string, priority?: boolean): Promise<MusicOutcome>;
  /** priority=true 时整份歌单插到当前歌之后。 */
  playPlaylist(guildId: string, ref: string, priority?: boolean): Promise<MusicOutcome>;
  /** 切换随机 / 循环；只传要改的字段。 */
  setMode(guildId: string, shuffle?: boolean, repeat?: MusicRepeatMode): Promise<MusicOutcome>;

  /** 收藏歌单是全局的：不跟随服务器。 */
  createPlaylist(name: string, source: string): Promise<MusicOutcome>;
  addPlaylistSong(playlistId: string, query: string): Promise<MusicOutcome>;
  deletePlaylist(playlistId: string): Promise<MusicOutcome>;
  deletePlaylistSong(playlistId: string, index: number): Promise<MusicOutcome>;
}

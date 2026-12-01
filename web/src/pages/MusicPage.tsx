import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addMusicPlaylistSong,
  createMusicPlaylist,
  deleteMusicPlaylist,
  describeMusicError,
  fetchMusicStatus,
  musicClearQueue,
  musicDisableGuild,
  musicEnableGuild,
  musicJoin,
  musicLeave,
  musicPlay,
  musicPlayPlaylist,
  musicSetGuildChannel,
  musicSetMode,
  musicSkip,
  musicStop,
  pollMusicQrLogin,
  startMusicQrLogin,
  type MusicOutcome,
  type MusicQrLoginPoll,
  type MusicQrLoginStart,
  type MusicRepeatMode,
  type MusicRoomStatus,
  type MusicStatus,
  type MusicTrack,
} from '../api';

const POLL_INTERVAL_MS = 10000;
const REPEAT_OPTIONS: readonly { value: MusicRepeatMode; label: string }[] = [
  { value: 'off', label: '不循环' },
  { value: 'one', label: '单曲循环' },
  { value: 'all', label: '列表循环' },
];

function repeatLabel(mode: MusicRepeatMode): string {
  return REPEAT_OPTIONS.find((option) => option.value === mode)?.label ?? '不循环';
}

function formatTrack(track: MusicTrack): string {
  const singers = track.singers.length > 0 ? ' · ' + track.singers.join('/') : '';
  const minute = Math.floor(track.durationSec / 60);
  const second = track.durationSec % 60;
  const duration = track.durationSec > 0 ? ' · ' + String(minute) + ':' + String(second).padStart(2, '0') : '';
  return track.name + singers + duration;
}

/** 左边那列的一行：bot 加入的服务器 + 它有没有启用房间（没启用时 room 是 null）。 */
interface MusicServer {
  id: string;
  name: string;
  room: MusicRoomStatus | null;
}

function buildServers(status: MusicStatus | null): MusicServer[] {
  if (status === null) return [];
  const byId = new Map<string, MusicServer>();
  for (const guild of status.guilds) byId.set(guild.id, { id: guild.id, name: guild.name, room: null });
  for (const room of status.rooms) {
    const known = byId.get(room.guildId);
    // 房间名优先：服务器列表偶发读不到时，房间自己带回的 guildName 还能当门牌。
    const name = room.guildName !== '' ? room.guildName : (known?.name ?? room.guildId);
    byId.set(room.guildId, { id: room.guildId, name, room });
  }
  return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
}

function roomBadge(room: MusicRoomStatus | null): string {
  if (room === null) return '没启用';
  if (room.connected) return '已进房';
  if (room.defaultChannelId === '') return '待选频道';
  return '已启用';
}

export default function MusicPage() {
  const [status, setStatus] = useState<MusicStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [query, setQuery] = useState('');
  const [priority, setPriority] = useState(false);
  const [playlistRef, setPlaylistRef] = useState('');
  const [playlistName, setPlaylistName] = useState('');
  const [playlistSource, setPlaylistSource] = useState('');
  const [songDrafts, setSongDrafts] = useState<Record<string, string>>({});
  const [login, setLogin] = useState<MusicQrLoginStart | null>(null);
  const [loginStatus, setLoginStatus] = useState<MusicQrLoginPoll | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await fetchMusicStatus();
      setStatus(next);
      setError('');
    } catch (err) {
      setError(describeMusicError(err));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const load = async (): Promise<void> => {
      if (!disposed) await refresh();
    };
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const servers = useMemo(() => buildServers(status), [status]);

  // 选中的服务器被停用或列表换了内容时，退到第一间已启用的，再退到第一台。
  useEffect(() => {
    if (servers.length === 0) {
      if (selectedId !== '') setSelectedId('');
      return;
    }
    if (servers.some((server) => server.id === selectedId)) return;
    const firstRoom = servers.find((server) => server.room !== null);
    setSelectedId((firstRoom ?? servers[0]).id);
  }, [servers, selectedId]);

  useEffect(() => {
    if (login === null) return;
    let cancelled = false;
    let timer = 0;
    const tick = async (): Promise<void> => {
      try {
        const result = await pollMusicQrLogin(login.id);
        if (cancelled) return;
        setLoginStatus(result);
        if (result.status === 'done') {
          setLogin(null);
          setNotice(result.message ?? '登录成功。');
          await refresh();
          return;
        }
        if (result.status === 'expired' || result.status === 'refused' || result.status === 'error') {
          setLogin(null);
          setError(result.message ?? '二维码失效了，重新获取一张。');
          return;
        }
        timer = window.setTimeout(() => void tick(), 1500);
      } catch (err) {
        if (cancelled) return;
        setError(describeMusicError(err));
        setLogin(null);
      }
    };
    timer = window.setTimeout(() => void tick(), 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [login, refresh]);

  const selected = servers.find((server) => server.id === selectedId) ?? null;
  const room = selected?.room ?? null;
  const cookieConfigured = status !== null && status.cookieConfigured;
  const hasRoom = status !== null && status.rooms.length > 0;
  const disabled = busy !== '';

  async function act(action: () => Promise<MusicOutcome>): Promise<boolean> {
    setBusy('action');
    setError('');
    setNotice('');
    try {
      const result = await action();
      if (result.ok) setNotice(result.message);
      else setError(result.message);
      await refresh();
      return result.ok;
    } catch (err) {
      setError(describeMusicError(err));
      return false;
    } finally {
      setBusy('');
    }
  }

  async function handleEnable(): Promise<void> {
    if (selected === null) return;
    await act(() => musicEnableGuild(selected.id));
  }

  async function handleDisable(): Promise<void> {
    if (selected === null) return;
    await act(() => musicDisableGuild(selected.id));
  }

  async function handleChannel(channelId: string): Promise<void> {
    if (selected === null || channelId === '') return;
    await act(() => musicSetGuildChannel(selected.id, channelId));
  }

  async function handleJoin(): Promise<void> {
    if (selected === null || room === null) return;
    if (room.defaultChannelId === '') {
      setError('先给这间选一个默认语音频道');
      return;
    }
    await act(() => musicJoin(selected.id));
  }

  async function handlePlay(): Promise<void> {
    const value = query.trim();
    if (value === '') {
      setError('先填歌名或歌手');
      return;
    }
    if (selected === null) return;
    if (await act(() => musicPlay(selected.id, value, priority))) setQuery('');
  }

  async function handlePlayPlaylist(): Promise<void> {
    const value = playlistRef.trim();
    if (value === '') {
      setError('先粘贴 QQ 音乐歌单链接或 ID');
      return;
    }
    if (selected === null) return;
    if (await act(() => musicPlayPlaylist(selected.id, value, priority))) setPlaylistRef('');
  }

  async function handleCreatePlaylist(): Promise<void> {
    const name = playlistName.trim();
    if (name === '') {
      setError('先给歌单起个名字');
      return;
    }
    if (await act(() => createMusicPlaylist(name, playlistSource.trim()))) {
      setPlaylistName('');
      setPlaylistSource('');
    }
  }

  async function handleAddSong(id: string): Promise<void> {
    const value = (songDrafts[id] ?? '').trim();
    if (value === '') {
      setError('先填要加进歌单的歌名');
      return;
    }
    if (await act(() => addMusicPlaylistSong(id, value))) {
      setSongDrafts((previous) => ({ ...previous, [id]: '' }));
    }
  }

  async function handleQrLogin(): Promise<void> {
    setLoginBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await startMusicQrLogin();
      setLogin(next);
      setLoginStatus({ status: 'waiting', message: '用手机 QQ 扫一扫，扫完在手机上确认登录。' });
    } catch (err) {
      setError(describeMusicError(err));
    } finally {
      setLoginBusy(false);
    }
  }

  function handleCancelQrLogin(): void {
    setLogin(null);
    setLoginStatus(null);
  }

  // 当前默认频道可能不在频道列表里（缓存过期或被删）：补一行，别让下拉显示成空白。
  // 还没选默认频道时必须原样列出频道，否则「待选频道」的房间永远选不出频道来。
  const channelOptions =
    room === null
      ? []
      : room.channels.some((channel) => channel.id === room.defaultChannelId)
        ? room.channels
        : room.defaultChannelId === ''
          ? room.channels
          : [{ id: room.defaultChannelId, name: room.channelName ?? room.defaultChannelId }, ...room.channels];

  return (
    <div className="page music">
      <section className="card">
        <div className="backup-head">
          <h2>QQ 音乐登录</h2>
          <span className={cookieConfigured ? 'badge ok-badge' : status === null ? 'badge' : 'badge warn-badge'}>
            {status === null ? '读取中' : cookieConfigured ? '已登录' : '未登录'}
          </span>
        </div>
        <p className="hint">
          {cookieConfigured
            ? '已保存 QQ 音乐 Cookie，可以播放 VIP 歌曲。换账号时重新扫码即可。'
            : '未登录时只能播放免费歌；用手机 QQ 扫码后，热门和 VIP 歌曲才能播放。Cookie 只保存在服务器上，所有服务器共用这一份。'}
        </p>
        {login === null ? (
          <div className="actions music-actions">
            <button
              type="button"
              className="primary"
              disabled={loginBusy || status === null}
              onClick={() => void handleQrLogin()}
            >
              {loginBusy ? '正在获取二维码…' : '扫码登录 QQ 音乐'}
            </button>
            <span className="hint music-note">二维码约 3 分钟内有效。</span>
          </div>
        ) : (
          <div className="music-login">
            <img className="music-qr" src={login.imageDataUrl} alt="QQ 音乐登录二维码" />
            <div className="music-login-side">
              <p className="hint">{loginStatus?.message ?? '用手机 QQ 扫一扫，扫完在手机上确认登录。'}</p>
              <div className="actions music-actions">
                <button type="button" className="ghost" onClick={handleCancelQrLogin}>
                  取消
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {error === '' ? null : <p className="error">{error}</p>}
      {notice === '' ? null : <p className="ok">{notice}</p>}

      <div className="music-board">
        <aside className="card music-servers">
          <div className="backup-head">
            <h2>服务器</h2>
            <span className="badge">{servers.length} 台</span>
          </div>
          <p className="hint">
            bot 加入的服务器都在这里。只有启用过的服务器，聊天里那台的点歌才会生效；每台的连接、队列、播放模式各管各的。
          </p>
          {status === null ? (
            <p className="hint">正在读取服务器…</p>
          ) : servers.length === 0 ? (
            <p className="hint">bot 还没加入任何服务器，先把它邀请进去。</p>
          ) : (
            <ul className="items music-server-list">
              {servers.map((server) => (
                <li key={server.id}>
                  <button
                    type="button"
                    className={server.id === selectedId ? 'music-server is-active' : 'music-server'}
                    onClick={() => setSelectedId(server.id)}
                  >
                    <span className="music-server-name">{server.name}</span>
                    <span className={server.room === null ? 'badge' : 'badge ok-badge'}>{roomBadge(server.room)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section className="card music-room">
          {selected === null ? (
            <>
              <div className="backup-head">
                <h2>语音房音乐</h2>
                <span className={hasRoom ? 'badge ok-badge' : 'badge warn-badge'}>
                  {status === null ? '读取中' : hasRoom ? '已启用 ' + String(status.rooms.length) + ' 台' : '未启用'}
                </span>
              </div>
              <p className="hint">
                左边挑一台服务器就能进它的语音房：选默认频道、进房、点歌、看队列。聊天里直接说「放首……」「换一首」「别放了」，模型会按说话的服务器自己判断。
              </p>
            </>
          ) : (
            <>
              <div className="backup-head">
                <h2>{selected.name}</h2>
                <span className={room === null ? 'badge' : 'badge ok-badge'}>{roomBadge(room)}</span>
              </div>
              <p className="hint">
                这里的按钮只作用在这一台服务器；聊天里的点歌也按说话的服务器分流。服务器 ID：{selected.id}
              </p>

              {room === null ? (
                <>
                  <p className="hint">这间还没启用。启用后就能选默认语音频道、进房、点歌。</p>
                  <div className="actions music-actions">
                    <button type="button" className="primary" disabled={disabled} onClick={() => void handleEnable()}>
                      启用这台服务器
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="row music-form">
                    <label className="field">
                      <span>默认语音频道</span>
                      <select
                        value={room.defaultChannelId}
                        disabled={disabled}
                        onChange={(e) => void handleChannel(e.target.value)}
                      >
                        {room.defaultChannelId === '' ? <option value="">还没选默认频道</option> : null}
                        {channelOptions.length === 0 && room.defaultChannelId === '' ? (
                          <option value="">读取不到频道列表</option>
                        ) : null}
                        {channelOptions.map((channel) => (
                          <option key={channel.id} value={channel.id}>
                            {channel.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="actions music-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={disabled || room.defaultChannelId === ''}
                      onClick={() => void handleJoin()}
                    >
                      进房 / 回到默认频道
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled || !room.connected}
                      onClick={() => void act(() => musicLeave(selected.id))}
                    >
                      退出语音房
                    </button>
                    <button type="button" className="ghost" disabled={busy !== ''} onClick={() => void refresh()}>
                      刷新状态
                    </button>
                    <button type="button" className="danger" disabled={disabled} onClick={() => void handleDisable()}>
                      停用这间
                    </button>
                  </div>

                  <h3>点歌与播放</h3>
                  <div className="row music-form">
                    <label className="field">
                      <span>手动点歌</span>
                      <input
                        value={query}
                        disabled={disabled}
                        placeholder="歌名，或「歌手 歌名」"
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handlePlay();
                        }}
                      />
                    </label>
                  </div>
                  <div className="actions music-actions">
                    <button type="button" className="primary" disabled={disabled} onClick={() => void handlePlay()}>
                      播放
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() => void act(() => musicSkip(selected.id))}
                    >
                      跳过
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() => void act(() => musicClearQueue(selected.id))}
                    >
                      清空队列
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() => void act(() => musicStop(selected.id))}
                    >
                      停止
                    </button>
                    <label className="row checkbox music-priority">
                      <input
                        type="checkbox"
                        checked={priority}
                        disabled={disabled}
                        onChange={(e) => setPriority(e.target.checked)}
                      />
                      <span>插队到下一首</span>
                    </label>
                  </div>

                  <div className="row music-form">
                    <div className="field">
                      <span>随机播放</span>
                      <button
                        type="button"
                        className={room.shuffle ? 'primary' : 'ghost'}
                        disabled={disabled}
                        onClick={() => void act(() => musicSetMode(selected.id, { shuffle: !room.shuffle }))}
                      >
                        {room.shuffle ? '已开启 · 点此关闭' : '已关闭 · 点此开启'}
                      </button>
                    </div>
                    <label className="field">
                      <span>循环</span>
                      <select
                        value={room.repeat}
                        disabled={disabled}
                        onChange={(e) =>
                          void act(() => musicSetMode(selected.id, { repeat: e.target.value as MusicRepeatMode }))
                        }
                      >
                        {REPEAT_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <p className="hint">随机和循环也可以在聊天里直接说；列表循环遇到随机时，每轮重新洗牌。</p>

                  <div className="row music-form">
                    <label className="field">
                      <span>QQ 音乐歌单链接或 ID</span>
                      <input
                        value={playlistRef}
                        disabled={disabled}
                        placeholder="https://y.qq.com/n/ryqq/playlist/1234567890"
                        onChange={(e) => setPlaylistRef(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="actions music-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={disabled}
                      onClick={() => void handlePlayPlaylist()}
                    >
                      播放 QQ 歌单
                    </button>
                    <span className="hint music-note">歌单里的歌会整队加入这间的队列，轮到哪首再解析播放地址。</span>
                  </div>

                  <h3>正在播放</h3>
                  <p className="hint">
                    播放模式：{room.shuffle ? '随机播放' : '顺序播放'} · {repeatLabel(room.repeat)}
                  </p>
                  {room.current === null ? (
                    <p className="hint">现在没有播放中的歌。</p>
                  ) : (
                    <p className="music-current">{formatTrack(room.current)}</p>
                  )}
                  <h3 className="music-queue-title">队列（{room.queue.length} 首）</h3>
                  {room.queue.length === 0 ? (
                    <p className="hint">队列是空的。</p>
                  ) : (
                    <ol className="items music-queue">
                      {room.queue.map((track, index) => (
                        <li key={track.mid + '-' + String(index)}>
                          <span className="music-index">{index + 1}</span>
                          <span>{formatTrack(track)}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              )}
            </>
          )}
        </section>
      </div>

      <section className="card">
        <h2>收藏歌单</h2>
        <p className="hint">
          歌单是全局的，所有服务器共用；播放时会加进左边选中的那间的队列。名字和来源都填 QQ 歌单链接时，会按那份歌单复制一份到 bot
          自己的存储；来源留空就是空歌单，之后一首首加。
        </p>
        <div className="row music-form">
          <label className="field">
            <span>歌单名字</span>
            <input value={playlistName} disabled={disabled} onChange={(e) => setPlaylistName(e.target.value)} />
          </label>
          <label className="field">
            <span>来源（可选）</span>
            <input
              value={playlistSource}
              disabled={disabled}
              placeholder="QQ 歌单链接 / ID"
              onChange={(e) => setPlaylistSource(e.target.value)}
            />
          </label>
        </div>
        <div className="actions music-actions">
          <button type="button" className="primary" disabled={disabled} onClick={() => void handleCreatePlaylist()}>
            新建歌单
          </button>
        </div>

        {status === null || status.playlists.length === 0 ? (
          <p className="hint">还没有收藏歌单。</p>
        ) : (
          <ul className="items music-playlists">
            {status.playlists.map((playlist) => (
              <li key={playlist.id}>
                <div className="music-playlist-head">
                  <strong>{playlist.name}</strong>
                  <span className="hint">{playlist.count} 首</span>
                </div>
                <div className="actions music-actions">
                  <button
                    type="button"
                    className="small"
                    disabled={disabled || selected === null || room === null}
                    onClick={() => void act(() => musicPlayPlaylist(selected?.id ?? '', playlist.id))}
                  >
                    播放到当前服务器
                  </button>
                  <button
                    type="button"
                    className="small danger"
                    disabled={disabled}
                    onClick={() => void act(() => deleteMusicPlaylist(playlist.id))}
                  >
                    删除
                  </button>
                </div>
                <div className="row music-form">
                  <label className="field">
                    <span>加一首到「{playlist.name}」</span>
                    <input
                      value={songDrafts[playlist.id] ?? ''}
                      disabled={disabled}
                      placeholder="歌名，或「歌手 歌名」"
                      onChange={(e) => setSongDrafts((previous) => ({ ...previous, [playlist.id]: e.target.value }))}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost music-add-song"
                    disabled={disabled}
                    onClick={() => void handleAddSong(playlist.id)}
                  >
                    加歌
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

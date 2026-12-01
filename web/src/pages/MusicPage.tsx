import { useCallback, useEffect, useState } from 'react';
import {
  addMusicPlaylistSong,
  createMusicPlaylist,
  deleteMusicPlaylist,
  describeMusicError,
  fetchMusicStatus,
  musicJoin,
  musicLeave,
  musicPlay,
  musicPlayPlaylist,
  musicSetMode,
  musicSkip,
  musicStop,
  pollMusicQrLogin,
  startMusicQrLogin,
  type MusicOutcome,
  type MusicQrLoginPoll,
  type MusicQrLoginStart,
  type MusicRepeatMode,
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

export default function MusicPage() {
  const [status, setStatus] = useState<MusicStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [channelId, setChannelId] = useState('');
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
      setChannelId((previous) => {
        if (previous !== '') return previous;
        return next.channelId ?? next.channels[0]?.id ?? '';
      });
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

  async function handleJoin(): Promise<void> {
    if (channelId.trim() === '') {
      setError('先选一个语音频道，或填写频道 ID');
      return;
    }
    await act(() => musicJoin(channelId.trim()));
  }

  async function handlePlay(): Promise<void> {
    const value = query.trim();
    if (value === '') {
      setError('先填歌名或歌手');
      return;
    }
    if (await act(() => musicPlay(value, priority))) setQuery('');
  }

  async function handlePlayPlaylist(): Promise<void> {
    const value = playlistRef.trim();
    if (value === '') {
      setError('先粘贴 QQ 音乐歌单链接或 ID');
      return;
    }
    if (await act(() => musicPlayPlaylist(value, priority))) setPlaylistRef('');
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

  const configured = status !== null && status.configured;
  const connected = status !== null && status.connected;
  const cookieConfigured = status !== null && status.cookieConfigured;
  const disabled = busy !== '' || !configured;

  return (
    <div className="page music">
      <section className="card">
        <div className="backup-head">
          <h2>QQ 音乐登录</h2>
          <span className={cookieConfigured ? 'badge ok-badge' : status === null ? 'badge' : 'badge warn-badge'}>
            {status === null ? '读取中' : !configured ? '未启用' : cookieConfigured ? '已登录' : '未登录'}
          </span>
        </div>
        <p className="hint">
          {cookieConfigured
            ? '已保存 QQ 音乐 Cookie，可以播放 VIP 歌曲。换账号时重新扫码即可。'
            : '未登录时只能播放免费歌；用手机 QQ 扫码后，热门和 VIP 歌曲才能播放。Cookie 只保存在服务器上。'}
        </p>
        {!configured && status !== null ? (
          <p className="hint">先在 .env 配置 DISCORD_VOICE_GUILD_ID 与 DISCORD_VOICE_CHANNEL_ID，音乐服务才会启用。</p>
        ) : null}
        {login === null ? (
          <div className="actions music-actions">
            <button
              type="button"
              className="primary"
              disabled={loginBusy || !configured}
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

      <section className="card">
        <div className="backup-head">
          <h2>语音房音乐</h2>
          <span className={connected ? 'badge ok-badge' : status === null ? 'badge' : 'badge warn-badge'}>
            {status === null ? '读取中' : !configured ? '未启用' : connected ? '已进房' : '未进房'}
          </span>
        </div>
        <p className="hint">
          聊天里直接说「放首……」「换一首」「别放了」，模型会自己判断要不要调用音乐工具。这里留给管理员补位：手动进房、点歌、看队列和管理收藏歌单。
        </p>
        {error === '' ? null : <p className="error">{error}</p>}
        {notice === '' ? null : <p className="ok">{notice}</p>}

        <div className="row music-form">
          <label className="field">
            <span>语音频道</span>
            <select value={channelId} disabled={disabled} onChange={(e) => setChannelId(e.target.value)}>
              {status === null || status.channels.length === 0 ? <option value={channelId}>读取不到频道列表</option> : null}
              {status?.channels.map((channel) => (
                <option key={channel.id} value={channel.id}>
                  {channel.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>频道 ID（下拉为空时手填）</span>
            <input
              value={channelId}
              disabled={disabled}
              placeholder="例如 123456789012345678"
              onChange={(e) => setChannelId(e.target.value)}
            />
          </label>
        </div>
        <div className="actions music-actions">
          <button type="button" className="primary" disabled={disabled} onClick={() => void handleJoin()}>
            进房 / 切换
          </button>
          <button type="button" className="ghost" disabled={disabled} onClick={() => void act(() => musicLeave())}>
            退房
          </button>
          <button type="button" className="ghost" disabled={busy !== ''} onClick={() => void refresh()}>
            刷新状态
          </button>
        </div>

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
          <button type="button" className="ghost" disabled={disabled} onClick={() => void act(() => musicSkip())}>
            跳过
          </button>
          <button type="button" className="ghost" disabled={disabled} onClick={() => void act(() => musicStop())}>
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
              className={status?.shuffle === true ? 'primary' : 'ghost'}
              disabled={disabled}
              onClick={() => void act(() => musicSetMode({ shuffle: status?.shuffle !== true }))}
            >
              {status?.shuffle === true ? '已开启 · 点此关闭' : '已关闭 · 点此开启'}
            </button>
          </div>
          <label className="field">
            <span>循环</span>
            <select
              value={status?.repeat ?? 'off'}
              disabled={disabled}
              onChange={(e) => void act(() => musicSetMode({ repeat: e.target.value as MusicRepeatMode }))}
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
          <button type="button" className="primary" disabled={disabled} onClick={() => void handlePlayPlaylist()}>
            播放 QQ 歌单
          </button>
          <span className="hint music-note">歌单里的歌会整队加入，轮到哪首再解析播放地址。</span>
        </div>
      </section>

      <section className="card">
        <h2>正在播放</h2>
        {status === null ? null : (
          <p className="hint">
            播放模式：{status.shuffle ? '随机播放' : '顺序播放'} · {repeatLabel(status.repeat)}
          </p>
        )}
        {status === null ? (
          <p className="hint">正在读取音乐状态…</p>
        ) : status.current === null ? (
          <p className="hint">现在没有播放中的歌。</p>
        ) : (
          <p className="music-current">{formatTrack(status.current)}</p>
        )}
        <h2 className="music-queue-title">队列</h2>
        {status === null || status.queue.length === 0 ? (
          <p className="hint">队列是空的。</p>
        ) : (
          <ol className="items music-queue">
            {status.queue.map((track, index) => (
              <li key={track.mid + '-' + String(index)}>
                <span className="music-index">{index + 1}</span>
                <span>{formatTrack(track)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="card">
        <h2>收藏歌单</h2>
        <p className="hint">名字和来源都填 QQ 歌单链接时，会按那份歌单复制一份到 bot 自己的存储；来源留空就是空歌单，之后一首首加。</p>
        <div className="row music-form">
          <label className="field">
            <span>歌单名字</span>
            <input value={playlistName} disabled={busy !== ''} onChange={(e) => setPlaylistName(e.target.value)} />
          </label>
          <label className="field">
            <span>来源（可选）</span>
            <input
              value={playlistSource}
              disabled={busy !== ''}
              placeholder="QQ 歌单链接 / ID"
              onChange={(e) => setPlaylistSource(e.target.value)}
            />
          </label>
        </div>
        <div className="actions music-actions">
          <button type="button" className="primary" disabled={busy !== ''} onClick={() => void handleCreatePlaylist()}>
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
                    disabled={disabled}
                    onClick={() => void act(() => musicPlayPlaylist(playlist.id))}
                  >
                    播放
                  </button>
                  <button
                    type="button"
                    className="small danger"
                    disabled={busy !== ''}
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
                      disabled={busy !== ''}
                      placeholder="歌名，或「歌手 歌名」"
                      onChange={(e) => setSongDrafts((previous) => ({ ...previous, [playlist.id]: e.target.value }))}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost music-add-song"
                    disabled={busy !== ''}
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

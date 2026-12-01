/// <reference types="node" />
/**
 * bot 自己的收藏歌单：落库（迁移 0051），不再是一个 JSON 文件。
 *
 * 以前是 `dirname(DB_PATH)/music-playlists.json`：两个进程同时写，后写的会把整份收藏覆盖成自己的内存快照，
 * 硬停还可能读到半份。现在每次读写都过库，剩下的只是「旧文件导一次」——见 importLegacy。
 */
import { readFile, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

import type { SqlDatabase, SqlStatement } from '../../core/db/sql';
import type { MusicPlaylistSummary } from '../../core/music/port';
import type { Song } from './qq-music';

export interface StoredPlaylist {
  id: string;
  name: string;
  createdAt: string;
  songs: Song[];
}

interface PlaylistRow {
  id: string;
  name: string;
  created_at: string;
}

interface SongRow {
  mid: string;
  media_mid: string;
  name: string;
  singers: string;
  duration_sec: number;
  vip: number;
}

/** 名字的去重口径：去空白 + 小写，与旧 JSON 版「同名歌单」的判定逐字相同 */
function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed');
}

function songFromRow(row: SongRow): Song {
  let singers: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.singers);
    if (Array.isArray(parsed)) singers = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // 坏行只丢歌手名，不让整份歌单打不开
  }
  return {
    mid: row.mid,
    mediaMid: row.media_mid,
    name: row.name,
    singers,
    durationSec: Number(row.duration_sec),
    vip: row.vip === 1,
  };
}

/** 旧 JSON 里只认 id / name / songs 都在的条目，缺一个就整条跳过（宁可少导，不要导坏） */
function readLegacyPlaylist(value: unknown): StoredPlaylist | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Partial<StoredPlaylist>;
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || !Array.isArray(row.songs)) return null;
  const songs = row.songs.filter(
    (song): song is Song => typeof song === 'object' && song !== null && typeof (song as Song).mid === 'string',
  );
  return {
    id: row.id,
    name: row.name,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : new Date().toISOString(),
    songs,
  };
}

export class PlaylistStore {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.#db = db;
  }

  async list(): Promise<MusicPlaylistSummary[]> {
    const result = await this.#db
      .prepare(
        'SELECT p.id AS id, p.name AS name, p.created_at AS created_at, COUNT(s.position) AS song_count ' +
          'FROM music_playlists p LEFT JOIN music_playlist_songs s ON s.playlist_id = p.id ' +
          'GROUP BY p.id, p.name, p.created_at ORDER BY p.created_at, p.id',
      )
      .all<{ id: string; name: string; created_at: string; song_count: number }>();
    return result.results.map((row) => ({
      id: row.id,
      name: row.name,
      count: Number(row.song_count ?? 0),
      createdAt: row.created_at,
    }));
  }

  async find(ref: string): Promise<StoredPlaylist | null> {
    const key = ref.trim();
    if (key === '') return null;
    const row = await this.#db
      .prepare('SELECT id, name, created_at FROM music_playlists WHERE id = ? OR name_key = ? LIMIT 1')
      .bind(key, nameKey(key))
      .first<PlaylistRow>();
    return row === null ? null : this.#hydrate(row);
  }

  async create(name: string, songs: Song[]): Promise<StoredPlaylist> {
    const clean = name.trim().slice(0, 60);
    if (clean === '') throw new Error('歌单需要一个名字。');
    const existing = await this.#db
      .prepare('SELECT id FROM music_playlists WHERE name_key = ? LIMIT 1')
      .bind(nameKey(clean))
      .first<{ id: string }>();
    if (existing !== null) throw new Error('已经有同名歌单了。');

    // 一份 QQ 歌单里可能同一首歌出现两次：(playlist_id, mid) 唯一索引挡着，这里按 mid 先去一遍
    const unique: Song[] = [];
    for (const song of songs) {
      if (!unique.some((item) => item.mid === song.mid)) unique.push(song);
    }

    const id = 'pl_' + Date.now().toString(36) + randomBytes(3).toString('hex');
    const createdAt = new Date().toISOString();
    const statements: SqlStatement[] = [
      this.#db
        .prepare('INSERT INTO music_playlists (id, name, name_key, created_at) VALUES (?, ?, ?, ?)')
        .bind(id, clean, nameKey(clean), createdAt),
    ];
    for (const [index, song] of unique.entries()) statements.push(this.#songInsert(id, index, song));
    try {
      await this.#db.batch(statements);
    } catch (error) {
      if (isUniqueViolation(error)) throw new Error('已经有同名歌单了。');
      throw error;
    }
    return { id, name: clean, createdAt, songs: unique };
  }

  async addSong(playlistId: string, song: Song): Promise<StoredPlaylist> {
    const playlist = await this.#require(playlistId);
    if (playlist.songs.some((item) => item.mid === song.mid)) throw new Error('歌单里已经有这首歌了。');
    const next = await this.#db
      .prepare('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM music_playlist_songs WHERE playlist_id = ?')
      .bind(playlistId)
      .first<{ next: number }>();
    try {
      await this.#songInsert(playlistId, Number(next?.next ?? 0), song).run();
    } catch (error) {
      if (isUniqueViolation(error)) throw new Error('歌单里已经有这首歌了。');
      throw error;
    }
    return this.#require(playlistId);
  }

  async removeSong(playlistId: string, index: number): Promise<StoredPlaylist> {
    const playlist = await this.#require(playlistId);
    if (!Number.isInteger(index) || index < 0 || index >= playlist.songs.length) {
      throw new Error('这首歌不在歌单里。');
    }
    // 下标才是对外契约：删掉中间一行，后面的整体往前挪一格
    await this.#db.batch([
      this.#db.prepare('DELETE FROM music_playlist_songs WHERE playlist_id = ? AND position = ?').bind(playlistId, index),
      this.#db
        .prepare('UPDATE music_playlist_songs SET position = position - 1 WHERE playlist_id = ? AND position > ?')
        .bind(playlistId, index),
    ]);
    return this.#require(playlistId);
  }

  async remove(playlistId: string): Promise<void> {
    const row = await this.#db
      .prepare('SELECT id FROM music_playlists WHERE id = ? LIMIT 1')
      .bind(playlistId)
      .first<{ id: string }>();
    if (row === null) throw new Error('找不到这个歌单。');
    await this.#db.batch([
      this.#db.prepare('DELETE FROM music_playlist_songs WHERE playlist_id = ?').bind(playlistId),
      this.#db.prepare('DELETE FROM music_playlists WHERE id = ?').bind(playlistId),
    ]);
  }

  /**
   * 一次性把旧的 music-playlists.json 导进库：解析成功就把文件改名成 `.imported` 留档，
   * 之后启动不再找它。同 id 或同名的歌单跳过，所以中途崩了直接重跑即可。
   *
   * 返回真正导进去的份数（0 表示没有旧文件 / 已经导过 / 全都撞名跳过了）。
   */
  async importLegacy(filePath: string): Promise<number> {
    let text: string;
    try {
      text = await readFile(filePath, 'utf8');
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== 'ENOENT') {
        console.warn('[music] 读取旧收藏歌单失败，跳过导入：' + (error instanceof Error ? error.message : String(error)));
      }
      return 0;
    }

    let candidates: unknown[] = [];
    try {
      const parsed = JSON.parse(text) as { playlists?: unknown };
      candidates = Array.isArray(parsed.playlists) ? parsed.playlists : [];
    } catch (error) {
      // 解析不了就别改名：文件是唯一副本，留给人去看
      console.warn('[music] 旧收藏歌单不是合法 JSON，保持原样不导入：' + (error instanceof Error ? error.message : String(error)));
      return 0;
    }

    let imported = 0;
    for (const value of candidates) {
      const playlist = readLegacyPlaylist(value);
      if (playlist === null) continue;
      const clash = await this.#db
        .prepare('SELECT id FROM music_playlists WHERE id = ? OR name_key = ? LIMIT 1')
        .bind(playlist.id, nameKey(playlist.name))
        .first<{ id: string }>();
      if (clash !== null) continue;
      const statements: SqlStatement[] = [
        this.#db
          .prepare('INSERT INTO music_playlists (id, name, name_key, created_at) VALUES (?, ?, ?, ?)')
          .bind(playlist.id, playlist.name.trim(), nameKey(playlist.name), playlist.createdAt),
      ];
      for (const [index, song] of playlist.songs.entries()) statements.push(this.#songInsert(playlist.id, index, song));
      try {
        await this.#db.batch(statements);
        imported += 1;
      } catch (error) {
        console.warn('[music] 旧歌单「' + playlist.name + '」导入失败，跳过：' + (error instanceof Error ? error.message : String(error)));
      }
    }

    try {
      await rename(filePath, filePath + '.imported');
    } catch (error) {
      console.warn('[music] 旧收藏歌单改名失败（下次启动会再检查一遍，撞名的已跳过）：' + (error instanceof Error ? error.message : String(error)));
    }
    return imported;
  }

  async #require(playlistId: string): Promise<StoredPlaylist> {
    const row = await this.#db
      .prepare('SELECT id, name, created_at FROM music_playlists WHERE id = ? LIMIT 1')
      .bind(playlistId)
      .first<PlaylistRow>();
    if (row === null) throw new Error('找不到这个歌单。');
    return this.#hydrate(row);
  }

  async #hydrate(row: PlaylistRow): Promise<StoredPlaylist> {
    const songs = await this.#db
      .prepare(
        'SELECT mid, media_mid, name, singers, duration_sec, vip FROM music_playlist_songs ' +
          'WHERE playlist_id = ? ORDER BY position',
      )
      .bind(row.id)
      .all<SongRow>();
    return { id: row.id, name: row.name, createdAt: row.created_at, songs: songs.results.map(songFromRow) };
  }

  #songInsert(playlistId: string, position: number, song: Song): SqlStatement {
    return this.#db
      .prepare(
        'INSERT INTO music_playlist_songs (playlist_id, position, mid, media_mid, name, singers, duration_sec, vip) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        playlistId,
        position,
        song.mid,
        song.mediaMid,
        song.name,
        JSON.stringify(song.singers),
        Math.max(0, Math.round(song.durationSec)),
        song.vip ? 1 : 0,
      );
  }
}

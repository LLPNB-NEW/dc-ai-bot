/// <reference types="node" />
/**
 * bot 自己的收藏歌单：单实例进程，一个 JSON 文件就够，不引入迁移。
 *
 * 写入串行化并先写临时文件再 rename：后台点「加歌」和模型点歌可能同时发生，
 * 半个 JSON 文件会让下次启动把整份收藏当作空。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

import type { MusicPlaylistSummary } from '../../core/music/port';
import type { Song } from './qq-music';

export interface StoredPlaylist {
  id: string;
  name: string;
  createdAt: string;
  songs: Song[];
}

interface PlaylistFile {
  version: 1;
  playlists: StoredPlaylist[];
}

export class PlaylistStore {
  readonly #filePath: string;
  #playlists: StoredPlaylist[] | null = null;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async list(): Promise<MusicPlaylistSummary[]> {
    const playlists = await this.#load();
    return playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      count: playlist.songs.length,
      createdAt: playlist.createdAt,
    }));
  }

  async find(ref: string): Promise<StoredPlaylist | null> {
    const key = ref.trim();
    if (key === '') return null;
    const lower = key.toLowerCase();
    const playlists = await this.#load();
    return playlists.find((playlist) => playlist.id === key || playlist.name.trim().toLowerCase() === lower) ?? null;
  }

  async create(name: string, songs: Song[]): Promise<StoredPlaylist> {
    const clean = name.trim().slice(0, 60);
    if (clean === '') throw new Error('歌单需要一个名字。');
    const playlists = await this.#load();
    if (playlists.some((playlist) => playlist.name.trim().toLowerCase() === clean.toLowerCase())) {
      throw new Error('已经有同名歌单了。');
    }
    const playlist: StoredPlaylist = {
      id: 'pl_' + Date.now().toString(36) + randomBytes(3).toString('hex'),
      name: clean,
      createdAt: new Date().toISOString(),
      songs: songs.slice(),
    };
    playlists.push(playlist);
    await this.#persist();
    return playlist;
  }

  async addSong(playlistId: string, song: Song): Promise<StoredPlaylist> {
    const playlist = await this.#require(playlistId);
    if (playlist.songs.some((item) => item.mid === song.mid)) {
      throw new Error('歌单里已经有这首歌了。');
    }
    playlist.songs.push(song);
    await this.#persist();
    return playlist;
  }

  async removeSong(playlistId: string, index: number): Promise<StoredPlaylist> {
    const playlist = await this.#require(playlistId);
    if (!Number.isInteger(index) || index < 0 || index >= playlist.songs.length) {
      throw new Error('这首歌不在歌单里。');
    }
    playlist.songs.splice(index, 1);
    await this.#persist();
    return playlist;
  }

  async remove(playlistId: string): Promise<void> {
    const playlists = await this.#load();
    const index = playlists.findIndex((playlist) => playlist.id === playlistId);
    if (index < 0) throw new Error('找不到这个歌单。');
    playlists.splice(index, 1);
    await this.#persist();
  }

  async #require(playlistId: string): Promise<StoredPlaylist> {
    const playlists = await this.#load();
    const playlist = playlists.find((item) => item.id === playlistId);
    if (playlist === undefined) throw new Error('找不到这个歌单。');
    return playlist;
  }

  async #load(): Promise<StoredPlaylist[]> {
    if (this.#playlists !== null) return this.#playlists;
    try {
      const text = await readFile(this.#filePath, 'utf8');
      const parsed = JSON.parse(text) as Partial<PlaylistFile>;
      const playlists = Array.isArray(parsed.playlists) ? parsed.playlists : [];
      this.#playlists = playlists.filter(
        (playlist): playlist is StoredPlaylist =>
          typeof playlist === 'object' &&
          playlist !== null &&
          typeof playlist.id === 'string' &&
          typeof playlist.name === 'string' &&
          Array.isArray(playlist.songs),
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== 'ENOENT') {
        console.warn('[music] 读取收藏歌单失败，按空歌单继续：', error);
      }
      this.#playlists = [];
    }
    return this.#playlists;
  }

  #persist(): Promise<void> {
    this.#writeChain = this.#writeChain.then(async () => {
      const payload: PlaylistFile = { version: 1, playlists: this.#playlists ?? [] };
      await mkdir(dirname(this.#filePath), { recursive: true });
      const temp = this.#filePath + '.tmp-' + String(process.pid);
      await writeFile(temp, JSON.stringify(payload, null, 2), 'utf8');
      await rename(temp, this.#filePath);
    });
    return this.#writeChain;
  }
}

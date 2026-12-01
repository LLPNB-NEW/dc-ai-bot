/// <reference types="node" />
/**
 * 房间配置持久化：每个服务器一间，各自记着随机/循环与默认语音频道，重启后继续沿用。
 * 与收藏歌单同目录，单实例部署，不需要数据库迁移。
 *
 * 旧文件是扁平的一份 { shuffle, repeat }（只有一个服务器时）：
 * 读到时放进 legacy，由服务在首次启用那个服务器时用一次，之后写成 rooms 形状。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { MusicRepeatMode } from '../../core/music/port';

export interface MusicRoomSettings {
  shuffle: boolean;
  repeat: MusicRepeatMode;
  /** 这间的默认语音频道；空串表示还没选，进房时必须临时指定。 */
  channelId: string;
}

export interface MusicSettingsSnapshot {
  /** 键是服务器 ID；出现在这里就是「已启用」。 */
  rooms: Record<string, MusicRoomSettings>;
  /** 旧扁平文件留下的播放模式，升级后第一次启用 env 里那个服务器时用。 */
  legacy?: { shuffle: boolean; repeat: MusicRepeatMode };
  /** 这份文件是否已按新形状写过：true 之后就不再拿 env 里的服务器补默认房间。 */
  seeded: boolean;
}

export const DEFAULT_MUSIC_ROOM_SETTINGS: MusicRoomSettings = {
  shuffle: false,
  repeat: 'off',
  channelId: '',
};

/** 只认三个合法值；坏值按 off 处理，避免旧文件把播放卡死。 */
export function normalizeRepeatMode(value: unknown): MusicRepeatMode {
  return value === 'one' || value === 'all' ? value : 'off';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRoom(value: unknown): MusicRoomSettings {
  if (!isRecord(value)) return { ...DEFAULT_MUSIC_ROOM_SETTINGS };
  return {
    shuffle: value.shuffle === true,
    repeat: normalizeRepeatMode(value.repeat),
    channelId: typeof value.channelId === 'string' ? value.channelId.trim() : '',
  };
}

export class MusicSettingsStore {
  readonly #filePath: string;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async load(): Promise<MusicSettingsSnapshot> {
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return { rooms: {}, seeded: false };
      if (isRecord(parsed.rooms)) {
        const rooms: Record<string, MusicRoomSettings> = {};
        for (const [guildId, room] of Object.entries(parsed.rooms)) {
          const id = guildId.trim();
          if (id === '') continue;
          rooms[id] = normalizeRoom(room);
        }
        return { rooms, seeded: parsed.seeded === true };
      }
      // 旧扁平形状：只有一个服务器，谁用这份默认值由服务决定
      return {
        rooms: {},
        seeded: false,
        legacy: { shuffle: parsed.shuffle === true, repeat: normalizeRepeatMode(parsed.repeat) },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[music] 读取房间配置失败：' + errorMessage(error));
      }
      return { rooms: {}, seeded: false };
    }
  }

  async save(settings: MusicSettingsSnapshot): Promise<void> {
    const rooms: Record<string, MusicRoomSettings> = {};
    for (const [guildId, room] of Object.entries(settings.rooms)) {
      rooms[guildId] = {
        shuffle: room.shuffle === true,
        repeat: normalizeRepeatMode(room.repeat),
        channelId: room.channelId.trim(),
      };
    }
    const payload =
      JSON.stringify({ version: 2, seeded: true, rooms, updatedAt: new Date().toISOString() }, null, 2) + '\n';
    const run = this.#writeChain.then(async () => {
      await mkdir(dirname(this.#filePath), { recursive: true });
      const temp = this.#filePath + '.tmp';
      await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, this.#filePath);
    });
    // 一次写失败不能把后续保存全部堵死。
    this.#writeChain = run.catch(() => undefined);
    return run;
  }
}

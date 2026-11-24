/// <reference types="node" />
/**
 * 播放模式持久化：随机 / 循环是房间级设置，重启后继续沿用。
 * 与收藏歌单同目录，单实例部署，不需要数据库迁移。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { MusicRepeatMode } from '../../core/music/port';

export interface MusicSettings {
  shuffle: boolean;
  repeat: MusicRepeatMode;
}

export const DEFAULT_MUSIC_SETTINGS: MusicSettings = { shuffle: false, repeat: 'off' };

/** 只认三个合法值；坏值按 off 处理，避免旧文件把播放卡死。 */
export function normalizeRepeatMode(value: unknown): MusicRepeatMode {
  return value === 'one' || value === 'all' ? value : 'off';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class MusicSettingsStore {
  readonly #filePath: string;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async load(): Promise<MusicSettings> {
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ...DEFAULT_MUSIC_SETTINGS };
      }
      const record = parsed as Record<string, unknown>;
      return {
        shuffle: record.shuffle === true,
        repeat: normalizeRepeatMode(record.repeat),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[music] 读取播放模式失败：' + errorMessage(error));
      }
      return { ...DEFAULT_MUSIC_SETTINGS };
    }
  }

  async save(settings: MusicSettings): Promise<void> {
    const payload = JSON.stringify(
      {
        shuffle: settings.shuffle === true,
        repeat: normalizeRepeatMode(settings.repeat),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n';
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

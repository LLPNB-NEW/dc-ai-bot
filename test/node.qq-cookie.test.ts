import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadQqCookie, saveQqCookie } from '../src/node/music/qq-cookie';

let directory = '';

afterEach(async () => {
  if (directory !== '') await rm(directory, { recursive: true, force: true });
  directory = '';
});

describe('QQ 音乐 Cookie 文件', () => {
  it('保存后可以重新读取，空 Cookie 拒绝写入', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dc-qq-cookie-'));
    const path = join(directory, 'qq-music-cookie.json');
    expect(await loadQqCookie(path)).toBeNull();

    await saveQqCookie(path, 'uin=123456; qm_keyst=KEY');
    const loaded = await loadQqCookie(path);
    expect(loaded?.cookie).toBe('uin=123456; qm_keyst=KEY');
    expect(typeof loaded?.updatedAt).toBe('string');

    const raw = JSON.parse(await readFile(path, 'utf8')) as { cookie?: string };
    expect(raw.cookie).toBe('uin=123456; qm_keyst=KEY');

    await expect(saveQqCookie(path, '   ')).rejects.toThrow();
  });

  it('文件损坏时当作未登录，不抛到启动流程', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dc-qq-cookie-'));
    const path = join(directory, 'qq-music-cookie.json');
    await saveQqCookie(path, 'uin=123456; qm_keyst=KEY');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, '{not json', 'utf8');
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      expect(await loadQqCookie(path)).toBeNull();
    } finally {
      console.warn = warn;
    }
  });
});

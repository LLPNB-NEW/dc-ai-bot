/**
 * QQ 音乐 Cookie 的落盘：扫码登录成功后写这里，启动时优先读它，读不到再回退环境变量。
 * 文件和临时文件都按 600 写入；Cookie 不进日志、不返回浏览器。
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const FILE_MODE = 0o600;

export interface StoredQqCookie {
  cookie: string;
  updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function loadQqCookie(path: string): Promise<StoredQqCookie | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[music] 读取 QQ 音乐 Cookie 文件失败：' + (error instanceof Error ? error.message : String(error)));
    }
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.cookie === 'string' && parsed.cookie.trim() !== '') {
      return {
        cookie: parsed.cookie.trim(),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    }
  } catch {
    // 落到下面的格式错误提示
  }
  console.warn('[music] QQ 音乐 Cookie 文件格式不对，已忽略：' + path);
  return null;
}

export async function saveQqCookie(path: string, cookie: string): Promise<void> {
  const trimmed = cookie.trim();
  if (trimmed === '') throw new Error('空的 QQ 音乐 Cookie，不保存。');
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.tmp-' + String(process.pid) + '-' + String(Date.now());
  try {
    await writeFile(
      temp,
      JSON.stringify({ cookie: trimmed, updatedAt: new Date().toISOString() }, null, 2) + '\n',
      { mode: FILE_MODE },
    );
    try {
      await chmod(temp, FILE_MODE);
    } catch {
      // Windows 上 chmod 可能不生效，文件仍会写成功
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

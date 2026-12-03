/// <reference types="node" />
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqlDatabase } from '../src/core/db/sql';
import type { KeyRepository, ReactionModelStore } from '../src/core/ports';
import type { LlmProvider, ProviderId } from '../src/core/types';
import { runMigrations } from '../src/node/db/migrate';
import { createSqliteDatabase } from '../src/node/db/sqlite';
import { createStickerService, type StickerService } from '../src/node/stickers/service';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const GUILD = 'guild-1';
const USER = 'user-1';
const CHANNEL = 'channel-1';
const MESSAGE = 'message-1';
const API = 'https://discord.test';
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

let dir = '';
let db: SqlDatabase;
let seq = 0;
let admin: boolean;
let messageStatus: number;
let messagePayload: Record<string, unknown>;
let emojis: unknown[];
let modelLookups: number;

type Handler = (url: URL) => Response | null;

function stubFetch(handler: Handler): typeof fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const response = handler(new URL(raw));
    if (response === null) throw new Error('unexpected fetch ' + raw);
    return response;
  }) as unknown as typeof fetch;
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function image(bytes: number[], mediaType: string): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-type': mediaType, 'content-length': String(bytes.length) },
  });
}

function handler(url: URL): Response | null {
  const path = url.pathname;
  if (path === '/guilds/' + GUILD + '/members/' + USER) return json({ roles: admin ? ['role-admin'] : [] });
  if (path === '/guilds/' + GUILD + '/roles') {
    return json(admin ? [{ id: 'role-admin', permissions: String(1n << 5n) }] : []);
  }
  if (path === '/channels/' + CHANNEL + '/messages/' + MESSAGE) {
    if (messageStatus !== 200) return new Response('', { status: messageStatus });
    return json(messagePayload);
  }
  if (path === '/guilds/' + GUILD + '/emojis') return json(emojis);
  if (url.host === 'cdn.discordapp.com' && path.startsWith('/emojis/')) {
    // 每个表情 id 给不同字节，否则库里按哈希去重会把第二个当成同一张图
    const tail = Array.from(path, (ch) => ch.charCodeAt(0) % 256);
    return path.endsWith('.gif')
      ? image([...GIF, ...tail], 'image/gif')
      : image([...PNG, ...tail], 'image/png');
  }
  if (url.host === 'cdn.discordapp.com' && path.endsWith('.png')) return image(PNG, 'image/png');
  if (url.host === 'media.discordapp.net' && path.endsWith('.gif')) return image(GIF, 'image/gif');
  return null;
}

function source(overrides: Partial<{ replyMessageId: string; messageId: string; channelId: string }> = {}) {
  return {
    userId: USER,
    userName: '阿天',
    channelId: CHANNEL,
    replyMessageId: MESSAGE,
    messageId: 'trigger-1',
    ...overrides,
  };
}

interface ServiceOptions {
  /** 配了就走识图命名；不配时 nameWithVision 直接返回空表，名字回落表情名 */
  reactionModel?: { provider: ProviderId; model: string };
  /** 识图模型这一批的输出原文 */
  reply?: string;
}

async function makeService(options: ServiceOptions = {}): Promise<StickerService> {
  const reactionModel = options.reactionModel;
  return createStickerService({
    db,
    botToken: 'bot-token',
    fetch: stubFetch(handler),
    apiBase: API,
    reactionModels: {
      get: async () => {
        modelLookups += 1;
        if (reactionModel === undefined) return null;
        return { enabled: true, provider: reactionModel.provider, model: reactionModel.model };
      },
    } as unknown as ReactionModelStore,
    keys: {
      listEnabled: async () => {
        if (reactionModel === undefined) return [];
        return [
          {
            id: 'key-1',
            provider: reactionModel.provider,
            label: '测试',
            apiKey: 'test-key',
            models: [reactionModel.model],
          },
        ];
      },
    } as unknown as KeyRepository,
    providers: {
      test: {
        chat: async () => ({ text: options.reply ?? '' }),
      },
    } as unknown as Record<ProviderId, LlmProvider>,
    now: () => new Date('2026-12-03T00:00:00.000Z'),
    id: () => 'stk-' + String((seq += 1)),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dc-stickers-'));
  const dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  db = createSqliteDatabase(dbPath);
  seq = 0;
  admin = true;
  messageStatus = 200;
  emojis = [];
  modelLookups = 0;
  messagePayload = {
    content: '',
    attachments: [
      {
        url: 'https://cdn.discordapp.com/attachments/1/2/cat.png',
        content_type: 'image/png',
        filename: 'cat.png',
      },
    ],
  };
});

afterEach(async () => {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // SqlDatabase 没有 close()，Windows 上删不掉就留给系统临时目录
  }
});

describe('§105 表情库：抓取与贴图', () => {
  it('管理员回复一张图就能入库：名字按文件名兜底，字节与哈希都落库', async () => {
    const stickers = await makeService();
    const outcome = await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain('抓到 1 张：cat');

    const list = await stickers.list(GUILD);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'cat',
      sourceKind: 'attachment',
      mediaType: 'image/png',
      bytes: PNG.length,
      createdBy: '阿天',
      sentCount: 0,
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    expect(list[0].sha256).toMatch(/^[0-9a-f]{64}$/);

    const read = await stickers.read(GUILD, list[0].id);
    expect(read).not.toBeNull();
    expect(Array.from(read?.data ?? [])).toEqual(PNG);

    // 同一张图再抓一次：按哈希去重，不算新抓取
    const again = await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(again.ok).toBe(false);
    expect(again.message).toContain('已经在库里');
    expect(await stickers.list(GUILD)).toHaveLength(1);
  });

  it('贴图按名字取图并记账，清单描述只报名字与数量', async () => {
    const stickers = await makeService();
    await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(await stickers.describe(GUILD)).toBe('库里 1 张：cat');

    const sent = await stickers.execute(GUILD, { action: 'send', query: ' cat ' }, source());
    expect(sent.ok).toBe(true);
    expect(sent.message).toBe('贴了「cat」。');
    expect(sent.image?.mime).toBe('image/png');
    expect(sent.image?.prompt).toBe('库表情：cat');
    expect(Array.from(sent.image?.data ?? [])).toEqual(PNG);
    expect((await stickers.list(GUILD))[0].sentCount).toBe(1);

    const missing = await stickers.execute(GUILD, { action: 'send', query: 'nope' }, source());
    expect(missing).toEqual({ ok: false, message: '库里没有叫「nope」的表情。' });
  });

  it('没点名就随机贴一张，库里空时说清楚', async () => {
    const stickers = await makeService();
    expect(await stickers.execute(GUILD, { action: 'send' }, source())).toEqual({
      ok: false,
      message: '库里还没有表情，管理员可以先回复一张图说「抓表情」。',
    });

    await stickers.execute(GUILD, { action: 'grab' }, source());
    const sent = await stickers.execute(GUILD, { action: 'send' }, source());
    expect(sent.ok).toBe(true);
    expect(sent.message).toBe('贴了「cat」。');
    expect(sent.image?.mime).toBe('image/png');
    expect(Array.from(sent.image?.data ?? [])).toEqual(PNG);
  });

  it('非管理员不能往库里加；消息没了与没有图各自说清楚', async () => {
    const stickers = await makeService();
    admin = false;
    expect(await stickers.execute(GUILD, { action: 'grab' }, source())).toEqual({
      ok: false,
      message: '只有服务器管理员能往表情库里加东西。',
    });
    expect(await stickers.list(GUILD)).toHaveLength(0);

    admin = true;
    messageStatus = 404;
    expect(await stickers.execute(GUILD, { action: 'grab' }, source())).toEqual({
      ok: false,
      message: '读不到那条消息，可能已经删了。',
    });

    messageStatus = 200;
    messagePayload = { content: '只有文字' };
    expect(await stickers.execute(GUILD, { action: 'grab' }, source())).toEqual({
      ok: false,
      message: '这条消息里没有能抓的图、贴图或表情链接。',
    });
  });

  it('贴图（GIF）能抓，内网链接被 SSRF 白名单挡在下载之前', async () => {
    const stickers = await makeService();
    messagePayload = {
      content: 'http://127.0.0.1/secret.png',
      sticker_items: [{ id: '9001', name: 'dance', format_type: 4 }],
    };
    const outcome = await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain('dance');
    // 内网链接既没进库，也被说成「下载不了」，并非静默丢弃
    expect(outcome.message).toContain('下载不了或不是图片');
    const list = await stickers.list(GUILD);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'dance',
      sourceKind: 'sticker',
      sourceUrl: 'https://media.discordapp.net/stickers/9001.gif',
      mediaType: 'image/gif',
    });

    // 只有内网链接这一张时，整次抓取失败并给出原因
    messagePayload = { content: 'http://127.0.0.1/secret.png' };
    const onlyInternal = await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(onlyInternal.ok).toBe(false);
    expect(onlyInternal.message).toContain('这次没有抓到新的图');
  });
});

describe('§105 表情库：批量导入', () => {
  it('一批链接直接入库：名字按文件名兜底，重复与取不到的分别报原因', async () => {
    const stickers = await makeService();
    const result = await stickers.importUrls(
      GUILD,
      [
        'https://cdn.discordapp.com/attachments/1/2/cat.png',
        'https://media.discordapp.net/stickers/9001.gif',
        'http://127.0.0.1/secret.png',
      ],
      '后台导入',
    );
    expect(result.imported.map((item) => item.name)).toEqual(['cat', '9001']);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toBe('下载不了或不是图片');
    expect(result).toMatchObject({ full: false, remaining: 0, total: 2 });

    const list = await stickers.list(GUILD);
    expect(list.map((entry) => entry.sourceKind)).toEqual(['link', 'link']);
    // 列表顺序由 store 决定，按名字找而不是按下标配对
    const cat = list.find((entry) => entry.name === 'cat');
    expect(cat).toMatchObject({ createdBy: '后台导入', mediaType: 'image/png', bytes: PNG.length });
    expect(list.find((entry) => entry.name === '9001')).toMatchObject({ mediaType: 'image/gif' });

    // 再导同一批：按哈希去重，一张都不进库
    const again = await stickers.importUrls(
      GUILD,
      ['https://cdn.discordapp.com/attachments/1/2/cat.png', 'https://media.discordapp.net/stickers/9001.gif'],
      '后台导入',
    );
    expect(again.imported).toHaveLength(0);
    expect(again.skipped.map((item) => item.reason)).toEqual(['「cat」已经在库里', '「9001」已经在库里']);
  });

  it('同一批里重复的链接只算一次，超过一次上限的部分直接不试', async () => {
    const stickers = await makeService();
    const urls = ['https://cdn.discordapp.com/attachments/1/2/cat.png'];
    urls.push(urls[0]);
    for (let index = 0; index < 25; index += 1) {
      urls.push('https://cdn.discordapp.com/attachments/1/2/x' + String(index) + '.png');
    }
    const result = await stickers.importUrls(GUILD, urls, '后台导入');
    // 一次最多收 20 条：第一条入库，其余 19 条按同一张图去重
    expect(result.imported).toHaveLength(1);
    expect(result.skipped).toHaveLength(19);
    expect(result.skipped[0].reason).toBe('这一批里重复的图');
  });

  it('没有服务器 ID 直接报错，由路由翻成 400', async () => {
    const stickers = await makeService();
    await expect(
      stickers.importUrls('', ['https://cdn.discordapp.com/attachments/1/2/cat.png'], '后台导入'),
    ).rejects.toThrow('服务器 ID 不能为空。');
  });
});

describe('§108 表情库：导入本服自定义表情', () => {
  it('没配表情模型时名字回落表情名；gif 表情按动图存', async () => {
    const stickers = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: true },
    ];
    const result = await stickers.importEmojis(GUILD, 200, '表情导入');
    expect(result.imported.map((item) => item.name)).toEqual(['blobcat', 'wave']);
    expect(result).toMatchObject({ full: false, remaining: 0, total: 2 });
    // 表情导入也走识图（sticker-library-4）：模型没配时照样问一次，问完拿不到名字才回落
    expect(modelLookups).toBeGreaterThan(0);

    const list = await stickers.list(GUILD);
    const blobcat = list.find((entry) => entry.name === 'blobcat');
    expect(blobcat).toMatchObject({
      sourceKind: 'emoji',
      sourceUrl: 'https://cdn.discordapp.com/emojis/123456789012345678.png',
      mediaType: 'image/png',
      createdBy: '表情导入',
    });
    expect(list.find((entry) => entry.name === 'wave')).toMatchObject({
      sourceKind: 'emoji',
      sourceUrl: 'https://cdn.discordapp.com/emojis/223456789012345678.gif',
      mediaType: 'image/gif',
    });
  });

  it('配了表情模型就用识图起的名字', async () => {
    const stickers = await makeService({
      reactionModel: { provider: 'test' as ProviderId, model: 'vision-1' },
      reply: '0 = 眯眼猫\n1 = 挥手',
    });
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: true },
    ];
    const result = await stickers.importEmojis(GUILD, 200, '表情导入');
    expect(result.imported.map((item) => item.name)).toEqual(['眯眼猫', '挥手']);
    expect(modelLookups).toBe(1);
    expect((await stickers.list(GUILD)).map((entry) => entry.sourceKind)).toEqual(['emoji', 'emoji']);
  });

  it('数量按请求截断、同一个表情只算一次，超过上限按默认值收', async () => {
    const stickers = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'a', animated: false },
      { id: '123456789012345678', name: 'a-again', animated: false },
      { id: '223456789012345678', name: 'b', animated: false },
      { id: '323456789012345678', name: 'c', animated: false },
    ];
    const two = await stickers.importEmojis(GUILD, 2, '表情导入');
    expect(two.imported.map((item) => item.name)).toEqual(['a', 'b']);

    // 再导一次：前两张已在库，第三张补进来
    const rest = await stickers.importEmojis(GUILD, Number.NaN, '表情导入');
    expect(rest.imported.map((item) => item.name)).toEqual(['c']);
    expect(rest.skipped.map((item) => item.reason)).toEqual(['「a」已经在库里', '「b」已经在库里']);
    expect(await stickers.list(GUILD)).toHaveLength(3);
  });

  it('名字撞车自动补号，没有服务器 ID 直接报错', async () => {
    const stickers = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'cat', animated: false },
      { id: '223456789012345678', name: 'cat', animated: false },
    ];
    const result = await stickers.importEmojis(GUILD, 200, '表情导入');
    expect(result.imported.map((item) => item.name)).toEqual(['cat', 'cat 2']);
    await expect(stickers.importEmojis('', 10, '表情导入')).rejects.toThrow('服务器 ID 不能为空。');
  });
});

describe('§109 表情库：已有表情重新识图', () => {
  it('给早期用表情原名入库的那批补上描述性名字，备注与来源不动', async () => {
    const plain = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: true },
    ];
    const imported = await plain.importEmojis(GUILD, 200, '表情导入');
    expect(imported.imported.map((item) => item.name)).toEqual(['blobcat', 'wave']);
    // 手动写过备注的那张，重新识图之后备注必须还在
    await plain.rename(GUILD, imported.imported[0].id, { name: 'blobcat', description: '会眨眼的猫' });

    const vision = await makeService({
      reactionModel: { provider: 'test' as ProviderId, model: 'vision-1' },
      reply: '0 = 眯眼猫\n1 = 挥手',
    });
    const result = await vision.recognize(GUILD, '', 0);
    expect(result).toEqual({ total: 2, processed: 2, renamed: 2, kept: 0, usedModel: true, nextCursor: '' });

    // 列表按入库时间倒序、同时间按名字，这里只关心名字集合
    const list = await vision.list(GUILD);
    expect(list.map((entry) => entry.name).sort()).toEqual(['挥手', '眯眼猫'].sort());
    const named = list.find((entry) => entry.description === '会眨眼的猫');
    expect(named).toMatchObject({
      name: '眯眼猫',
      sourceKind: 'emoji',
      sourceUrl: 'https://cdn.discordapp.com/emojis/123456789012345678.png',
      createdBy: '表情导入',
    });
  });

  it('模型没给名字时一张也不改，回包说明没用上模型', async () => {
    const plain = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: true },
    ];
    await plain.importEmojis(GUILD, 200, '表情导入');

    const result = await plain.recognize(GUILD, '', 0);
    expect(result).toEqual({ total: 2, processed: 2, renamed: 0, kept: 2, usedModel: false, nextCursor: '' });
    expect((await plain.list(GUILD)).map((entry) => entry.name)).toEqual(['blobcat', 'wave']);
    await expect(plain.recognize('', '', 0)).rejects.toThrow('服务器 ID 不能为空。');
  });

  it('模型给的名字跟自己一样时保持原样，不会变成「名字 2」', async () => {
    const plain = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: false },
    ];
    await plain.importEmojis(GUILD, 200, '表情导入');

    // 模型把名字起得跟现在的名字一样：自己不算撞名，名字不该被补成「blobcat 2」
    const vision = await makeService({
      reactionModel: { provider: 'test' as ProviderId, model: 'vision-1' },
      reply: '0 = blobcat\n1 = wave',
    });
    const result = await vision.recognize(GUILD, '', 0);
    expect(result).toEqual({ total: 2, processed: 2, renamed: 0, kept: 2, usedModel: true, nextCursor: '' });
    expect((await vision.list(GUILD)).map((entry) => entry.name)).toEqual(['blobcat', 'wave']);
  });

  it('同一批里两张被起成同一个名字时后一张补号', async () => {
    const plain = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'blobcat', animated: false },
      { id: '223456789012345678', name: 'wave', animated: false },
    ];
    await plain.importEmojis(GUILD, 200, '表情导入');

    const vision = await makeService({
      reactionModel: { provider: 'test' as ProviderId, model: 'vision-1' },
      reply: '0 = 猫\n1 = 猫',
    });
    const result = await vision.recognize(GUILD, '', 0);
    expect(result).toEqual({ total: 2, processed: 2, renamed: 2, kept: 0, usedModel: true, nextCursor: '' });
    expect((await vision.list(GUILD)).map((entry) => entry.name)).toEqual(['猫', '猫 2']);
  });

  it('按 id 游标一页一页认，最后一页的 nextCursor 是空串', async () => {
    const plain = await makeService();
    emojis = [
      { id: '123456789012345678', name: 'e1', animated: false },
      { id: '223456789012345678', name: 'e2', animated: false },
      { id: '323456789012345678', name: 'e3', animated: false },
      { id: '423456789012345678', name: 'e4', animated: false },
      { id: '523456789012345678', name: 'e5', animated: false },
    ];
    const imported = await plain.importEmojis(GUILD, 200, '表情导入');
    expect(imported.imported).toHaveLength(5);

    const vision = await makeService({
      reactionModel: { provider: 'test' as ProviderId, model: 'vision-1' },
      reply: '0 = 甲\n1 = 乙',
    });
    const lookupsBefore = modelLookups;
    const processed: number[] = [];
    let renamed = 0;
    let cursor = '';
    for (let round = 0; round < 5; round += 1) {
      const page = await vision.recognize(GUILD, cursor, 2);
      expect(page.total).toBe(5);
      processed.push(page.processed);
      renamed += page.renamed;
      cursor = page.nextCursor;
      if (cursor === '') break;
    }
    // 5 张按每页 2 张：2 + 2 + 1，最后一页之后游标清空
    expect(processed).toEqual([2, 2, 1]);
    expect(cursor).toBe('');
    expect(renamed).toBe(5);
    // 每页单独问一次模型，不是整库塞一次（导入那一次的调用不算在内）
    expect(modelLookups - lookupsBefore).toBe(3);
    const names = (await vision.list(GUILD)).map((entry) => entry.name);
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
  });
});

describe('§110 表情库：所有服务器可用', () => {
  const GLOBAL_URL = 'https://cdn.discordapp.com/attachments/1/2/cat.png';

  it('标成全局后别的服务器能看见、能贴、能改名，收回本服后立刻消失', async () => {
    const stickers = await makeService();
    const other = 'guild-2';
    await stickers.execute(GUILD, { action: 'grab' }, source());
    const entry = (await stickers.list(GUILD))[0];
    expect(entry.isGlobal).toBe(false);
    // 没标全局时隔壁服什么都看不到
    expect(await stickers.list(other)).toHaveLength(0);

    const shared = await stickers.setGlobal(GUILD, entry.id, true);
    expect(shared.isGlobal).toBe(true);
    expect((await stickers.list(other)).map((item) => item.name)).toEqual(['cat']);

    // 隔壁服能贴出来，使用次数是同一份
    const sent = await stickers.execute(other, { action: 'send', query: 'cat' }, source());
    expect(sent.ok).toBe(true);
    expect((await stickers.list(GUILD))[0].sentCount).toBe(1);

    // 隔壁服改名，原服看到的就是新名字
    await stickers.rename(other, entry.id, { name: '咪咪', description: '' });
    expect((await stickers.list(GUILD))[0].name).toBe('咪咪');

    // 隔壁服再导同一张图：按可见性判重，不会存第二份
    const dup = await stickers.importUrls(other, [GLOBAL_URL], '后台导入');
    expect(dup.imported).toHaveLength(0);
    expect(dup.skipped[0].reason).toBe('「咪咪」已经在库里');

    // 收回本服：只留原服可见
    await stickers.setGlobal(GUILD, entry.id, false);
    expect(await stickers.list(other)).toHaveLength(0);
    expect(await stickers.list(GUILD)).toHaveLength(1);
  });

  it('导入时可以整批标成全局；额度与重新识图只算本服自己名下的行', async () => {
    const stickers = await makeService();
    const other = 'guild-2';
    const result = await stickers.importUrls(GUILD, [GLOBAL_URL], '后台导入', true);
    expect(result.imported).toHaveLength(1);
    expect((await stickers.list(GUILD))[0].isGlobal).toBe(true);

    // 隔壁服看得见，但不是它的行：额度是 0，重新识图也不会去动别人的图
    const seen = await stickers.list(other);
    expect(seen.map((item) => item.name)).toEqual(['cat']);
    expect(seen[0].isGlobal).toBe(true);
    expect(await stickers.recognize(other, '', 0)).toEqual({
      total: 0,
      processed: 0,
      renamed: 0,
      kept: 0,
      usedModel: false,
      nextCursor: '',
    });

    // 隔壁服自己也导一张：总数按自己的行算，撞名按可见范围补号
    const own = await stickers.importUrls(other, [GLOBAL_URL], '后台导入');
    expect(own.imported).toHaveLength(0);
  });

  it('描述里点出有几张全服通用；找不到与空服务器 ID 各有报错', async () => {
    const stickers = await makeService();
    await stickers.execute(GUILD, { action: 'grab' }, source());
    expect(await stickers.describe(GUILD)).toBe('库里 1 张：cat');

    const entry = (await stickers.list(GUILD))[0];
    await stickers.setGlobal(GUILD, entry.id, true);
    expect(await stickers.describe(GUILD)).toBe('库里 1 张，其中 1 张所有服务器通用：cat');

    await expect(stickers.setGlobal(GUILD, 'missing', true)).rejects.toThrow('找不到这张表情。');
    await expect(stickers.setGlobal('', entry.id, true)).rejects.toThrow('服务器 ID 不能为空。');
  });
});

describe('§111 表情库：多选批量操作', () => {
  const EMOJIS = [
    { id: '111111111111111111', name: 'a', animated: false },
    { id: '222222222222222222', name: 'b', animated: false },
    { id: '333333333333333333', name: 'c', animated: false },
  ];

  async function seed(stickers: StickerService): Promise<string[]> {
    emojis = EMOJIS;
    const result = await stickers.importEmojis(GUILD, 10, '表情导入');
    return result.imported.map((item) => item.id);
  }

  it('批量设成全服可用：隔壁服立刻看得见，缺的单独计数，收回后消失', async () => {
    const stickers = await makeService();
    const ids = await seed(stickers);
    const other = 'guild-2';

    // 重复 id 去重、库外的 id 记 missing，其余照改
    const shared = await stickers.setGlobalMany(GUILD, [...ids, 'missing-1', ids[0]], true);
    expect(shared).toEqual({ done: 3, missing: 1, failed: 0 });
    expect((await stickers.list(other)).map((entry) => entry.name).sort()).toEqual(['a', 'b', 'c']);

    const back = await stickers.setGlobalMany(GUILD, ids, false);
    expect(back).toEqual({ done: 3, missing: 0, failed: 0 });
    expect(await stickers.list(other)).toHaveLength(0);
  });

  it('批量删除：删掉的消失，再删同一批算 missing，空清单直接报错', async () => {
    const stickers = await makeService();
    const ids = await seed(stickers);

    expect(await stickers.removeMany(GUILD, [ids[0], ids[1], 'missing-1'])).toEqual({
      done: 2,
      missing: 1,
      failed: 0,
    });
    expect((await stickers.list(GUILD)).map((entry) => entry.name)).toEqual(['c']);

    expect(await stickers.removeMany(GUILD, ids)).toEqual({ done: 1, missing: 2, failed: 0 });
    await expect(stickers.removeMany(GUILD, [])).rejects.toThrow('至少要选一张表情。');
    await expect(stickers.removeMany('', ids)).rejects.toThrow('服务器 ID 不能为空。');
    await expect(stickers.setGlobalMany(GUILD, ['  ', ''], true)).rejects.toThrow('至少要选一张表情。');
  });
});

describe('§105 表情库：后台管理', () => {
  it('改名去空白并按上限裁、空名字报错、删除幂等报错', async () => {
    const stickers = await makeService();
    await stickers.execute(GUILD, { action: 'grab' }, source());
    const entry = (await stickers.list(GUILD))[0];

    const renamed = await stickers.rename(GUILD, entry.id, {
      name: '  咪咪  ',
      description: '  会眨眼的猫  ',
    });
    expect(renamed.name).toBe('咪咪');
    expect(renamed.description).toBe('会眨眼的猫');

    await expect(stickers.rename(GUILD, entry.id, { name: '   ' })).rejects.toThrow('名字不能为空。');
    await expect(stickers.rename(GUILD, 'missing', { name: 'x' })).rejects.toThrow('找不到这张表情。');

    await stickers.remove(GUILD, entry.id);
    expect(await stickers.list(GUILD)).toHaveLength(0);
    await expect(stickers.remove(GUILD, entry.id)).rejects.toThrow('找不到这张表情。');
  });
});

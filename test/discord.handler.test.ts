import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ACHIEVEMENT_CONFIG } from '../src/core/achievements/types';
import type { AchievementPort, AchievementProfile, RoleClaim } from '../src/core/achievements/types';
import type { ReactionRequest, TurnContext, TurnResult } from '../src/core/types';
import { createSecretBox } from '../src/workers/crypto/secretbox';
import { createRepositories } from '../src/workers/db/d1-repository';
import {
  createInteractionHandler,
  type Clock,
  type InteractionContext,
  type InteractionHandlerDeps,
} from '../src/workers/discord/handler';
import type { ChatRunner } from '../src/workers/discord/ports';
import { resetBotNameCache } from '../src/workers/discord/bot-name';
import { ed25519Crypto } from '../src/workers/discord/verify';

const API_BASE = 'https://discord.test/api/v10';
const APPLICATION_ID = 'app-123';
const INTERACTION_TOKEN = 'interaction-token-abc';
const GUILD_ID = 'guild-1';
const CHANNEL_ID = 'channel-1';
const OTHER_CHANNEL_ID = 'channel-2';
const ADMIN_BITS = '32';
const NO_BITS = '0';
const TIMESTAMP = '1735689600';
const MAX_CHARS = 1900;
/** 服务器频道里每条回复开头的 @ 提问者：commandPayload 的 member.user.id */
const ASKER_MENTION = '<@user-1> ';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

const MASTER_KEY = toBase64(new Uint8Array(32).fill(7));

function makeRepos() {
  return createRepositories(env.DB, createSecretBox(MASTER_KEY));
}

let publicKeyHex = '';
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await ed25519Crypto.generateKey();
  privateKey = pair.privateKey;
  publicKeyHex = toHex(await ed25519Crypto.exportRawPublicKey(pair.publicKey));
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM routes'),
    env.DB.prepare('DELETE FROM prompts'),
    env.DB.prepare('DELETE FROM prompt_segments'),
  ]);
});

interface FakeClock extends Clock {
  at(): number;
}

function createFakeClock(): FakeClock {
  let current = 0;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
    at: () => current,
  };
}

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
  at: number;
}

function createFetchRecorder(clock: FakeClock) {
  const calls: RecordedCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    calls.push({ url, method, body, at: clock.now() });
    return new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch: impl as typeof fetch, calls };
}

interface CommandOptionInput {
  name: string;
  type: number;
  value: string | boolean;
}

interface PayloadOptions {
  permissionBits?: string | null;
  channelId?: string;
  omitToken?: boolean;
}

function commandPayload(name: string, options: CommandOptionInput[], payloadOptions: PayloadOptions = {}) {
  const member: Record<string, unknown> = {
    user: { id: 'user-1', username: 'alice', global_name: 'Alice' },
  };
  if (payloadOptions.permissionBits !== null) member.permissions = payloadOptions.permissionBits ?? NO_BITS;
  const payload: Record<string, unknown> = {
    id: 'interaction-1',
    application_id: APPLICATION_ID,
    type: 2,
    token: INTERACTION_TOKEN,
    guild_id: GUILD_ID,
    channel_id: payloadOptions.channelId ?? CHANNEL_ID,
    member,
    data: { name, options },
  };
  if (payloadOptions.omitToken) delete payload.token;
  return payload;
}

function componentPayload(customId: string, values: string[] = []) {
  const payload: Record<string, unknown> = {
    id: 'interaction-component',
    application_id: APPLICATION_ID,
    type: 3,
    token: INTERACTION_TOKEN,
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    member: { user: { id: 'user-1', username: 'alice', global_name: 'Alice' }, permissions: NO_BITS },
    data: { custom_id: customId, component_type: 3 },
  };
  if (values.length > 0) (payload.data as Record<string, unknown>).values = values;
  return payload;
}

async function sign(timestamp: string, body: string): Promise<string> {
  return toHex(await ed25519Crypto.sign(privateKey, new TextEncoder().encode(timestamp + body)));
}

interface RequestOptions {
  /** 用于签名但实际不发送的 body（篡改用） */
  signedBody?: string;
  timestamp?: string;
  /** 覆盖实际发送的时间戳头（用于重放/过期校验），签名仍用 timestamp */
  headerTimestamp?: string;
  omitSignatureHeader?: boolean;
  omitTimestampHeader?: boolean;
  method?: string;
}

async function signedRequest(payload: unknown, options: RequestOptions = {}): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const timestamp = options.timestamp ?? TIMESTAMP;
  const signature = await sign(timestamp, options.signedBody ?? rawBody);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (!options.omitSignatureHeader) headers['x-signature-ed25519'] = signature;
  if (!options.omitTimestampHeader) headers['x-signature-timestamp'] = options.headerTimestamp ?? timestamp;
  return new Request('https://bot.test/discord/interactions', {
    method: options.method ?? 'POST',
    headers,
    body: rawBody,
  });
}

function createContext() {
  const pending: Promise<unknown>[] = [];
  const ctx: InteractionContext = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
  };
  return { ctx, pending };
}

/** reactions 是 TurnResult 的必填字段；斜杠路径按契约忽略它，但假返回值必须完整 */
function turnResult(text: string, reactions: ReactionRequest[] = []): TurnResult {
  return {
    text,
    model: { provider: 'openai-compat', model: 'fake-model' },
    attempts: [],
    promptScope: 'global',
    routeScope: 'global',
    reactions,
  };
}

interface ChatSpy {
  chat: ChatRunner;
  contexts: TurnContext[];
}

function createChat(
  behaviour: (
    ctx: TurnContext,
    events?: { onProgress?: (text: string) => void | Promise<void> },
  ) => Promise<TurnResult>,
): ChatSpy {
  const contexts: TurnContext[] = [];
  return {
    contexts,
    chat: {
      async run(ctx, events) {
        contexts.push(ctx);
        // 显式 await：workerd 里 async 函数直接 return 一个已 reject 的 promise 会被记成 unhandled
        return await behaviour(ctx, events);
      },
      // ChatRunner 的 §17.5 扩展：本文件只测 /chat 与命令装配，这两条保持空实现
      async summarize() {
        return null;
      },
      async getSummary() {
        return null;
      },
    },
  };
}

function makeHandler(chat: ChatRunner, clock: FakeClock = createFakeClock(), extra: Partial<InteractionHandlerDeps> = {}) {
  const recorder = createFetchRecorder(clock);
  const repos = makeRepos();
  const handler = createInteractionHandler({
    publicKeyHex,
    applicationId: APPLICATION_ID,
    botToken: 'bot-token',
    chat,
    routes: repos.routes,
    fetch: recorder.fetch,
    apiBase: API_BASE,
    clock,
    log: () => {},
    ...extra,
  });
  return { handler, recorder, clock, repos };
}

describe('验签与基础应答', () => {
  it('PING → {type:1}', async () => {
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx } = createContext();
    const response = await handler(await signedRequest({ type: 1 }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ type: 1 });
    expect(recorder.calls).toHaveLength(0);
  });

  it('签名错误 / 篡改 body / 缺头 → 401', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const payload = commandPayload('help', []);

    const cases: Request[] = [
      await signedRequest(payload, { signedBody: JSON.stringify({ type: 1 }) }),
      await signedRequest(payload, { headerTimestamp: '1735689601' }),
      await signedRequest(payload, { omitSignatureHeader: true }),
      await signedRequest(payload, { omitTimestampHeader: true }),
    ];

    for (const request of cases) {
      const { ctx } = createContext();
      const response = await handler(request, ctx);
      expect(response.status).toBe(401);
    }
  });

  it('非 POST → 405', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('x')).chat);
    const { ctx } = createContext();
    const request = new Request('https://bot.test/discord/interactions', { method: 'GET' });
    const response = await handler(request, ctx);
    expect(response.status).toBe(405);
  });
});

describe('/chat 渐进编辑', () => {
  it('defer 为 {type:5}、调用 waitUntil，并 PATCH @original', async () => {
    const spy = createChat(async (_ctx, events) => {
      await events?.onProgress?.('半句话');
      return turnResult('最终回复');
    });
    const { handler, recorder } = makeHandler(spy.chat);
    const { ctx, pending } = createContext();

    const response = await handler(
      await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '你好' }])),
      ctx,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ type: 5, data: {} });
    expect(pending).toHaveLength(1);

    await Promise.all(pending);

    expect(spy.contexts).toHaveLength(1);
    expect(spy.contexts[0].userText).toBe('你好');
    expect(spy.contexts[0].channelId).toBe(CHANNEL_ID);
    expect(spy.contexts[0].guildId).toBe(GUILD_ID);

    expect(recorder.calls.length).toBeGreaterThanOrEqual(1);
    const last = recorder.calls[recorder.calls.length - 1];
    expect(last.url).toBe(API_BASE + '/webhooks/' + APPLICATION_ID + '/' + INTERACTION_TOKEN + '/messages/@original');
    expect(last.method).toBe('PATCH');
    // 服务器频道：正文头顶一个 @ 提问者，allowed_mentions 只解析用户
    expect(last.body).toEqual({ content: ASKER_MENTION + '最终回复', allowed_mentions: { parse: ['users'] } });
  });

  it('节流 >=1200ms、总编辑 <=12 次、最后一次是全量文本', async () => {
    const clock = createFakeClock();
    const chunks = Array.from({ length: 30 }, (_, index) => '片段' + (index + 1) + '·');
    const fullText = chunks.join('');
    const spy = createChat(async (_ctx, events) => {
      let accumulated = '';
      for (const chunk of chunks) {
        accumulated += chunk;
        await events?.onProgress?.(accumulated);
        await clock.sleep(1000);
      }
      return turnResult(accumulated);
    });
    const { handler, recorder } = makeHandler(spy.chat, clock);
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '数一数' }])), ctx);
    await Promise.all(pending);

    const patches = recorder.calls.filter((call) => call.method === 'PATCH');
    expect(patches.length).toBeGreaterThan(1);
    expect(patches.length).toBeLessThanOrEqual(12);
    expect(patches[patches.length - 1].body).toEqual({
      content: ASKER_MENTION + fullText,
      allowed_mentions: { parse: ['users'] },
    });

    for (let index = 1; index < patches.length; index += 1) {
      expect(patches[index].at - patches[index - 1].at).toBeGreaterThanOrEqual(1200);
    }
  });

  it('超长文本连同 @ 前缀一起截到 1900 字符', async () => {
    const longText = '甲'.repeat(3000);
    const spy = createChat(async () => turnResult(longText));
    const { handler, recorder } = makeHandler(spy.chat);
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '长文' }])), ctx);
    await Promise.all(pending);

    const last = recorder.calls[recorder.calls.length - 1];
    const content = (last.body as { content: string }).content;
    // 正文预算扣掉了「前缀 + 后缀」两段，所以编辑器截断后正好填满 withMention 的配额：
    // 整条 = 前缀 + 正文（甲…）+ 「…(已截断)」，一共正好 1900 —— 前缀和后缀都完整，谁都没被再切一次
    expect(content.length).toBe(MAX_CHARS);
    expect(content.startsWith(ASKER_MENTION)).toBe(true);
    expect(content.endsWith('…(已截断)')).toBe(true);
    expect(content).toBe(
      ASKER_MENTION + '甲'.repeat(MAX_CHARS - ASKER_MENTION.length - '…(已截断)'.length) + '…(已截断)',
    );
  });

  it('斜杠路径忽略 reactions：不发贴表情请求，正文里不出现 [[react:', async () => {
    // core 在交给 handler 之前就剥掉指令、把表情放进 reactions；handler 只该用 text
    const spy = createChat(async () => turnResult('好的，收到', [{ emoji: '👍' }, { emoji: '🎉' }]));
    const { handler, recorder } = makeHandler(spy.chat);
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '贴个表情' }])), ctx);
    await Promise.all(pending);

    // 贴表情是网关路径的特性：斜杠路径按契约忽略 reactions，一条贴表情请求都不许发
    expect(recorder.calls.filter((call) => call.url.includes('/reactions/'))).toHaveLength(0);

    const last = recorder.calls[recorder.calls.length - 1];
    expect(last.method).toBe('PATCH');
    const content = (last.body as { content: string }).content;
    expect(content).toBe(ASKER_MENTION + '好的，收到');
    expect(content).not.toContain('[[react:');
  });

  it('ChatRunner 抛错 → error.message 进原消息，不静默', async () => {
    const spy = createChat(async () => {
      throw new Error('upstream 502 exploded');
    });
    const { handler, recorder } = makeHandler(spy.chat);
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '出错' }])), ctx);
    await Promise.all(pending);

    const content = (recorder.calls[recorder.calls.length - 1].body as { content: string }).content;
    expect(content).toContain('upstream 502 exploded');
  });

  it('NO_ROUTE_CONFIGURED → 中文可操作提示', async () => {
    const spy = createChat(async () => {
      throw new Error('NO_ROUTE_CONFIGURED');
    });
    const { handler, recorder } = makeHandler(spy.chat);
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '在吗' }])), ctx);
    await Promise.all(pending);

    const content = (recorder.calls[recorder.calls.length - 1].body as { content: string }).content;
    expect(content).toContain('路由');
    expect(content).toContain('/model');
    expect(content).not.toContain('NO_ROUTE_CONFIGURED');
  });
});

describe('权限与管理命令', () => {
  it('非 ManageGuild 调 /model set → ephemeral 拒绝（flags 64）且不落库', async () => {
    const { handler, repos } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx, pending } = createContext();

    const response = await handler(
      await signedRequest(
        commandPayload(
          'model',
          [
            { name: 'provider', type: 3, value: 'anthropic' },
            { name: 'model', type: 3, value: 'claude-3-5-sonnet' },
          ],
          { permissionBits: NO_BITS },
        ),
      ),
      ctx,
    );

    const body = (await response.json()) as { type: number; data: { content: string; flags: number } };
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('权限');
    expect(pending).toHaveLength(0);
    await expect(repos.routes.get({ scope: 'channel', scopeId: CHANNEL_ID })).resolves.toBeNull();
  });

  it('ManageGuild 调 /model set → 写入频道级路由', async () => {
    const { handler, repos } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx } = createContext();

    const response = await handler(
      await signedRequest(
        commandPayload(
          'model',
          [
            { name: 'provider', type: 3, value: 'anthropic' },
            { name: 'model', type: 3, value: 'claude-3-5-sonnet' },
          ],
          { permissionBits: ADMIN_BITS },
        ),
      ),
      ctx,
    );

    const body = (await response.json()) as { type: number; data: { content: string; flags: number } };
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('claude-3-5-sonnet');

    const stored = await repos.routes.get({ scope: 'channel', scopeId: CHANNEL_ID });
    expect(stored?.primary).toEqual({ provider: 'anthropic', model: 'claude-3-5-sonnet' });
    expect(stored?.fallbacks).toEqual([]);
  });

  it('/model view 不需要管理权限，且读不到配置时给用法提示', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx } = createContext();

    const response = await handler(
      await signedRequest(commandPayload('model', [{ name: 'view', type: 5, value: true }], { permissionBits: NO_BITS })),
      ctx,
    );
    const body = (await response.json()) as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('/model');
  });

  it('/help 返回中文用法说明', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx } = createContext();

    const response = await handler(await signedRequest(commandPayload('help', [], { permissionBits: NO_BITS })), ctx);
    const body = (await response.json()) as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('/chat');
    expect(body.data.content).toContain('/model');
    expect(body.data.content).toContain('/help');
    expect(body.data.content).not.toContain('/reset');
  });

  it('未知命令 → ephemeral 提示', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx } = createContext();

    const response = await handler(await signedRequest(commandPayload('nope', [])), ctx);
    const body = (await response.json()) as { data: { content: string; flags: number } };
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('未知命令');
  });

  it('/chat 缺少 prompt → ephemeral 提示，不 defer', async () => {
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const { ctx, pending } = createContext();

    const response = await handler(await signedRequest(commandPayload('chat', [])), ctx);
    const body = (await response.json()) as { type: number; data: { content: string; flags: number } };
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('prompt');
    expect(pending).toHaveLength(0);
  });
});
describe('服务器昵称（§64）', () => {
  it('/chat 的 ctx.botName 用该服昵称，取不到才留常量', async () => {
    resetBotNameCache();
    const spy = createChat(async () => turnResult('回复'));
    const fetchStub = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = url.includes('/members/')
        ? { nick: '示例角色', user: { username: '示例机器人' } }
        : { id: 'message-1' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const { handler } = makeHandler(spy.chat, createFakeClock(), { fetch: fetchStub });
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '你好' }])), ctx);
    await Promise.all(pending);

    expect(spy.contexts).toHaveLength(1);
    expect(spy.contexts[0].botName).toBe('示例角色');
  });

  it('/chat 的 ctx 带 REST 取到的服务器名与频道名', async () => {
    resetBotNameCache();
    const spy = createChat(async () => turnResult('回复'));
    const fetchStub = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = /\/guilds\/[^/]+\/members\//.test(url)
        ? { nick: '示例角色', user: { username: '示例机器人' } }
        : url.includes('/guilds/')
          ? { name: '测试服务器' }
          : url.includes('/channels/')
            ? { name: '测试频道' }
            : { id: 'message-1' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const { handler } = makeHandler(spy.chat, createFakeClock(), { fetch: fetchStub });
    const { ctx, pending } = createContext();

    await handler(await signedRequest(commandPayload('chat', [{ name: 'prompt', type: 3, value: '你好' }])), ctx);
    await Promise.all(pending);

    expect(spy.contexts).toHaveLength(1);
    expect(spy.contexts[0].guildName).toBe('测试服务器');
    expect(spy.contexts[0].channelName).toBe('测试频道');
  });
});
describe('成就与雪花命令', () => {
  const profile: AchievementProfile = {
    guildId: GUILD_ID,
    userId: 'user-1',
    displayName: 'Alice',
    balance: 120,
    checkinCount: 3,
    checkinStreak: 2,
    messages: 12,
    unlockedCount: 1,
    totalAchievements: 2,
    achievements: [
      {
        achievementId: 'ach-1',
        name: '话痨',
        description: '',
        conditionDescription: '聊满十句就会解锁',
        unlockedAt: '2026-11-25T00:00:00.000Z',
        lines: ['发言 12/10'],
      },
      {
        achievementId: 'ach-2',
        name: '常客',
        description: '',
        conditionDescription: '常来签到就会解锁',
        unlockedAt: '',
        lines: ['签到 3/7'],
      },
    ],
  };

  const claim: RoleClaim = {
    id: 'claim-1',
    guildId: GUILD_ID,
    roleId: 'role-cat',
    label: '猫娘',
    description: '换一个身份组',
    conditionType: 'messages',
    conditionKey: '',
    conditionValue: 50,
    capacity: 3,
    durationDays: 30,
    enabled: true,
    sort: 0,
    grantedCount: 1,
    pendingCount: 0,
    panelChannelId: '',
    panelMessageId: '',
    panelTitle: '',
    panelDescription: '',
    panelFooter: '',
    panelClaimLabel: '',
    panelDropLabel: '',
  };

  function fakePort(calls: string[]): AchievementPort {
    return {
      available: () => true,
      describe: async () => '',
      getConfig: async () => {
        calls.push('config');
        return DEFAULT_ACHIEVEMENT_CONFIG;
      },
      profile: async () => {
        calls.push('profile');
        return profile;
      },
      checkIn: async (guildId: string, userId: string, displayName?: string) => {
        calls.push('checkin:' + guildId + ':' + userId + ':' + String(displayName));
        return { ok: true, message: '签到成功！获得 10 雪花', balance: 130 };
      },
      gacha: async () => {
        calls.push('gacha');
        return { ok: true, message: '抽到了 30 雪花', balance: 30 };
      },
      shop: async () => {
        calls.push('shop');
        return [
          {
            id: 'shop-1',
            guildId: GUILD_ID,
            name: '猫娘',
            description: '专属身份组',
            roleId: 'role-cat',
            price: 50,
            durationDays: 30,
            stock: 3,
            enabled: true,
            sort: 0,
          },
        ];
      },
      buy: async (_guildId: string, _userId: string, itemRef: string) => {
        calls.push('buy:' + itemRef);
        return { ok: true, message: '已购买：' + itemRef, balance: 80 };
      },
      listClaims: async (guildId: string) => {
        calls.push('listClaims:' + guildId);
        return [claim];
      },
      claimRole: async (guildId: string, userId: string, claimId: string, displayName?: string) => {
        calls.push('claim:' + guildId + ':' + userId + ':' + claimId + ':' + String(displayName));
        return { ok: true, message: '已领取身份组：猫娘' };
      },
      dropClaim: async (guildId: string, userId: string, claimId: string) => {
        calls.push('drop:' + guildId + ':' + userId + ':' + claimId);
        return { ok: false, message: '你先领过才能退还。' };
      },
    } as unknown as AchievementPort;
  }

  it('/xiaoxue 先 defer 成仅自己可见，再 PATCH 出主面板', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });
    const { ctx, pending } = createContext();

    const response = await handler(
      await signedRequest(commandPayload('xiaoxue', [], { permissionBits: NO_BITS })),
      ctx,
    );
    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } });
    expect(pending).toHaveLength(1);

    await Promise.all(pending);
    expect(calls).toEqual(['config', 'profile']);
    const patch = recorder.calls.find((call) => call.method === 'PATCH');
    expect(patch?.url).toContain('/webhooks/' + APPLICATION_ID + '/' + INTERACTION_TOKEN + '/messages/@original');
    const body = patch?.body as { embeds: { title: string }[]; components: { components: { label: string }[] }[] };
    expect(body.embeds[0].title).toBe('小雪花面板');
    expect(body.components[0].components.map((item) => item.label)).toEqual([
      '签到',
      '我的资料',
      '成就',
      '抽奖',
      '商店',
    ]);
  });

  it('组件 profile / checkin 走 defer update 并 PATCH 原消息', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });

    const profileCtx = createContext();
    const profileResponse = await handler(
      await signedRequest(componentPayload('xiaoxue:profile:user-1')),
      profileCtx.ctx,
    );
    expect(await profileResponse.json()).toEqual({ type: 6 });
    await Promise.all(profileCtx.pending);
    const profilePatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const profileBody = profilePatch?.body as { embeds: { title: string }[] };
    expect(profileBody.embeds[0].title).toBe('我的资料');

    const checkinCtx = createContext();
    await handler(await signedRequest(componentPayload('xiaoxue:checkin:user-1')), checkinCtx.ctx);
    await Promise.all(checkinCtx.pending);
    expect(calls).toContain('checkin:' + GUILD_ID + ':user-1:Alice');
    const checkinPatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const checkinBody = checkinPatch?.body as { embeds: { title: string; description: string }[] };
    expect(checkinBody.embeds[0].title).toBe('完成');
    expect(checkinBody.embeds[0].description).toContain('签到成功');
  });

  it('商店选择后显示详情，确认购买才调用 buy', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });

    const selectCtx = createContext();
    const selectResponse = await handler(
      await signedRequest(componentPayload('xiaoxue:shop-select:user-1', ['shop-1'])),
      selectCtx.ctx,
    );
    expect(await selectResponse.json()).toEqual({ type: 6 });
    await Promise.all(selectCtx.pending);
    const detailPatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const detailBody = detailPatch?.body as {
      embeds: { title: string }[];
      components: { components: { label: string; custom_id: string }[] }[];
    };
    expect(detailBody.embeds[0].title).toBe('猫娘');
    expect(detailBody.components[0].components[0]).toMatchObject({
      label: '确认购买',
      custom_id: 'xiaoxue:shop-buy:user-1:shop-1',
    });

    const buyCtx = createContext();
    await handler(
      await signedRequest(componentPayload('xiaoxue:shop-buy:user-1:shop-1')),
      buyCtx.ctx,
    );
    await Promise.all(buyCtx.pending);
    expect(calls).toEqual(['config', 'shop', 'config', 'buy:shop-1']);
  });

  it('别人的面板 / 未装配 / 面板关闭都给明确提示', async () => {
    const calls: string[] = [];
    const { handler } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });
    const foreign = await handler(
      await signedRequest(componentPayload('xiaoxue:profile:user-2')),
      createContext().ctx,
    );
    const foreignBody = (await foreign.json()) as { type: number; data: { content: string; flags: number } };
    expect(foreignBody.type).toBe(4);
    expect(foreignBody.data.flags).toBe(64);
    expect(foreignBody.data.content).toContain('不是你的');

    const plain = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const plainResponse = await plain.handler(
      await signedRequest(commandPayload('xiaoxue', [], { permissionBits: NO_BITS })),
      createContext().ctx,
    );
    const plainBody = (await plainResponse.json()) as { type: number; data: { content: string; flags: number } };
    expect(plainBody.data.content).toContain('成就系统还没有启用');
    expect(plainBody.data.flags).toBe(64);

    const closed = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: {
        ...fakePort(calls),
        getConfig: async () => ({
          ...DEFAULT_ACHIEVEMENT_CONFIG,
          panel: { ...DEFAULT_ACHIEVEMENT_CONFIG.panel, enabled: false },
        }),
      } as AchievementPort,
    });
    const closedCtx = createContext();
    await closed.handler(await signedRequest(commandPayload('xiaoxue', [], { permissionBits: NO_BITS })), closedCtx.ctx);
    await Promise.all(closedCtx.pending);
    const closedPatch = closed.recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const closedBody = closedPatch?.body as { embeds: { description: string }[] };
    expect(closedBody.embeds[0].description).toContain('关闭');
  });

  it('领取下拉在公共消息上点也另开 ephemeral 详情，不动原消息', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });

    const selectCtx = createContext();
    const response = await handler(
      await signedRequest(componentPayload('xiaoxue:claim-select', ['claim-1'])),
      selectCtx.ctx,
    );
    // 不是 {type:6}（那会改掉公共常驻消息），而是新建一条仅自己可见的
    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } });
    await Promise.all(selectCtx.pending);
    expect(calls).toEqual(['config', 'listClaims:' + GUILD_ID]);

    const detailPatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const detailBody = detailPatch?.body as {
      embeds: { title: string; description: string }[];
      components: { components: { custom_id: string; options?: { label: string; description: string }[] }[] }[];
    };
    expect(detailBody.embeds[0].title).toBe('领取身份组');
    expect(detailBody.embeds[0].description).toContain('发言 50 条');
    const select = detailBody.components[0].components[0];
    expect(select.options?.[0]?.label).toBe('猫娘');
    expect(select.options?.[0]?.description).toBe('发言 50 条 · 还剩 2 个名额');
    expect(detailBody.components[1].components.map((item) => item.custom_id)).toEqual([
      'xiaoxue:claim-pick:claim-1',
      'xiaoxue:claim-drop:claim-1',
      'xiaoxue:home:user-1',
    ]);
  });

  it('面板上的「领身份组」按钮进入领取分区', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });

    const ctx = createContext();
    const response = await handler(await signedRequest(componentPayload('xiaoxue:claim:user-1')), ctx.ctx);
    expect(await response.json()).toEqual({ type: 6 });
    await Promise.all(ctx.pending);
    expect(calls).toEqual(['config', 'listClaims:' + GUILD_ID]);
    const patch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const body = patch?.body as {
      embeds: { title: string; description: string }[];
      components: { components: { custom_id: string; label?: string }[] }[];
    };
    expect(body.embeds[0].title).toBe('领取身份组');
    expect(body.embeds[0].description).toContain('猫娘');
    expect(body.components[0].components[0].custom_id).toBe('xiaoxue:claim-select');
    expect(body.components[1].components[0].label).toBe('返回面板');
  });

  it('领取成功与退还失败都回 ephemeral 结果', async () => {
    const calls: string[] = [];
    const { handler, recorder } = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: fakePort(calls),
    });

    const pickCtx = createContext();
    const pickResponse = await handler(
      await signedRequest(componentPayload('xiaoxue:claim-pick:claim-1')),
      pickCtx.ctx,
    );
    // 领取/退还必须按「新开一条只有点击者可见的消息」ack：type 5 + flags 64。
    // 这样随后 PATCH @original 改的是那条临时消息，而不是频道里那条公共常驻消息。
    expect(await pickResponse.json()).toEqual({ type: 5, data: { flags: 64 } });
    await Promise.all(pickCtx.pending);
    const pickPatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const pickBody = pickPatch?.body as { embeds: { title: string; description: string }[] };
    expect(pickBody.embeds[0].title).toBe('完成');
    expect(pickBody.embeds[0].description).toContain('已领取身份组');

    const dropCtx = createContext();
    const dropResponse = await handler(
      await signedRequest(componentPayload('xiaoxue:claim-drop:claim-1')),
      dropCtx.ctx,
    );
    expect(await dropResponse.json()).toEqual({ type: 5, data: { flags: 64 } });
    await Promise.all(dropCtx.pending);
    const dropPatch = recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const dropBody = dropPatch?.body as { embeds: { title: string; description: string }[] };
    expect(dropBody.embeds[0].title).toBe('没有成功');
    expect(dropBody.embeds[0].description).toContain('退还');
    expect(calls).toEqual([
      'config',
      'claim:' + GUILD_ID + ':user-1:claim-1:Alice',
      'config',
      'drop:' + GUILD_ID + ':user-1:claim-1',
    ]);
  });

  it('未接身份组发放时回一句说明，空配置保留空态文案', async () => {
    const plain = makeHandler(createChat(async () => turnResult('不应调用')).chat);
    const plainResponse = await plain.handler(
      await signedRequest(componentPayload('xiaoxue:claim-select', ['claim-1'])),
      createContext().ctx,
    );
    const plainBody = (await plainResponse.json()) as { type: number; data: { content: string; flags: number } };
    expect(plainBody.type).toBe(4);
    expect(plainBody.data.flags).toBe(64);
    expect(plainBody.data.content).toContain('身份组发放');

    const emptyCalls: string[] = [];
    const empty = makeHandler(createChat(async () => turnResult('不应调用')).chat, createFakeClock(), {
      achievements: { ...fakePort(emptyCalls), listClaims: async () => [] } as unknown as AchievementPort,
    });
    const emptyCtx = createContext();
    await empty.handler(await signedRequest(componentPayload('xiaoxue:claim-select', ['claim-1'])), emptyCtx.ctx);
    await Promise.all(emptyCtx.pending);
    const emptyPatch = empty.recorder.calls.filter((call) => call.method === 'PATCH').at(-1);
    const emptyBody = emptyPatch?.body as { embeds: { description: string }[] };
    expect(emptyBody.embeds[0].description).toBe('管理员还没放可领取的身份组。');
  });
});

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DEFAULT_ACHIEVEMENT_PANEL } from '../src/core/achievements/types';
import type {
  AchievementConfig,
  AchievementDefinition,
  AchievementOutcome,
  AchievementPort,
  AchievementUserDetail,
  AchievementUserSummary,
  DiscordRoleInfo,
  GachaItem,
  ShopItem,
} from '../src/core/achievements/types';
import { registerAchievementRoutes } from '../src/workers/http/achievement-routes';

const GUILD = 'guild-1';
const USER = 'user-1';

const CONFIG: AchievementConfig = {
  timezone: 'Asia/Shanghai',
  checkinBase: 10,
  streakStep: 2,
  streakCap: 20,
  gachaCost: 100,
  pityThreshold: 20,
  duplicateSnowflakes: 50,
  announceChannelId: 'c-announce',
  panel: DEFAULT_ACHIEVEMENT_PANEL,
};

const ACHIEVEMENT: AchievementDefinition = {
  id: 'ach-1',
  guildId: GUILD,
  name: '话痨',
  description: '说十句话',
  conditionDescription: '聊满十句就会解锁',
  roleId: '',
  rewardSnowflakes: 20,
  matchMode: 'all',
  conditions: [{ type: 'messages', value: 10 }],
  enabled: true,
  sort: 0,
  createdAt: '2026-11-25T00:00:00.000Z',
  updatedAt: '2026-11-25T00:00:00.000Z',
};

const GACHA: GachaItem = {
  id: 'gacha-1',
  guildId: GUILD,
  kind: 'snowflakes',
  label: '30 雪花',
  weight: 1,
  stock: null,
  snowflakes: 30,
  achievementId: '',
  roleId: '',
  durationDays: 0,
  duplicateSnowflakes: 0,
  enabled: true,
  sort: 0,
};

const SHOP: ShopItem = {
  id: 'shop-1',
  guildId: GUILD,
  name: '猫娘',
  description: '',
  roleId: 'role-cat',
  price: 50,
  durationDays: 0,
  stock: 3,
  enabled: true,
  sort: 0,
};

const SUMMARY: AchievementUserSummary = {
  guildId: GUILD,
  userId: USER,
  displayName: '阿天',
  balance: 120,
  totalEarned: 200,
  totalSpent: 80,
  messages: 12,
  checkinCount: 3,
  checkinStreak: 2,
  lastCheckinDay: '2026-11-25',
  gachaRolls: 1,
  pityCounter: 1,
  updatedAt: '2026-11-25T00:00:00.000Z',
};

const DETAIL: AchievementUserDetail = { ...SUMMARY, unlocks: [], grants: [], ledger: [] };
const ROLES: DiscordRoleInfo[] = [
  { id: 'role-cat', name: '猫娘', color: 0, position: 2, managed: false, assignable: true },
];

function ok(message: string, balance = 120): AchievementOutcome {
  return { ok: true, message, balance };
}

function fakeAchievements(calls: string[], overrides: Partial<AchievementPort> = {}): AchievementPort {
  const base = {
    available: () => true,
    describe: async () => '雪花：120',
    profile: async () => ({
      guildId: GUILD,
      userId: USER,
      displayName: '阿天',
      balance: 120,
      checkinCount: 3,
      checkinStreak: 2,
      messages: 12,
      unlockedCount: 0,
      totalAchievements: 1,
      achievements: [],
    }),
    checkIn: async () => ok('签到成功'),
    gacha: async () => ok('抽到了'),
    shop: async () => [SHOP],
    buy: async () => ok('买到了'),
    getConfig: async () => CONFIG,
    saveConfig: async (_guildId: string, config: AchievementConfig) => {
      calls.push('saveConfig:' + config.timezone);
      return config;
    },
    listAchievements: async () => {
      calls.push('listAchievements');
      return [ACHIEVEMENT];
    },
    saveAchievement: async (_guildId: string, _input: unknown, id = '') => {
      calls.push('saveAchievement:' + id);
      return { ...ACHIEVEMENT, id: id === '' ? 'ach-new' : id };
    },
    deleteAchievement: async (_guildId: string, id: string) => {
      calls.push('deleteAchievement:' + id);
    },
    listGacha: async () => [GACHA],
    saveGachaItem: async (_guildId: string, _input: unknown, id = '') => {
      calls.push('saveGacha:' + id);
      return { ...GACHA, id: id === '' ? 'gacha-new' : id };
    },
    deleteGachaItem: async (_guildId: string, id: string) => {
      calls.push('deleteGacha:' + id);
    },
    listShop: async () => [SHOP],
    saveShopItem: async (_guildId: string, _input: unknown, id = '') => {
      calls.push('saveShop:' + id);
      return { ...SHOP, id: id === '' ? 'shop-new' : id };
    },
    deleteShopItem: async (_guildId: string, id: string) => {
      calls.push('deleteShop:' + id);
    },
    listUsers: async (_guildId: string, query: string, limit: number) => {
      calls.push('listUsers:' + query + ':' + String(limit));
      return [SUMMARY];
    },
    getUser: async (_guildId: string, userId: string) => (userId === USER ? DETAIL : null),
    adjustSnowflakes: async (_guildId: string, _userId: string, delta: number, reason: string) => {
      calls.push('adjust:' + String(delta) + ':' + reason);
      return ok('调整好了');
    },
    grantAchievement: async (_guildId: string, _userId: string, achievementId: string) => {
      calls.push('grant:' + achievementId);
      return ok('发放好了');
    },
    addProgress: async (input: { key: string; delta: number; eventId: string }) => {
      calls.push('progress:' + input.key + ':' + String(input.delta) + ':' + input.eventId);
      return ok('进度已记录');
    },
    grantRole: async (_guildId: string, _userId: string, roleId: string, durationDays: number) => {
      calls.push('grantRole:' + roleId + ':' + String(durationDays));
      return ok('身份组已发放');
    },
    revokeRole: async (_guildId: string, _userId: string, roleId: string) => {
      calls.push('revokeRole:' + roleId);
      return ok('身份组已撤销');
    },
    retryRoleGrant: async (_guildId: string, grantId: string) => {
      calls.push('retry:' + grantId);
      return ok('重试成功');
    },
    listRoles: async () => {
      calls.push('listRoles');
      return ROLES;
    },
    expireRoles: async () => 0,
    observeMessage: async () => undefined,
  } satisfies Partial<AchievementPort>;
  return { ...base, ...overrides } as unknown as AchievementPort;
}

function makeApp(achievements: AchievementPort | undefined): Hono {
  const app = new Hono();
  registerAchievementRoutes(app, achievements);
  return app;
}

function jsonRequest(method: string, path: string, payload: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('成就后台 HTTP：未接线统一 501', () => {
  it('20 个端点都回 ACHIEVEMENTS_UNAVAILABLE', async () => {
    const app = makeApp(undefined);
    const requests: Array<[string, string]> = [
      ['GET', '/api/achievements'],
      ['GET', '/api/discord/roles'],
      ['GET', '/api/achievements/users'],
      ['GET', '/api/achievements/users/user-1'],
      ['PUT', '/api/achievements/config'],
      ['POST', '/api/achievements'],
      ['PUT', '/api/achievements/ach-1'],
      ['DELETE', '/api/achievements/ach-1'],
      ['POST', '/api/achievements/gacha'],
      ['PUT', '/api/achievements/gacha/gacha-1'],
      ['DELETE', '/api/achievements/gacha/gacha-1'],
      ['POST', '/api/achievements/shop'],
      ['PUT', '/api/achievements/shop/shop-1'],
      ['DELETE', '/api/achievements/shop/shop-1'],
      ['POST', '/api/achievements/users/user-1/adjust'],
      ['POST', '/api/achievements/users/user-1/grant'],
      ['POST', '/api/achievements/users/user-1/roles'],
      ['DELETE', '/api/achievements/users/user-1/roles/role-cat'],
      ['POST', '/api/achievements/roles/grant-1/retry'],
      ['POST', '/api/achievements/progress'],
    ];
    for (const [method, path] of requests) {
      const response = await app.request(path, { method });
      expect(response.status, method + ' ' + path).toBe(501);
      expect(await bodyOf(response)).toEqual({ error: 'ACHIEVEMENTS_UNAVAILABLE' });
    }
  });
});

describe('成就后台 HTTP：读取与配置', () => {
  it('概览同时返回配置、成就、抽奖与商店；缺 guildId 是 400', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeAchievements(calls));

    const response = await app.request('/api/achievements?guildId=' + GUILD);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.ok).toBe(true);
    expect(body.config).toEqual(CONFIG);
    expect(body.achievements).toEqual([ACHIEVEMENT]);
    expect(body.gacha).toEqual([GACHA]);
    expect(body.shop).toEqual([SHOP]);
    expect(calls).toEqual(['listAchievements']);

    const missing = await app.request('/api/achievements');
    expect(missing.status).toBe(400);
    expect(await bodyOf(missing)).toEqual({ error: 'BAD_REQUEST' });
  });

  it('角色列表与用户列表把 query/limit 交给端口；用户详情 404', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeAchievements(calls));

    const roles = await app.request('/api/discord/roles?guildId=' + GUILD);
    expect(await bodyOf(roles)).toEqual({ ok: true, roles: ROLES });

    const users = await app.request('/api/achievements/users?guildId=' + GUILD + '&query=阿&limit=999');
    expect(await bodyOf(users)).toEqual({ ok: true, users: [SUMMARY] });
    expect(calls).toContain('listUsers:阿:200');

    const detail = await app.request('/api/achievements/users/' + USER + '?guildId=' + GUILD);
    expect(await bodyOf(detail)).toEqual({ ok: true, user: DETAIL });

    const missing = await app.request('/api/achievements/users/nobody?guildId=' + GUILD);
    expect(missing.status).toBe(404);
    expect(await bodyOf(missing)).toEqual({ error: 'NOT_FOUND' });
  });

  it('保存配置与成就/抽奖/商店都按契约转发，DELETE 带 query', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeAchievements(calls));

    const config = await app.request('/api/achievements/config', jsonRequest('PUT', '/api/achievements/config', {
      guildId: GUILD,
      timezone: 'Asia/Tokyo',
      checkinBase: 12,
      streakStep: 3,
      streakCap: 21,
      gachaCost: 120,
      pityThreshold: 25,
      duplicateSnowflakes: 60,
      announceChannelId: 'c2',
    }));
    expect(await bodyOf(config)).toEqual({
      ok: true,
      config: {
        timezone: 'Asia/Tokyo',
        checkinBase: 12,
        streakStep: 3,
        streakCap: 21,
        gachaCost: 120,
        pityThreshold: 25,
        duplicateSnowflakes: 60,
        announceChannelId: 'c2',
        panel: DEFAULT_ACHIEVEMENT_PANEL,
      },
    });

    const created = await app.request('/api/achievements', jsonRequest('POST', '/api/achievements', {
      guildId: GUILD,
      name: '话痨',
      conditions: [{ type: 'messages', value: 10 }],
    }));
    expect(await bodyOf(created)).toEqual({ ok: true, achievement: { ...ACHIEVEMENT, id: 'ach-new' } });

    const updated = await app.request('/api/achievements/ach-9', jsonRequest('PUT', '/api/achievements/ach-9', {
      guildId: GUILD,
      name: '话痨',
    }));
    expect(await bodyOf(updated)).toEqual({ ok: true, achievement: { ...ACHIEVEMENT, id: 'ach-9' } });

    for (const [prefix, savedPath, id] of [
      ['gacha', '/api/achievements/gacha', 'gacha-1'],
      ['shop', '/api/achievements/shop', 'shop-1'],
    ] as const) {
      const response = await app.request(savedPath, jsonRequest('POST', savedPath, { guildId: GUILD }));
      expect(response.status).toBe(200);
      expect(calls).toContain('save' + (prefix === 'gacha' ? 'Gacha' : 'Shop') + ':');
      const removed = await app.request(savedPath + '/x-1?guildId=' + GUILD, { method: 'DELETE' });
      expect(await bodyOf(removed)).toEqual({ ok: true });
      expect(calls).toContain('delete' + (prefix === 'gacha' ? 'Gacha' : 'Shop') + ':x-1');
      expect(id).not.toBe('');
    }

    const removed = await app.request('/api/achievements/ach-1?guildId=' + GUILD, { method: 'DELETE' });
    expect(await bodyOf(removed)).toEqual({ ok: true });
    expect(calls).toContain('deleteAchievement:ach-1');
  });
});

describe('成就后台 HTTP：用户与经济操作', () => {
  it('手调雪花要求非零 delta；其余操作原样转发', async () => {
    const calls: string[] = [];
    const app = makeApp(fakeAchievements(calls));

    const zero = await app.request('/api/achievements/users/' + USER + '/adjust', jsonRequest('POST', '/api/achievements/users/' + USER + '/adjust', {
      guildId: GUILD,
      delta: 0,
    }));
    expect(zero.status).toBe(400);

    const adjust = await app.request('/api/achievements/users/' + USER + '/adjust', jsonRequest('POST', '/api/achievements/users/' + USER + '/adjust', {
      guildId: GUILD,
      delta: 50,
      reason: '补偿',
    }));
    expect(await bodyOf(adjust)).toEqual({ ok: true, message: '调整好了', balance: 120 });

    await app.request('/api/achievements/users/' + USER + '/grant', jsonRequest('POST', '/api/achievements/users/' + USER + '/grant', {
      guildId: GUILD,
      achievementId: 'ach-1',
    }));
    await app.request('/api/achievements/users/' + USER + '/roles', jsonRequest('POST', '/api/achievements/users/' + USER + '/roles', {
      guildId: GUILD,
      roleId: 'role-cat',
      durationDays: 30,
    }));
    await app.request('/api/achievements/users/' + USER + '/roles/role-cat?guildId=' + GUILD, { method: 'DELETE' });
    await app.request('/api/achievements/roles/grant-1/retry', jsonRequest('POST', '/api/achievements/roles/grant-1/retry', { guildId: GUILD }));
    await app.request('/api/achievements/progress', jsonRequest('POST', '/api/achievements/progress', {
      guildId: GUILD,
      userId: USER,
      key: 'draw',
      delta: 1,
      eventId: 'evt-1',
    }));

    expect(calls).toEqual([
      'adjust:50:补偿',
      'grant:ach-1',
      'grantRole:role-cat:30',
      'revokeRole:role-cat',
      'retry:grant-1',
      'progress:draw:1:evt-1',
    ]);
  });

  it('service 的校验错误映射为 400，其它异常是 500', async () => {
    const badApp = makeApp(fakeAchievements([], {
      saveAchievement: async () => {
        throw new Error('成就名称不能为空');
      },
    }));
    const bad = await badApp.request('/api/achievements', jsonRequest('POST', '/api/achievements', { guildId: GUILD }));
    expect(bad.status).toBe(400);
    expect((await bodyOf(bad)).error).toBe('BAD_REQUEST');

    const brokenApp = makeApp(fakeAchievements([], {
      saveAchievement: async () => {
        throw new Error('数据库炸了');
      },
    }));
    const broken = await brokenApp.request('/api/achievements', jsonRequest('POST', '/api/achievements', { guildId: GUILD }));
    expect(broken.status).toBe(500);
    expect(await bodyOf(broken)).toEqual({ error: 'ACHIEVEMENTS_FAILED', message: '数据库炸了' });
  });
});

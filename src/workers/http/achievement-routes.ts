/**
 * 成就 / 雪花后台接口：只读写 AchievementPort，不 import node:*。
 * 未装配时整组回 501；业务规则由 service 校验，这里只做形状与 400。
 */
import type { Context, Hono } from 'hono';

import type {
  AchievementConfig,
  AchievementDefinitionInput,
  AchievementOutcome,
  AchievementPort,
  GachaItemInput,
  GachaKind,
  RoleClaimConditionType,
  RoleClaimInput,
  ShopItemInput,
} from '../../core/achievements/types';
import { ROLE_CLAIM_CONDITION_TYPES } from '../../core/achievements/types';
import { normalizePanelConfig } from '../../core/achievements/panel';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function readText(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value.trim() : '';
}

function readNumber(body: Record<string, unknown>, key: string, fallback = 0): number {
  const value = body[key];
  const numeric = typeof value === 'number' ? value : Number(value ?? fallback);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function readBool(body: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = body[key];
  return typeof value === 'boolean' ? value : fallback;
}

function readStock(body: Record<string, unknown>, key: string): number | null {
  const value = body[key];
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : null;
}

function readGuildId(c: Context, body?: Record<string, unknown> | null): string {
  const fromQuery = c.req.query('guildId');
  if (typeof fromQuery === 'string' && fromQuery.trim() !== '') return fromQuery.trim();
  return body === undefined || body === null ? '' : readText(body, 'guildId');
}

function badRequest(c: Context): Response {
  return c.json({ error: 'BAD_REQUEST' }, 400);
}

function unavailable(c: Context): Response {
  return c.json({ error: 'ACHIEVEMENTS_UNAVAILABLE' }, 501);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function outcome(c: Context, result: AchievementOutcome): Response {
  return c.json({ ok: result.ok, message: result.message, balance: result.balance, unlocked: result.unlocked });
}

function configOf(body: Record<string, unknown>): AchievementConfig {
  return {
    timezone: readText(body, 'timezone'),
    checkinBase: readNumber(body, 'checkinBase'),
    streakStep: readNumber(body, 'streakStep'),
    streakCap: readNumber(body, 'streakCap'),
    gachaCost: readNumber(body, 'gachaCost'),
    pityThreshold: readNumber(body, 'pityThreshold'),
    duplicateSnowflakes: readNumber(body, 'duplicateSnowflakes'),
    announceChannelId: readText(body, 'announceChannelId'),
    panel: normalizePanelConfig(body.panel),
  };
}

function achievementOf(body: Record<string, unknown>): AchievementDefinitionInput {
  return {
    name: readText(body, 'name'),
    description: readText(body, 'description'),
    conditionDescription: readText(body, 'conditionDescription'),
    roleId: readText(body, 'roleId'),
    rewardSnowflakes: readNumber(body, 'rewardSnowflakes'),
    matchMode: body.matchMode === 'any' ? 'any' : 'all',
    conditions: Array.isArray(body.conditions) ? (body.conditions as AchievementDefinitionInput['conditions']) : [],
    enabled: readBool(body, 'enabled', true),
    sort: readNumber(body, 'sort'),
  };
}

function gachaOf(body: Record<string, unknown>): GachaItemInput {
  const rawKind = readText(body, 'kind');
  const kind: GachaKind =
    rawKind === 'achievement' || rawKind === 'role' || rawKind === 'empty' ? rawKind : 'snowflakes';
  return {
    kind,
    label: readText(body, 'label'),
    weight: readNumber(body, 'weight', 1),
    stock: readStock(body, 'stock'),
    snowflakes: readNumber(body, 'snowflakes'),
    achievementId: readText(body, 'achievementId'),
    roleId: readText(body, 'roleId'),
    durationDays: readNumber(body, 'durationDays'),
    duplicateSnowflakes: readNumber(body, 'duplicateSnowflakes'),
    enabled: readBool(body, 'enabled', true),
    sort: readNumber(body, 'sort'),
  };
}

function shopOf(body: Record<string, unknown>): ShopItemInput {
  return {
    name: readText(body, 'name'),
    description: readText(body, 'description'),
    roleId: readText(body, 'roleId'),
    price: readNumber(body, 'price'),
    durationDays: readNumber(body, 'durationDays'),
    stock: readStock(body, 'stock'),
    enabled: readBool(body, 'enabled', true),
    sort: readNumber(body, 'sort'),
  };
}

function claimOf(body: Record<string, unknown>): RoleClaimInput {
  const rawCondition = readText(body, 'conditionType');
  const conditionType: RoleClaimConditionType = (ROLE_CLAIM_CONDITION_TYPES as readonly string[]).includes(rawCondition)
    ? (rawCondition as RoleClaimConditionType)
    : 'none';
  return {
    roleId: readText(body, 'roleId'),
    label: readText(body, 'label'),
    description: readText(body, 'description'),
    conditionType,
    conditionKey: readText(body, 'conditionKey'),
    conditionValue: readNumber(body, 'conditionValue'),
    capacity: readStock(body, 'capacity'),
    durationDays: readNumber(body, 'durationDays'),
    enabled: readBool(body, 'enabled', true),
    sort: readNumber(body, 'sort'),
  };
}

function claimPanelOf(body: Record<string, unknown>): {
  channelId: string;
  title: string;
  description: string;
  footer: string;
} {
  return {
    channelId: readText(body, 'channelId'),
    title: readText(body, 'title'),
    description: readText(body, 'description'),
    footer: readText(body, 'footer'),
  };
}

function failure(c: Context, error: unknown): Response {
  const message = errorMessage(error);
  if (/不能为空|至少要有一个|必须/.test(message)) return c.json({ error: 'BAD_REQUEST', message }, 400);
  return c.json({ error: 'ACHIEVEMENTS_FAILED', message }, 500);
}

export function registerAchievementRoutes(
  app: Hono,
  achievements: AchievementPort | undefined,
  publishClaimPanel?: (guildId: string) => Promise<{ messageId: string; edited: boolean }>,
): void {
  app.get('/api/achievements', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    const [config, list, gacha, shop] = await Promise.all([
      achievements.getConfig(guildId),
      achievements.listAchievements(guildId, true),
      achievements.listGacha(guildId),
      achievements.listShop(guildId),
    ]);
    return c.json({ ok: true, config, achievements: list, gacha, shop });
  });

  app.get('/api/discord/roles', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    return c.json({ ok: true, roles: await achievements.listRoles(guildId) });
  });

  app.get('/api/achievements/users', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    const query = (c.req.query('query') ?? '').trim();
    const rawLimit = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 50;
    return c.json({ ok: true, users: await achievements.listUsers(guildId, query, limit) });
  });

  app.get('/api/achievements/users/:userId', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const userId = c.req.param('userId').trim();
    if (guildId === '' || userId === '') return badRequest(c);
    const user = await achievements.getUser(guildId, userId);
    if (user === null) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json({ ok: true, user });
  });

  app.put('/api/achievements/config', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, config: await achievements.saveConfig(guildId, configOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/api/achievements', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, achievement: await achievements.saveAchievement(guildId, achievementOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.put('/api/achievements/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      return c.json({ ok: true, achievement: await achievements.saveAchievement(guildId, achievementOf(body), id) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.delete('/api/achievements/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    await achievements.deleteAchievement(guildId, id);
    return c.json({ ok: true });
  });

  app.post('/api/achievements/gacha', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, item: await achievements.saveGachaItem(guildId, gachaOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.put('/api/achievements/gacha/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      return c.json({ ok: true, item: await achievements.saveGachaItem(guildId, gachaOf(body), id) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.delete('/api/achievements/gacha/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    await achievements.deleteGachaItem(guildId, id);
    return c.json({ ok: true });
  });

  app.post('/api/achievements/shop', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, item: await achievements.saveShopItem(guildId, shopOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.put('/api/achievements/shop/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      return c.json({ ok: true, item: await achievements.saveShopItem(guildId, shopOf(body), id) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.delete('/api/achievements/shop/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    await achievements.deleteShopItem(guildId, id);
    return c.json({ ok: true });
  });

  app.get('/api/achievements/claims', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    const includeDisabled = (c.req.query('includeDisabled') ?? '') === '1';
    return c.json({ ok: true, claims: await achievements.listClaims(guildId, includeDisabled) });
  });

  app.get('/api/achievements/claims/panel', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    if (guildId === '') return badRequest(c);
    return c.json({ ok: true, panel: await achievements.getClaimPanel(guildId) });
  });

  app.put('/api/achievements/claims/panel', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, panel: await achievements.saveClaimPanel(guildId, claimPanelOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  // 发布/更新常驻消息：Node 端会记住消息 id，下次点发布就是编辑同一条
  app.post('/api/achievements/claims/publish', async (c) => {
    if (achievements === undefined) return unavailable(c);
    if (publishClaimPanel === undefined) return c.json({ error: 'CLAIM_PANEL_UNAVAILABLE' }, 501);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      const result = await publishClaimPanel(guildId);
      return c.json({ ok: true, messageId: result.messageId, edited: result.edited });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/api/achievements/claims', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    if (guildId === '') return badRequest(c);
    try {
      return c.json({ ok: true, claim: await achievements.saveClaim(guildId, claimOf(body)) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.put('/api/achievements/claims/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      return c.json({ ok: true, claim: await achievements.saveClaim(guildId, claimOf(body), id) });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.delete('/api/achievements/claims/:id', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    try {
      await achievements.deleteClaim(guildId, id);
      return c.json({ ok: true });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.get('/api/achievements/claims/:id/records', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const id = c.req.param('id').trim();
    if (guildId === '' || id === '') return badRequest(c);
    const rawLimit = Number(c.req.query('limit') ?? '100');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 100;
    return c.json({ ok: true, records: await achievements.listClaimRecords(guildId, id, limit) });
  });

  // 管理员撤销某人的领取：复用 dropClaim（还有其它来源时只撤销这条记录，不摘身份组）。
  app.post('/api/achievements/claims/:id/revoke', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const id = c.req.param('id').trim();
    const userId = readText(body, 'userId');
    if (guildId === '' || id === '' || userId === '') return badRequest(c);
    return outcome(c, await achievements.dropClaim(guildId, userId, id));
  });

  app.post('/api/achievements/users/:userId/adjust', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const userId = c.req.param('userId').trim();
    const delta = readNumber(body, 'delta', Number.NaN);
    if (guildId === '' || userId === '' || !Number.isFinite(delta) || delta === 0) return badRequest(c);
    return outcome(c, await achievements.adjustSnowflakes(guildId, userId, delta, readText(body, 'reason')));
  });

  app.post('/api/achievements/users/:userId/grant', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const userId = c.req.param('userId').trim();
    const achievementId = readText(body, 'achievementId');
    if (guildId === '' || userId === '' || achievementId === '') return badRequest(c);
    return outcome(c, await achievements.grantAchievement(guildId, userId, achievementId));
  });

  app.post('/api/achievements/users/:userId/roles', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const userId = c.req.param('userId').trim();
    const roleId = readText(body, 'roleId');
    if (guildId === '' || userId === '' || roleId === '') return badRequest(c);
    return outcome(c, await achievements.grantRole(guildId, userId, roleId, readNumber(body, 'durationDays')));
  });

  app.delete('/api/achievements/users/:userId/roles/:roleId', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const guildId = readGuildId(c);
    const userId = c.req.param('userId').trim();
    const roleId = c.req.param('roleId').trim();
    if (guildId === '' || userId === '' || roleId === '') return badRequest(c);
    return outcome(c, await achievements.revokeRole(guildId, userId, roleId));
  });

  app.post('/api/achievements/roles/:grantId/retry', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const grantId = c.req.param('grantId').trim();
    if (guildId === '' || grantId === '') return badRequest(c);
    return outcome(c, await achievements.retryRoleGrant(guildId, grantId));
  });

  app.post('/api/achievements/progress', async (c) => {
    if (achievements === undefined) return unavailable(c);
    const body = await readBody(c);
    if (body === null) return badRequest(c);
    const guildId = readGuildId(c, body);
    const userId = readText(body, 'userId');
    const key = readText(body, 'key');
    const eventId = readText(body, 'eventId');
    const delta = readNumber(body, 'delta', Number.NaN);
    if (guildId === '' || userId === '' || key === '' || eventId === '' || !Number.isFinite(delta) || delta === 0) {
      return badRequest(c);
    }
    return outcome(c, await achievements.addProgress({ guildId, userId, key, delta, eventId }));
  });
}

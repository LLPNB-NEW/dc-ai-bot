/// <reference types="node" />
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  DiscordRoleInfo,
  RoleClaim,
  RoleClaimInput,
} from '../src/core/achievements/types';
import type { AchievementRoleClient } from '../src/node/achievements/service';
import { createAchievementService, type AchievementService } from '../src/node/achievements/service';
import { runMigrations } from '../src/node/db/migrate';
import { createSqliteDatabase } from '../src/node/db/sqlite';
import { AchievementStore, type RoleGrantInput } from '../src/workers/db/achievement-store';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const GUILD = 'guild-1';
const USER = 'user-1';
const OTHER_USER = 'user-2';
const ROLE_A = '123456789012345678';
const ROLE_B = '223456789012345678';

let dir = '';
let store: AchievementStore;
let service: AchievementService;
let nowMs = Date.parse('2026-11-25T04:00:00.000Z');
let roleList: DiscordRoleInfo[] = [];
let granted: string[] = [];
let removed: string[] = [];
let failRoles: Set<string>;
let grantSeq = 0;

function roleInfo(overrides: Partial<DiscordRoleInfo> = {}): DiscordRoleInfo {
  return { id: ROLE_A, name: '测试身份组', color: 0, position: 1, managed: false, assignable: true, ...overrides };
}

function roleClient(): AchievementRoleClient {
  return {
    listRoles: async () => roleList,
    getMember: async (guildId, userId) => ({ userId, displayName: '阿天', roles: [] }),
    grantRole: async (_guildId, userId, roleId) => {
      if (failRoles.has(roleId)) throw new Error('Missing Permissions');
      granted.push(userId + ':' + roleId);
    },
    removeRole: async (_guildId, userId, roleId) => {
      removed.push(userId + ':' + roleId);
      granted = granted.filter((key) => key !== userId + ':' + roleId);
    },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dc-role-claims-'));
  const dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  nowMs = Date.parse('2026-11-25T04:00:00.000Z');
  roleList = [roleInfo()];
  granted = [];
  removed = [];
  failRoles = new Set();
  grantSeq = 0;
  store = new AchievementStore(createSqliteDatabase(dbPath));
  service = createAchievementService({
    store,
    roles: roleClient(),
    now: () => nowMs,
    random: () => 0,
    sweepIntervalMs: 0,
  });
});

afterEach(async () => {
  service.shutdown();
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Windows 上 sqlite 连接没有 close()，删不掉就留给系统临时目录
  }
});

function input(overrides: Partial<RoleClaimInput> = {}): RoleClaimInput {
  return {
    roleId: ROLE_A,
    label: '测试身份组',
    description: '',
    conditionType: 'none',
    conditionKey: '',
    conditionValue: 0,
    capacity: null,
    durationDays: 0,
    enabled: true,
    sort: 0,
    panelChannelId: '',
    panelTitle: '',
    panelDescription: '',
    panelFooter: '',
    panelClaimLabel: '',
    panelDropLabel: '',
    ...overrides,
  };
}

async function createClaim(overrides: Partial<RoleClaimInput> = {}): Promise<RoleClaim> {
  return service.saveClaim(GUILD, input(overrides));
}

function grantInput(overrides: Partial<RoleGrantInput> = {}): RoleGrantInput {
  grantSeq += 1;
  const stamp = new Date(nowMs).toISOString();
  return {
    id: 'seed-' + String(grantSeq),
    grantKey: 'seed:' + String(grantSeq),
    guildId: GUILD,
    userId: USER,
    roleId: ROLE_A,
    roleName: '测试身份组',
    source: 'claim',
    sourceId: '',
    expiresAt: null,
    status: 'granted',
    error: '',
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  };
}

describe('领取配置管理', () => {
  it('新建后能读回，非法身份组 ID 与同身份组重复配置被拒绝', async () => {
    const claim = await createClaim();
    expect(claim.id).toMatch(/^claim-/);
    expect(claim.grantedCount).toBe(0);
    expect(claim.pendingCount).toBe(0);
    expect(claim.enabled).toBe(true);
    expect(await service.listClaims(GUILD)).toHaveLength(1);

    await expect(service.saveClaim(GUILD, input({ roleId: 'not-a-snowflake' }))).rejects.toThrow('身份组 ID 看起来不对。');
    await expect(service.saveClaim(GUILD, input())).rejects.toThrow('这个身份组已经有一条领取配置了。');
  });

  it('默认不返回停用配置，includeDisabled 时按 sort 排序', async () => {
    const first = await createClaim({ roleId: ROLE_A, sort: 5 });
    const second = await createClaim({ roleId: ROLE_B, sort: -5, enabled: false });

    expect((await service.listClaims(GUILD)).map((claim) => claim.id)).toEqual([first.id]);
    expect((await service.listClaims(GUILD, true)).map((claim) => claim.id)).toEqual([second.id, first.id]);
  });

  it('更新保留原 id 与已发放计数', async () => {
    const claim = await createClaim();
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);

    const updated = await service.saveClaim(GUILD, input({ label: '改名后的身份组' }), claim.id);
    expect(updated.id).toBe(claim.id);
    expect(updated.label).toBe('改名后的身份组');
    expect(updated.grantedCount).toBe(1);
    expect(updated.pendingCount).toBe(0);

    await expect(service.saveClaim(GUILD, input({ roleId: ROLE_B }), 'claim-missing')).rejects.toThrow('找不到这条领取配置。');
  });

  it('删除只删配置，历史发放记录保留；再删报找不到', async () => {
    const claim = await createClaim();
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);

    await service.deleteClaim(GUILD, claim.id);
    expect(await service.listClaims(GUILD, true)).toHaveLength(0);
    const records = await service.listClaimRecords(GUILD, claim.id, 50);
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('granted');
    expect(records[0].source).toBe('claim');

    await expect(service.deleteClaim(GUILD, claim.id)).rejects.toThrow('找不到这条领取配置。');
  });
});

describe('领取身份组', () => {
  it('成功领取：记录 granted、来源与过期时间正确、计数刷新', async () => {
    const claim = await createClaim({ durationDays: 7 });
    const outcome = await service.claimRole(GUILD, USER, claim.id, '阿天');

    expect(outcome.ok).toBe(true);
    expect(outcome.message).toBe('已领取身份组「测试身份组」，7 天后到期。');
    expect(granted).toContain(USER + ':' + ROLE_A);

    const records = await service.listClaimRecords(GUILD, claim.id, 50);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      userId: USER,
      roleId: ROLE_A,
      roleName: '测试身份组',
      source: 'claim',
      sourceId: claim.id,
      status: 'granted',
      expiresAt: new Date(nowMs + 7 * 86_400_000).toISOString(),
    });

    const listed = (await service.listClaims(GUILD))[0];
    expect(listed.grantedCount).toBe(1);
    expect(listed.pendingCount).toBe(0);

    const detail = await service.getUser(GUILD, USER);
    expect(detail?.grants[0]?.source).toBe('claim');
  });

  it('永久领取的 expires_at 为空', async () => {
    const claim = await createClaim({ durationDays: 0 });
    expect((await service.claimRole(GUILD, USER, claim.id)).message).toBe('已领取身份组「测试身份组」，永久有效。');
    expect((await service.listClaimRecords(GUILD, claim.id, 50))[0].expiresAt).toBeNull();
  });

  it('名额用尽后拒绝，pending 也占名额', async () => {
    const claim = await createClaim({ capacity: 2 });
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);
    expect((await service.claimRole(GUILD, OTHER_USER, claim.id)).ok).toBe(true);
    const blocked = await service.claimRole(GUILD, 'user-3', claim.id);
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toBe('名额已经满了。');
    expect((await service.listClaimRecords(GUILD, claim.id, 50)).every((record) => record.status === 'granted')).toBe(true);

    const pendingClaim = await createClaim({ roleId: ROLE_B, capacity: 1 });
    await store.insertClaimGrant(
      grantInput({ sourceId: pendingClaim.id, roleId: ROLE_B, status: 'pending', userId: OTHER_USER, grantKey: 'claim:pending:1' }),
    );
    expect((await service.claimRole(GUILD, USER, pendingClaim.id)).message).toBe('名额已经满了。');
    expect((await service.listClaims(GUILD)).find((item) => item.id === pendingClaim.id)?.pendingCount).toBe(1);
  });

  it('名额有限时两人同时抢最后一名只放行一个', async () => {
    const claim = await createClaim({ capacity: 1 });
    const [first, second] = await Promise.all([
      service.claimRole(GUILD, USER, claim.id),
      service.claimRole(GUILD, OTHER_USER, claim.id),
    ]);
    const wins = [first, second].filter((outcome) => outcome.ok);
    const blocked = [first, second].filter((outcome) => !outcome.ok);
    expect(wins).toHaveLength(1);
    expect(blocked[0].message).toBe('名额已经满了。');
    expect(await service.listClaimRecords(GUILD, claim.id, 50)).toHaveLength(1);
  });

  it('门槛未达成时拒绝', async () => {
    const claim = await createClaim({ conditionType: 'messages', conditionValue: 5 });
    const outcome = await service.claimRole(GUILD, USER, claim.id);
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toBe('领取条件还没达成：发言 5 条');
    expect(await service.listClaimRecords(GUILD, claim.id, 50)).toHaveLength(0);
  });

  it('停用的配置不能领取', async () => {
    const claim = await createClaim({ enabled: false });
    expect((await service.claimRole(GUILD, USER, claim.id)).message).toBe('这个身份组已经下架了。');
  });

  it('不可授予的身份组给出明确文案且不留发放记录', async () => {
    roleList = [roleInfo({ managed: true, assignable: false })];
    const claim = await createClaim();
    const outcome = await service.claimRole(GUILD, USER, claim.id);
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('不能发放');
    expect(await service.listClaimRecords(GUILD, claim.id, 50)).toHaveLength(0);
  });

  it('同一用户并发领取只成功一次', async () => {
    const claim = await createClaim();
    const [first, second] = await Promise.all([
      service.claimRole(GUILD, USER, claim.id),
      service.claimRole(GUILD, USER, claim.id),
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    const failure = first.ok ? second : first;
    expect(failure.message).toBe('你已经领过这个身份组了。');
    expect(await service.listClaimRecords(GUILD, claim.id, 50)).toHaveLength(1);
  });

  it('唯一索引挡住第二条有效领取记录', async () => {
    const claim = await createClaim();
    await store.insertClaimGrant(grantInput({ sourceId: claim.id, status: 'pending', grantKey: 'claim:dup:1' }));
    await expect(
      store.insertClaimGrant(grantInput({ sourceId: claim.id, status: 'pending', grantKey: 'claim:dup:2' })),
    ).rejects.toThrow(/UNIQUE|constraint/i);
  });

  it('Discord 发放失败进 failed，失败记录不挡重试', async () => {
    const claim = await createClaim();
    failRoles.add(ROLE_A);
    const outcome = await service.claimRole(GUILD, USER, claim.id);

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('身份组发放失败');
    expect(outcome.message.endsWith('。')).toBe(true);
    const [failed] = await service.listClaimRecords(GUILD, claim.id, 50);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('Missing Permissions');
    expect(failed.expiresAt).toBeNull();

    nowMs += 1000;
    failRoles.clear();
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);
    const records = await service.listClaimRecords(GUILD, claim.id, 50);
    expect(records.map((record) => record.status)).toEqual(['granted', 'failed']);
  });
});

describe('退还身份组', () => {
  it('还有其它来源时只把领取记录置 revoked，不摘身份组', async () => {
    const claim = await createClaim();
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);
    await store.insertRoleGrant(
      grantInput({ id: 'shop-grant-1', grantKey: 'shop:1', source: 'shop', sourceId: 'shop-1', status: 'granted' }),
    );

    const outcome = await service.dropClaim(GUILD, USER, claim.id);
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain('其它来源在生效');
    expect(removed).toHaveLength(0);
    expect((await service.listClaimRecords(GUILD, claim.id, 50))[0].status).toBe('revoked');
    expect((await store.getGrant(GUILD, 'shop-grant-1'))?.status).toBe('granted');
  });

  it('最后一个来源退还时真的摘掉身份组', async () => {
    const claim = await createClaim();
    expect((await service.claimRole(GUILD, USER, claim.id)).ok).toBe(true);

    const outcome = await service.dropClaim(GUILD, USER, claim.id);
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toBe('已退还身份组「测试身份组」。');
    expect(removed).toContain(USER + ':' + ROLE_A);
    expect((await service.listClaimRecords(GUILD, claim.id, 50))[0].status).toBe('revoked');
  });

  it('pending 与未领取分别给出文案', async () => {
    const claim = await createClaim();
    await store.insertClaimGrant(grantInput({ sourceId: claim.id, status: 'pending', grantKey: 'claim:pending:drop' }));
    expect((await service.dropClaim(GUILD, USER, claim.id)).message).toBe('还在发放中，稍后再试。');

    const other = await createClaim({ roleId: ROLE_B });
    expect((await service.dropClaim(GUILD, USER, other.id)).message).toBe('你还没领过这个身份组。');
    expect((await service.dropClaim(GUILD, USER, 'claim-missing')).message).toBe('找不到这条领取配置。');
  });
});

describe('每条配置自己的常驻消息', () => {
  it('文案保存时裁长，非法频道拒绝', async () => {
    const saved = await createClaim({
      panelChannelId: '1562164723854610453',
      panelTitle: ' 来领猫娘 ',
      panelDescription: 'x'.repeat(2100),
      panelFooter: ' 有事找管理员 ',
      panelClaimLabel: ' 来领 ',
      panelDropLabel: 'y'.repeat(120),
    });
    expect(saved.panelTitle).toBe('来领猫娘');
    expect(saved.panelDescription).toHaveLength(2000);
    expect(saved.panelFooter).toBe('有事找管理员');
    expect(saved.panelClaimLabel).toBe('来领');
    expect(saved.panelDropLabel).toHaveLength(80);
    expect(saved.panelMessageId).toBe('');
    await expect(createClaim({ panelChannelId: 'not-a-channel' })).rejects.toThrow('频道 ID 看起来不对。');
  });

  it('同频道保存保留消息 id，换频道就清空等重发', async () => {
    const channel = '1562164723854610453';
    const saved = await createClaim({ panelChannelId: channel });
    await service.recordClaimMessage(GUILD, saved.id, 'msg-1');
    const kept = await service.saveClaim(GUILD, input({ panelChannelId: channel, panelTitle: 'B' }), saved.id);
    expect(kept.panelMessageId).toBe('msg-1');
    const moved = await service.saveClaim(
      GUILD,
      input({ panelChannelId: '1562164723854610454', panelTitle: 'B' }),
      saved.id,
    );
    expect(moved.panelMessageId).toBe('');
  });

  it('recordClaimMessage 记住消息 id，配置不存在时报错', async () => {
    const claim = await createClaim();
    await service.recordClaimMessage(GUILD, claim.id, 'msg-7');
    const claims = await service.listClaims(GUILD, true);
    expect(claims[0]?.panelMessageId).toBe('msg-7');
    await expect(service.recordClaimMessage(GUILD, 'claim-missing', 'msg-8')).rejects.toThrow(
      '找不到这条领取配置。',
    );
  });
});

describe('领取记录列表', () => {
  it('按创建时间倒序，limit 夹到 1..200', async () => {
    const claim = await createClaim();
    await store.insertClaimGrant(
      grantInput({ id: 'rec-1', sourceId: claim.id, status: 'failed', grantKey: 'claim:r1' }),
    );
    nowMs += 1000;
    await store.insertClaimGrant(
      grantInput({ id: 'rec-2', sourceId: claim.id, status: 'failed', grantKey: 'claim:r2' }),
    );

    const one = await service.listClaimRecords(GUILD, claim.id, 0);
    expect(one).toHaveLength(1);
    expect(one[0].id).toBe('rec-2');

    const all = await service.listClaimRecords(GUILD, claim.id, 999);
    expect(all.map((record) => record.id)).toEqual(['rec-2', 'rec-1']);
    expect(all.every((record) => record.source === 'claim' && record.sourceId === claim.id)).toBe(true);
  });
});

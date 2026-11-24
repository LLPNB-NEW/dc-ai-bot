/// <reference types="node" />
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkInReward, computeCheckIn } from '../src/core/achievements/checkin';
import { DEFAULT_ACHIEVEMENT_CONFIG, DEFAULT_ACHIEVEMENT_PANEL } from '../src/core/achievements/types';
import type { AchievementRoleClient } from '../src/node/achievements/service';
import { createAchievementService, type AchievementService } from '../src/node/achievements/service';
import { runMigrations } from '../src/node/db/migrate';
import { AchievementStore } from '../src/workers/db/achievement-store';
import { createSqliteDatabase } from '../src/node/db/sqlite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const GUILD = 'guild-1';
const USER = 'user-1';

let dir = '';
let store: AchievementStore;
let service: AchievementService;
let nowMs = Date.parse('2026-11-25T04:00:00.000Z');
let granted: string[] = [];
let failRoles: Set<string>;

function roleClient(): AchievementRoleClient {
  return {
    listRoles: async () => [],
    getMember: async (guildId, userId) => ({ userId, displayName: '阿天', roles: [] }),
    grantRole: async (_guildId, _userId, roleId) => {
      if (failRoles.has(roleId)) throw new Error('Missing Permissions');
      granted.push(roleId);
    },
    removeRole: async (_guildId, _userId, roleId) => {
      granted = granted.filter((id) => id !== roleId);
    },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dc-achievements-'));
  const dbPath = join(dir, 'app.db');
  await runMigrations(dbPath, MIGRATIONS_DIR);
  granted = [];
  failRoles = new Set();
  nowMs = Date.parse('2026-11-25T04:00:00.000Z');
  store = new AchievementStore(createSqliteDatabase(dbPath));
  service = createAchievementService({
    store,
    roles: roleClient(),
    now: () => nowMs,
    random: () => 0,
    sweepIntervalMs: 0,
  });
});

describe('成就设置', () => {
  it('面板配置随设置一起存取', async () => {
    const panel = {
      ...DEFAULT_ACHIEVEMENT_PANEL,
      enabled: false,
      title: '活动面板',
      footer: '活动期间限定',
      buttons: DEFAULT_ACHIEVEMENT_PANEL.buttons.map((button) =>
        button.feature === 'shop' ? { ...button, label: '小卖部', order: -10 } : button,
      ),
    };
    await store.saveSettings(GUILD, { ...DEFAULT_ACHIEVEMENT_CONFIG, panel }, '2026-11-25T04:00:00.000Z');
    const loaded = await store.getSettings(GUILD);
    expect(loaded.panel).toMatchObject({
      enabled: false,
      title: '活动面板',
      footer: '活动期间限定',
    });
    expect(loaded.panel.buttons[0]).toMatchObject({ feature: 'shop', label: '小卖部', order: -10 });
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

function achievement(messages: number, rewardSnowflakes = 20) {
  return {
    name: '话痨',
    description: '说两句话',
    conditionDescription: '聊两句就会解锁',
    roleId: '',
    rewardSnowflakes,
    matchMode: 'all' as const,
    conditions: [{ type: 'messages' as const, value: messages }],
    enabled: true,
    sort: 0,
  };
}

describe('签到纯函数', () => {
  it('按服务器时区算自然日：昨天连签 +1，今天再签 already，奖励按段封顶', () => {
    const now = Date.parse('2026-11-25T04:00:00.000Z');
    const first = computeCheckIn('', 0, now, 'Asia/Shanghai');
    expect(first.day).toBe('2026-11-25');
    expect(first.previous).toBe('2026-11-24');
    expect(first.streak).toBe(1);

    const continued = computeCheckIn('2026-11-24', 3, now, 'Asia/Shanghai');
    expect(continued.streak).toBe(4);
    expect(continued.already).toBe(false);

    const again = computeCheckIn('2026-11-25', 4, now, 'Asia/Shanghai');
    expect(again.already).toBe(true);
    expect(again.streak).toBe(4);

    const broken = computeCheckIn('2026-11-20', 9, now, 'Asia/Shanghai');
    expect(broken.streak).toBe(1);

    expect(checkInReward(1, 10, 2, 20)).toBe(10);
    expect(checkInReward(3, 10, 2, 20)).toBe(14);
    expect(checkInReward(50, 10, 2, 20)).toBe(30);
  });
});

describe('成就解锁与签到', () => {
  it('发言达到条件只解锁一次并只奖励一次；同日重复签到不重复加雪花', async () => {
    await service.saveAchievement(GUILD, achievement(2));
    const message = { guildId: GUILD, userId: USER, displayName: '阿天', channelId: 'c1', content: '在', bot: false };

    await service.observeMessage(message);
    let profile = await service.profile(GUILD, USER, '阿天');
    expect(profile.messages).toBe(1);
    expect(profile.unlockedCount).toBe(0);

    await service.observeMessage(message);
    await service.observeMessage(message);
    profile = await service.profile(GUILD, USER, '阿天');
    expect(profile.messages).toBe(3);
    expect(profile.unlockedCount).toBe(1);
    expect(profile.achievements[0]?.conditionDescription).toBe('聊两句就会解锁');
    expect(profile.balance).toBe(20);

    const first = await service.checkIn(GUILD, USER, '阿天');
    expect(first.ok).toBe(true);
    expect(first.balance).toBe(30);

    const second = await service.checkIn(GUILD, USER, '阿天');
    expect(second.ok).toBe(false);
    expect(second.message).toContain('今天已经签到过了');
    expect(second.balance).toBe(30);

    const detail = await service.getUser(GUILD, USER);
    expect(detail?.checkinCount).toBe(1);
    expect(detail?.unlocks).toHaveLength(1);

    const described = await service.describe(GUILD, USER);
    expect(described).toContain('成就：已解锁 1 个');
    expect(described).not.toContain('话痨');
    expect(described).not.toContain('进行中');
  });
});

describe('抽奖与商店', () => {
  it('抽奖先扣费再发雪花；抽奖次数与保底计数都落库', async () => {
    await service.adjustSnowflakes(GUILD, USER, 200, '测试');
    await service.saveGachaItem(GUILD, {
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
    });

    const first = await service.gacha(GUILD, USER, '阿天');
    expect(first.ok).toBe(true);
    expect(first.balance).toBe(130);

    const second = await service.gacha(GUILD, USER, '阿天');
    expect(second.balance).toBe(60);

    const detail = await service.getUser(GUILD, USER);
    expect(detail?.gachaRolls).toBe(2);
    expect(detail?.pityCounter).toBe(2);
  });

  it('身份组发放失败会退款并恢复库存，重试成功后记录变为 granted', async () => {
    await service.adjustSnowflakes(GUILD, USER, 200, '测试');
    failRoles.add('role-dog');
    const item = await service.saveShopItem(GUILD, {
      name: '狗狗',
      description: '',
      roleId: 'role-dog',
      price: 50,
      durationDays: 0,
      stock: 1,
      enabled: true,
      sort: 0,
    });

    const failed = await service.buy(GUILD, USER, '狗狗', '阿天');
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('已退回 50 雪花');
    expect(failed.balance).toBe(200);
    expect((await service.listShop(GUILD)).find((row) => row.id === item.id)?.stock).toBe(1);

    const detail = await service.getUser(GUILD, USER);
    expect(detail?.grants).toHaveLength(1);
    expect(detail?.grants[0]?.status).toBe('failed');

    failRoles.delete('role-dog');
    const retry = await service.retryRoleGrant(GUILD, detail?.grants[0]?.id ?? '');
    expect(retry.ok).toBe(true);
    expect(granted).toEqual(['role-dog']);
    const after = await service.getUser(GUILD, USER);
    expect(after?.grants[0]?.status).toBe('granted');
  });
});

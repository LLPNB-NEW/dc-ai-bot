/**
 * 成就 / 雪花仓储：只做 SQL，不做业务判断。
 * 不 import node:*，Node 与 Workers 共用同一份表结构。
 */
import type { SqlDatabase, SqlStatement } from '../../core/db/sql';
import {
  DEFAULT_ACHIEVEMENT_CONFIG,
  type AchievementCondition,
  type AchievementConfig,
  type AchievementDefinition,
  type AchievementUnlock,
  type AchievementUserSummary,
  type GachaItem,
  type LedgerEntry,
  type RoleClaim,
  type RoleGrant,
  type RoleGrantSource,
  type RoleGrantStatus,
  type ShopItem,
} from '../../core/achievements/types';
import { normalizePanelConfig } from '../../core/achievements/panel';
import { isRoleClaimConditionType } from '../../core/achievements/claim';

export interface AchievementUserRecord extends AchievementUserSummary {
  firstSeenAt: string;
  joinedAt: string;
}

export interface GachaRollRow {
  id: string;
  guildId: string;
  userId: string;
  cost: number;
  itemId: string;
  itemKind: string;
  itemLabel: string;
  outcomeJson: string;
  pityBefore: number;
  pityAfter: number;
  createdAt: string;
}

export interface RoleGrantInput {
  id: string;
  grantKey: string;
  guildId: string;
  userId: string;
  roleId: string;
  roleName: string;
  source: RoleGrantSource;
  sourceId: string;
  expiresAt: string | null;
  status: RoleGrantStatus;
  error: string;
  createdAt: string;
  updatedAt: string;
}

interface SettingsRow {
  timezone: string;
  checkin_base: number;
  streak_step: number;
  streak_cap: number;
  gacha_cost: number;
  pity_threshold: number;
  duplicate_snowflakes: number;
  announce_channel_id: string;
  panel_json: string;
}

interface AchievementRow {
  id: string;
  guild_id: string;
  name: string;
  description: string;
  condition_description: string;
  role_id: string;
  reward_snowflakes: number;
  match_mode: string;
  conditions_json: string;
  enabled: number;
  sort: number;
  created_at: string;
  updated_at: string;
}

interface UserRow {
  guild_id: string;
  user_id: string;
  display_name: string;
  balance: number;
  total_earned: number;
  total_spent: number;
  messages: number;
  checkin_count: number;
  checkin_streak: number;
  last_checkin_day: string;
  gacha_rolls: number;
  pity_counter: number;
  first_seen_at: string;
  joined_at: string;
  updated_at: string;
}

interface GachaRow {
  id: string;
  guild_id: string;
  kind: string;
  label: string;
  weight: number;
  stock: number | null;
  snowflakes: number;
  achievement_id: string;
  role_id: string;
  duration_days: number;
  duplicate_snowflakes: number;
  enabled: number;
  sort: number;
}

interface ShopRow {
  id: string;
  guild_id: string;
  name: string;
  description: string;
  role_id: string;
  price: number;
  duration_days: number;
  stock: number | null;
  enabled: number;
  sort: number;
}

interface GrantRow {
  id: string;
  grant_key: string;
  guild_id: string;
  user_id: string;
  role_id: string;
  role_name: string;
  source: string;
  source_id: string;
  expires_at: string | null;
  status: string;
  error: string;
  created_at: string;
  updated_at: string;
}

interface RoleClaimRow {
  id: string;
  guild_id: string;
  role_id: string;
  label: string;
  description: string;
  condition_type: string;
  condition_key: string;
  condition_value: number;
  capacity: number | null;
  duration_days: number;
  enabled: number;
  sort: number;
  created_at: string;
  granted_count: number;
  pending_count: number;
  panel_channel_id: string;
  panel_message_id: string;
  panel_title: string;
  panel_description: string;
  panel_footer: string;
  panel_claim_label: string;
  panel_drop_label: string;
}

function int(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.floor(numeric) : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nullableInt(value: unknown): number | null {
  return value === null || value === undefined ? null : int(value);
}

function bool(value: unknown): boolean {
  return int(value) === 1;
}

function parseConditions(value: unknown): AchievementCondition[] {
  const raw = str(value);
  if (raw === '') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: AchievementCondition[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Record<string, unknown>;
      const type = str(record.type);
      if (type === '') continue;
      const condition: AchievementCondition = { type: type as AchievementCondition['type'], value: int(record.value) };
      const key = str(record.key);
      if (key !== '') condition.key = key;
      result.push(condition);
    }
    return result;
  } catch {
    return [];
  }
}

function toSettings(row: SettingsRow | null): AchievementConfig {
  if (row === null) return { ...DEFAULT_ACHIEVEMENT_CONFIG };
  return {
    timezone: str(row.timezone) || DEFAULT_ACHIEVEMENT_CONFIG.timezone,
    checkinBase: int(row.checkin_base),
    streakStep: int(row.streak_step),
    streakCap: int(row.streak_cap),
    gachaCost: int(row.gacha_cost),
    pityThreshold: int(row.pity_threshold),
    duplicateSnowflakes: int(row.duplicate_snowflakes),
    announceChannelId: str(row.announce_channel_id),
    panel: parsePanel(row.panel_json),
  };
}

function parsePanel(value: string): AchievementConfig['panel'] {
  try {
    return normalizePanelConfig(JSON.parse(value));
  } catch {
    return normalizePanelConfig(null);
  }
}

function toAchievement(row: AchievementRow): AchievementDefinition {
  return {
    id: row.id,
    guildId: row.guild_id,
    name: row.name,
    description: row.description,
    conditionDescription: row.condition_description,
    roleId: row.role_id,
    rewardSnowflakes: int(row.reward_snowflakes),
    matchMode: row.match_mode === 'any' ? 'any' : 'all',
    conditions: parseConditions(row.conditions_json),
    enabled: bool(row.enabled),
    sort: int(row.sort),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUser(row: UserRow): AchievementUserRecord {
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    displayName: row.display_name,
    balance: int(row.balance),
    totalEarned: int(row.total_earned),
    totalSpent: int(row.total_spent),
    messages: int(row.messages),
    checkinCount: int(row.checkin_count),
    checkinStreak: int(row.checkin_streak),
    lastCheckinDay: row.last_checkin_day,
    gachaRolls: int(row.gacha_rolls),
    pityCounter: int(row.pity_counter),
    firstSeenAt: row.first_seen_at,
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
  };
}

function toGacha(row: GachaRow): GachaItem {
  const kind = row.kind === 'achievement' || row.kind === 'role' || row.kind === 'empty' ? row.kind : 'snowflakes';
  return {
    id: row.id,
    guildId: row.guild_id,
    kind,
    label: row.label,
    weight: int(row.weight),
    stock: nullableInt(row.stock),
    snowflakes: int(row.snowflakes),
    achievementId: row.achievement_id,
    roleId: row.role_id,
    durationDays: int(row.duration_days),
    duplicateSnowflakes: int(row.duplicate_snowflakes),
    enabled: bool(row.enabled),
    sort: int(row.sort),
  };
}

function toShop(row: ShopRow): ShopItem {
  return {
    id: row.id,
    guildId: row.guild_id,
    name: row.name,
    description: row.description,
    roleId: row.role_id,
    price: int(row.price),
    durationDays: int(row.duration_days),
    stock: nullableInt(row.stock),
    enabled: bool(row.enabled),
    sort: int(row.sort),
  };
}

function toGrant(row: GrantRow): RoleGrant {
  const source: RoleGrantSource =
    row.source === 'gacha' || row.source === 'shop' || row.source === 'manual' || row.source === 'claim'
      ? row.source
      : 'achievement';
  const status: RoleGrantStatus =
    row.status === 'granted' || row.status === 'failed' || row.status === 'revoked' || row.status === 'expired'
      ? row.status
      : 'pending';
  return {
    id: row.id,
    guildId: row.guild_id,
    userId: row.user_id,
    roleId: row.role_id,
    roleName: row.role_name,
    source,
    sourceId: row.source_id,
    expiresAt: row.expires_at,
    status,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CLAIM_SELECT = `SELECT c.*,
  (SELECT COUNT(*) FROM role_grants g
    WHERE g.guild_id = c.guild_id AND g.source = 'claim' AND g.source_id = c.id AND g.status = 'granted') AS granted_count,
  (SELECT COUNT(*) FROM role_grants g
    WHERE g.guild_id = c.guild_id AND g.source = 'claim' AND g.source_id = c.id AND g.status = 'pending') AS pending_count
FROM role_claims c`;

function toRoleClaim(row: RoleClaimRow): RoleClaim {
  return {
    id: row.id,
    guildId: row.guild_id,
    roleId: row.role_id,
    label: row.label,
    description: row.description,
    conditionType: isRoleClaimConditionType(row.condition_type) ? row.condition_type : 'none',
    conditionKey: row.condition_key,
    conditionValue: int(row.condition_value),
    capacity: nullableInt(row.capacity),
    durationDays: int(row.duration_days),
    enabled: bool(row.enabled),
    sort: int(row.sort),
    grantedCount: int(row.granted_count),
    pendingCount: int(row.pending_count),
    panelChannelId: row.panel_channel_id ?? '',
    panelMessageId: row.panel_message_id ?? '',
    panelTitle: row.panel_title ?? '',
    panelDescription: row.panel_description ?? '',
    panelFooter: row.panel_footer ?? '',
    panelClaimLabel: row.panel_claim_label ?? '',
    panelDropLabel: row.panel_drop_label ?? '',
  };
}

export class AchievementStore {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.#db = db;
  }

  async getSettings(guildId: string): Promise<AchievementConfig> {
    const row = await this.#db
      .prepare('SELECT timezone, checkin_base, streak_step, streak_cap, gacha_cost, pity_threshold, duplicate_snowflakes, announce_channel_id, panel_json FROM achievement_settings WHERE guild_id = ?')
      .bind(guildId)
      .first<SettingsRow>();
    return toSettings(row);
  }

  async saveSettings(guildId: string, config: AchievementConfig, now: string): Promise<AchievementConfig> {
    await this.#db
      .prepare(
        `INSERT INTO achievement_settings
           (guild_id, timezone, checkin_base, streak_step, streak_cap, gacha_cost, pity_threshold, duplicate_snowflakes, announce_channel_id, panel_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (guild_id) DO UPDATE SET
           timezone = excluded.timezone,
           checkin_base = excluded.checkin_base,
           streak_step = excluded.streak_step,
           streak_cap = excluded.streak_cap,
           gacha_cost = excluded.gacha_cost,
           pity_threshold = excluded.pity_threshold,
           duplicate_snowflakes = excluded.duplicate_snowflakes,
           announce_channel_id = excluded.announce_channel_id,
           panel_json = excluded.panel_json,
           updated_at = excluded.updated_at`,
      )
      .bind(
        guildId,
        config.timezone,
        config.checkinBase,
        config.streakStep,
        config.streakCap,
        config.gachaCost,
        config.pityThreshold,
        config.duplicateSnowflakes,
        config.announceChannelId,
        JSON.stringify(config.panel),
        now,
        now,
      )
      .run();
    return { ...config };
  }

  async listAchievements(guildId: string, includeDisabled: boolean): Promise<AchievementDefinition[]> {
    const where = includeDisabled ? 'guild_id = ?' : 'guild_id = ? AND enabled = 1';
    const { results } = await this.#db
      .prepare(`SELECT * FROM achievements WHERE ${where} ORDER BY sort ASC, created_at ASC`)
      .bind(guildId)
      .all<AchievementRow>();
    return (results ?? []).map(toAchievement);
  }

  async findAchievement(guildId: string, id: string): Promise<AchievementDefinition | null> {
    const row = await this.#db
      .prepare('SELECT * FROM achievements WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<AchievementRow>();
    return row === null ? null : toAchievement(row);
  }

  async insertAchievement(definition: AchievementDefinition): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO achievements
           (id, guild_id, name, description, condition_description, role_id, reward_snowflakes, match_mode, conditions_json, enabled, sort, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        definition.id,
        definition.guildId,
        definition.name,
        definition.description,
        definition.conditionDescription,
        definition.roleId,
        definition.rewardSnowflakes,
        definition.matchMode,
        JSON.stringify(definition.conditions),
        definition.enabled ? 1 : 0,
        definition.sort,
        definition.createdAt,
        definition.updatedAt,
      )
      .run();
  }

  async updateAchievement(definition: AchievementDefinition): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE achievements SET
           name = ?, description = ?, condition_description = ?, role_id = ?, reward_snowflakes = ?, match_mode = ?,
           conditions_json = ?, enabled = ?, sort = ?, updated_at = ?
         WHERE id = ? AND guild_id = ?`,
      )
      .bind(
        definition.name,
        definition.description,
        definition.conditionDescription,
        definition.roleId,
        definition.rewardSnowflakes,
        definition.matchMode,
        JSON.stringify(definition.conditions),
        definition.enabled ? 1 : 0,
        definition.sort,
        definition.updatedAt,
        definition.id,
        definition.guildId,
      )
      .run();
  }

  async deleteAchievement(guildId: string, id: string): Promise<void> {
    await this.#db.prepare('DELETE FROM achievements WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
  }

  async listUnlocks(guildId: string, userId: string): Promise<AchievementUnlock[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT u.achievement_id, COALESCE(a.name, '') AS name, u.source, u.unlocked_at
           FROM achievement_unlocks u
           LEFT JOIN achievements a ON a.id = u.achievement_id AND a.guild_id = u.guild_id
          WHERE u.guild_id = ? AND u.user_id = ?
          ORDER BY u.unlocked_at DESC`,
      )
      .bind(guildId, userId)
      .all<{ achievement_id: string; name: string; source: string; unlocked_at: string }>();
    return (results ?? []).map((row) => ({
      achievementId: row.achievement_id,
      name: row.name,
      source: row.source,
      unlockedAt: row.unlocked_at,
    }));
  }

  async isUnlocked(guildId: string, userId: string, achievementId: string): Promise<boolean> {
    const row = await this.#db
      .prepare('SELECT achievement_id FROM achievement_unlocks WHERE guild_id = ? AND user_id = ? AND achievement_id = ?')
      .bind(guildId, userId, achievementId)
      .first<{ achievement_id: string }>();
    return row !== null;
  }

  async countUnlocks(guildId: string, userId: string): Promise<number> {
    const row = await this.#db
      .prepare('SELECT COUNT(*) AS n FROM achievement_unlocks WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .first<{ n: number }>();
    return int(row?.n);
  }

  async insertUnlock(guildId: string, userId: string, achievementId: string, source: string, now: string): Promise<void> {
    await this.#db
      .prepare('INSERT OR IGNORE INTO achievement_unlocks (guild_id, user_id, achievement_id, source, unlocked_at) VALUES (?, ?, ?, ?, ?)')
      .bind(guildId, userId, achievementId, source, now)
      .run();
  }

  async ensureUser(guildId: string, userId: string, displayName: string, now: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT OR IGNORE INTO achievement_users
           (guild_id, user_id, display_name, balance, total_earned, total_spent, messages, checkin_count, checkin_streak,
            last_checkin_day, gacha_rolls, pity_counter, first_seen_at, joined_at, updated_at)
         VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, '', 0, 0, ?, ?, ?)`,
      )
      .bind(guildId, userId, displayName, now, now, now)
      .run();
    if (displayName !== '') {
      await this.#db
        .prepare('UPDATE achievement_users SET display_name = ?, updated_at = ? WHERE guild_id = ? AND user_id = ? AND display_name <> ?')
        .bind(displayName, now, guildId, userId, displayName)
        .run();
    }
  }

  async getUser(guildId: string, userId: string): Promise<AchievementUserRecord | null> {
    const row = await this.#db
      .prepare('SELECT * FROM achievement_users WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .first<UserRow>();
    return row === null ? null : toUser(row);
  }

  async listUsers(guildId: string, query: string, limit: number): Promise<AchievementUserRecord[]> {
    const like = '%' + query.trim() + '%';
    const { results } = await this.#db
      .prepare(
        `SELECT * FROM achievement_users
          WHERE guild_id = ? AND (? = '' OR user_id LIKE ? OR display_name LIKE ?)
          ORDER BY balance DESC, updated_at DESC
          LIMIT ?`,
      )
      .bind(guildId, query.trim(), like, like, Math.max(1, Math.min(limit, 200)))
      .all<UserRow>();
    return (results ?? []).map(toUser);
  }

  async recordMessage(
    guildId: string,
    userId: string,
    displayName: string,
    channelId: string,
    keywords: readonly string[],
    now: string,
  ): Promise<void> {
    const statements: SqlStatement[] = [];
    statements.push(
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO achievement_users
             (guild_id, user_id, display_name, balance, total_earned, total_spent, messages, checkin_count, checkin_streak,
              last_checkin_day, gacha_rolls, pity_counter, first_seen_at, joined_at, updated_at)
           VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, '', 0, 0, ?, ?, ?)`,
        )
        .bind(guildId, userId, displayName, now, now, now),
    );
    statements.push(
      this.#db
        .prepare(
          `UPDATE achievement_users SET
             messages = messages + 1,
             display_name = CASE WHEN ? = '' THEN display_name ELSE ? END,
             updated_at = ?
           WHERE guild_id = ? AND user_id = ?`,
        )
        .bind(displayName, displayName, now, guildId, userId),
    );
    if (channelId !== '') {
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO achievement_channel_stats (guild_id, user_id, channel_id, messages)
             VALUES (?, ?, ?, 1)
             ON CONFLICT (guild_id, user_id, channel_id) DO UPDATE SET messages = messages + 1`,
          )
          .bind(guildId, userId, channelId),
      );
    }
    for (const keyword of keywords) {
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO achievement_keyword_stats (guild_id, user_id, keyword, messages)
             VALUES (?, ?, ?, 1)
             ON CONFLICT (guild_id, user_id, keyword) DO UPDATE SET messages = messages + 1`,
          )
          .bind(guildId, userId, keyword),
      );
    }
    await this.#db.batch(statements);
  }

  async getChannelMessages(guildId: string, userId: string): Promise<Map<string, number>> {
    const { results } = await this.#db
      .prepare('SELECT channel_id, messages FROM achievement_channel_stats WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .all<{ channel_id: string; messages: number }>();
    const map = new Map<string, number>();
    for (const row of results ?? []) map.set(row.channel_id, int(row.messages));
    return map;
  }

  async getKeywordMessages(guildId: string, userId: string): Promise<Map<string, number>> {
    const { results } = await this.#db
      .prepare('SELECT keyword, messages FROM achievement_keyword_stats WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .all<{ keyword: string; messages: number }>();
    const map = new Map<string, number>();
    for (const row of results ?? []) map.set(row.keyword, int(row.messages));
    return map;
  }

  async getCustomProgress(guildId: string, userId: string): Promise<Map<string, number>> {
    const { results } = await this.#db
      .prepare('SELECT progress_key, value FROM achievement_custom_progress WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .all<{ progress_key: string; value: number }>();
    const map = new Map<string, number>();
    for (const row of results ?? []) map.set(row.progress_key, int(row.value));
    return map;
  }

  async adjustBalance(
    guildId: string,
    userId: string,
    delta: number,
    reason: string,
    refId: string,
    balanceAfter: number,
    ledgerId: string,
    now: string,
  ): Promise<void> {
    const earned = delta > 0 ? delta : 0;
    const spent = delta < 0 ? -delta : 0;
    await this.#db.batch([
      this.#db
        .prepare(
          `UPDATE achievement_users SET
             balance = ?, total_earned = total_earned + ?, total_spent = total_spent + ?, updated_at = ?
           WHERE guild_id = ? AND user_id = ?`,
        )
        .bind(balanceAfter, earned, spent, now, guildId, userId),
      this.#db
        .prepare(
          'INSERT INTO wallet_ledger (id, guild_id, user_id, delta, balance_after, reason, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(ledgerId, guildId, userId, delta, balanceAfter, reason, refId, now),
    ]);
  }

  async listLedger(guildId: string, userId: string, limit = 50): Promise<LedgerEntry[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT delta, balance_after, reason, created_at FROM wallet_ledger
          WHERE guild_id = ? AND user_id = ?
          ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(guildId, userId, Math.max(1, Math.min(limit, 200)))
      .all<{ delta: number; balance_after: number; reason: string; created_at: string }>();
    return (results ?? []).map((row) => ({
      delta: int(row.delta),
      balanceAfter: int(row.balance_after),
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  async applyCheckIn(
    guildId: string,
    userId: string,
    day: string,
    streak: number,
    reward: number,
    balanceAfter: number,
    ledgerId: string,
    now: string,
  ): Promise<void> {
    await this.#db.batch([
      this.#db
        .prepare(
          `UPDATE achievement_users SET
             balance = ?, total_earned = total_earned + ?,
             checkin_count = checkin_count + 1, checkin_streak = ?, last_checkin_day = ?, updated_at = ?
           WHERE guild_id = ? AND user_id = ?`,
        )
        .bind(balanceAfter, reward, streak, day, now, guildId, userId),
      this.#db
        .prepare('INSERT INTO checkins (guild_id, user_id, day, streak, reward, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(guildId, userId, day, streak, reward, now),
      this.#db
        .prepare(
          'INSERT INTO wallet_ledger (id, guild_id, user_id, delta, balance_after, reason, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(ledgerId, guildId, userId, reward, balanceAfter, '签到', 'checkin:' + day, now),
    ]);
  }

  async listGacha(guildId: string): Promise<GachaItem[]> {
    const { results } = await this.#db
      .prepare('SELECT * FROM gacha_items WHERE guild_id = ? ORDER BY sort ASC, id ASC')
      .bind(guildId)
      .all<GachaRow>();
    return (results ?? []).map(toGacha);
  }

  async findGacha(guildId: string, id: string): Promise<GachaItem | null> {
    const row = await this.#db
      .prepare('SELECT * FROM gacha_items WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<GachaRow>();
    return row === null ? null : toGacha(row);
  }

  async insertGacha(item: GachaItem): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO gacha_items
           (id, guild_id, kind, label, weight, stock, snowflakes, achievement_id, role_id, duration_days, duplicate_snowflakes, enabled, sort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        item.id,
        item.guildId,
        item.kind,
        item.label,
        item.weight,
        item.stock,
        item.snowflakes,
        item.achievementId,
        item.roleId,
        item.durationDays,
        item.duplicateSnowflakes,
        item.enabled ? 1 : 0,
        item.sort,
      )
      .run();
  }

  async updateGacha(item: GachaItem): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE gacha_items SET
           kind = ?, label = ?, weight = ?, stock = ?, snowflakes = ?, achievement_id = ?, role_id = ?,
           duration_days = ?, duplicate_snowflakes = ?, enabled = ?, sort = ?
         WHERE id = ? AND guild_id = ?`,
      )
      .bind(
        item.kind,
        item.label,
        item.weight,
        item.stock,
        item.snowflakes,
        item.achievementId,
        item.roleId,
        item.durationDays,
        item.duplicateSnowflakes,
        item.enabled ? 1 : 0,
        item.sort,
        item.id,
        item.guildId,
      )
      .run();
  }

  async deleteGacha(guildId: string, id: string): Promise<void> {
    await this.#db.prepare('DELETE FROM gacha_items WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
  }

  async decrementGachaStock(guildId: string, id: string): Promise<void> {
    await this.#db
      .prepare('UPDATE gacha_items SET stock = stock - 1 WHERE guild_id = ? AND id = ? AND stock IS NOT NULL AND stock > 0')
      .bind(guildId, id)
      .run();
  }

  async applyGacha(
    guildId: string,
    userId: string,
    cost: number,
    balanceAfter: number,
    pityAfter: number,
    roll: GachaRollRow,
  ): Promise<void> {
    await this.#db.batch([
      this.#db
        .prepare(
          `UPDATE achievement_users SET
             balance = ?, total_spent = total_spent + ?, gacha_rolls = gacha_rolls + 1,
             pity_counter = ?, updated_at = ?
           WHERE guild_id = ? AND user_id = ?`,
        )
        .bind(balanceAfter, cost, pityAfter, roll.createdAt, guildId, userId),
      this.#db
        .prepare(
          'INSERT INTO wallet_ledger (id, guild_id, user_id, delta, balance_after, reason, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('ledger-' + roll.id, guildId, userId, -cost, balanceAfter, '抽奖', roll.id, roll.createdAt),
      this.#db
        .prepare(
          `INSERT INTO gacha_rolls
             (id, guild_id, user_id, cost, item_id, item_kind, item_label, outcome_json, pity_before, pity_after, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          roll.id,
          guildId,
          userId,
          cost,
          roll.itemId,
          roll.itemKind,
          roll.itemLabel,
          roll.outcomeJson,
          roll.pityBefore,
          roll.pityAfter,
          roll.createdAt,
        ),
    ]);
  }

  async listShop(guildId: string): Promise<ShopItem[]> {
    const { results } = await this.#db
      .prepare('SELECT * FROM shop_items WHERE guild_id = ? ORDER BY sort ASC, id ASC')
      .bind(guildId)
      .all<ShopRow>();
    return (results ?? []).map(toShop);
  }

  async findShop(guildId: string, id: string): Promise<ShopItem | null> {
    const row = await this.#db
      .prepare('SELECT * FROM shop_items WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<ShopRow>();
    return row === null ? null : toShop(row);
  }

  async insertShop(item: ShopItem): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO shop_items
           (id, guild_id, name, description, role_id, price, duration_days, stock, enabled, sort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        item.id,
        item.guildId,
        item.name,
        item.description,
        item.roleId,
        item.price,
        item.durationDays,
        item.stock,
        item.enabled ? 1 : 0,
        item.sort,
      )
      .run();
  }

  async updateShop(item: ShopItem): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE shop_items SET
           name = ?, description = ?, role_id = ?, price = ?, duration_days = ?, stock = ?, enabled = ?, sort = ?
         WHERE id = ? AND guild_id = ?`,
      )
      .bind(item.name, item.description, item.roleId, item.price, item.durationDays, item.stock, item.enabled ? 1 : 0, item.sort, item.id, item.guildId)
      .run();
  }

  async deleteShop(guildId: string, id: string): Promise<void> {
    await this.#db.prepare('DELETE FROM shop_items WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
  }

  async decrementShopStock(guildId: string, id: string): Promise<void> {
    await this.#db
      .prepare('UPDATE shop_items SET stock = stock - 1 WHERE guild_id = ? AND id = ? AND stock IS NOT NULL AND stock > 0')
      .bind(guildId, id)
      .run();
  }

  async incrementShopStock(guildId: string, id: string): Promise<void> {
    await this.#db
      .prepare('UPDATE shop_items SET stock = stock + 1 WHERE guild_id = ? AND id = ? AND stock IS NOT NULL')
      .bind(guildId, id)
      .run();
  }

  async listClaims(guildId: string, includeDisabled: boolean): Promise<RoleClaim[]> {
    const where = includeDisabled ? 'c.guild_id = ?' : 'c.guild_id = ? AND c.enabled = 1';
    const { results } = await this.#db
      .prepare(CLAIM_SELECT + ' WHERE ' + where + ' ORDER BY c.sort ASC, c.created_at ASC')
      .bind(guildId)
      .all<RoleClaimRow>();
    return (results ?? []).map(toRoleClaim);
  }

  async findClaim(guildId: string, id: string): Promise<RoleClaim | null> {
    const row = await this.#db
      .prepare(CLAIM_SELECT + ' WHERE c.guild_id = ? AND c.id = ?')
      .bind(guildId, id)
      .first<RoleClaimRow>();
    return row === null ? null : toRoleClaim(row);
  }

  async findClaimByRole(guildId: string, roleId: string): Promise<RoleClaim | null> {
    const row = await this.#db
      .prepare(CLAIM_SELECT + ' WHERE c.guild_id = ? AND c.role_id = ?')
      .bind(guildId, roleId)
      .first<RoleClaimRow>();
    return row === null ? null : toRoleClaim(row);
  }

  async insertClaim(claim: RoleClaim, createdAt: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO role_claims
           (id, guild_id, role_id, label, description, condition_type, condition_key, condition_value, capacity, duration_days, enabled, sort, created_at,
            panel_channel_id, panel_message_id, panel_title, panel_description, panel_footer,
            panel_claim_label, panel_drop_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        claim.id,
        claim.guildId,
        claim.roleId,
        claim.label,
        claim.description,
        claim.conditionType,
        claim.conditionKey,
        claim.conditionValue,
        claim.capacity,
        claim.durationDays,
        claim.enabled ? 1 : 0,
        claim.sort,
        createdAt,
        claim.panelChannelId,
        claim.panelMessageId,
        claim.panelTitle,
        claim.panelDescription,
        claim.panelFooter,
        claim.panelClaimLabel,
        claim.panelDropLabel,
      )
      .run();
  }

  async updateClaim(claim: RoleClaim): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE role_claims SET
           role_id = ?, label = ?, description = ?, condition_type = ?, condition_key = ?, condition_value = ?,
           capacity = ?, duration_days = ?, enabled = ?, sort = ?,
           panel_channel_id = ?, panel_title = ?, panel_description = ?, panel_footer = ?,
           panel_claim_label = ?, panel_drop_label = ?
         WHERE id = ? AND guild_id = ?`,
      )
      .bind(
        claim.roleId,
        claim.label,
        claim.description,
        claim.conditionType,
        claim.conditionKey,
        claim.conditionValue,
        claim.capacity,
        claim.durationDays,
        claim.enabled ? 1 : 0,
        claim.sort,
        claim.panelChannelId,
        claim.panelTitle,
        claim.panelDescription,
        claim.panelFooter,
        claim.panelClaimLabel,
        claim.panelDropLabel,
        claim.id,
        claim.guildId,
      )
      .run();
  }

  async deleteClaim(guildId: string, id: string): Promise<void> {
    await this.#db.prepare('DELETE FROM role_claims WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
  }

  /** 发布成功后只改消息 id；换频道时由服务层传空串，下次发布会重新建消息。 */
  async updateClaimMessage(guildId: string, id: string, messageId: string): Promise<void> {
    await this.#db
      .prepare('UPDATE role_claims SET panel_message_id = ? WHERE guild_id = ? AND id = ?')
      .bind(messageId, guildId, id)
      .run();
  }

  async listClaimRecords(guildId: string, claimId: string, limit: number): Promise<RoleGrant[]> {
    const capped = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 200)) : 200;
    const { results } = await this.#db
      .prepare(
        `SELECT * FROM role_grants
          WHERE guild_id = ? AND source = 'claim' AND source_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(guildId, claimId, capped)
      .all<GrantRow>();
    return (results ?? []).map(toGrant);
  }

  async findClaimGrant(guildId: string, userId: string, claimId: string): Promise<RoleGrant | null> {
    const row = await this.#db
      .prepare(
        `SELECT * FROM role_grants
          WHERE guild_id = ? AND user_id = ? AND source = 'claim' AND source_id = ?
            AND status IN ('pending', 'granted')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(guildId, userId, claimId)
      .first<GrantRow>();
    return row === null ? null : toGrant(row);
  }

  async insertClaimGrant(input: RoleGrantInput): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO role_grants
           (id, grant_key, guild_id, user_id, role_id, role_name, source, source_id, expires_at, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.grantKey,
        input.guildId,
        input.userId,
        input.roleId,
        input.roleName,
        input.source,
        input.sourceId,
        input.expiresAt,
        input.status,
        input.error,
        input.createdAt,
        input.updatedAt,
      )
      .run();
  }

  /**
   * 名额有限时把「还有没有位置」和写入放进同一条语句：并发抢最后一个名额只有一个能落行。
   * 落没落行靠回读判断，SqlStatement.run() 的返回值跨运行时形状不一致。
   */
  async insertClaimGrantWithinCapacity(input: RoleGrantInput, capacity: number | null): Promise<boolean> {
    const guard =
      capacity === null
        ? ''
        : `WHERE (SELECT COUNT(*) FROM role_grants
             WHERE guild_id = ? AND source = 'claim' AND source_id = ?
               AND status IN ('pending', 'granted')) < ?`;
    await this.#db
      .prepare(
        `INSERT INTO role_grants
           (id, grant_key, guild_id, user_id, role_id, role_name, source, source_id, expires_at, status, error, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ` + guard,
      )
      .bind(
        input.id,
        input.grantKey,
        input.guildId,
        input.userId,
        input.roleId,
        input.roleName,
        input.source,
        input.sourceId,
        input.expiresAt,
        input.status,
        input.error,
        input.createdAt,
        input.updatedAt,
        ...(capacity === null ? [] : [input.guildId, input.sourceId, capacity]),
      )
      .run();
    if (capacity === null) return true;
    return (await this.findClaimGrant(input.guildId, input.userId, input.sourceId)) !== null;
  }

  async insertRoleGrant(input: RoleGrantInput): Promise<void> {
    await this.#db
      .prepare(
        `INSERT OR IGNORE INTO role_grants
           (id, grant_key, guild_id, user_id, role_id, role_name, source, source_id, expires_at, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.grantKey,
        input.guildId,
        input.userId,
        input.roleId,
        input.roleName,
        input.source,
        input.sourceId,
        input.expiresAt,
        input.status,
        input.error,
        input.createdAt,
        input.updatedAt,
      )
      .run();
  }

  async findGrantByKey(grantKey: string): Promise<RoleGrant | null> {
    const row = await this.#db.prepare('SELECT * FROM role_grants WHERE grant_key = ?').bind(grantKey).first<GrantRow>();
    return row === null ? null : toGrant(row);
  }

  async getGrant(guildId: string, id: string): Promise<RoleGrant | null> {
    const row = await this.#db
      .prepare('SELECT * FROM role_grants WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<GrantRow>();
    return row === null ? null : toGrant(row);
  }

  async listGrants(guildId: string, userId: string): Promise<RoleGrant[]> {
    const { results } = await this.#db
      .prepare('SELECT * FROM role_grants WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100')
      .bind(guildId, userId)
      .all<GrantRow>();
    return (results ?? []).map(toGrant);
  }

  async listActiveRoleIds(guildId: string, userId: string, now: string): Promise<string[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT DISTINCT role_id FROM role_grants
          WHERE guild_id = ? AND user_id = ? AND status = 'granted'
            AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(guildId, userId, now)
      .all<{ role_id: string }>();
    return (results ?? []).map((row) => row.role_id);
  }

  async hasOtherActiveGrant(guildId: string, userId: string, roleId: string, excludingId: string, now: string): Promise<boolean> {
    const row = await this.#db
      .prepare(
        `SELECT id FROM role_grants
          WHERE guild_id = ? AND user_id = ? AND role_id = ? AND id <> ?
            AND status IN ('pending', 'granted')
            AND (expires_at IS NULL OR expires_at > ?)
          LIMIT 1`,
      )
      .bind(guildId, userId, roleId, excludingId, now)
      .first<{ id: string }>();
    return row !== null;
  }

  async updateGrantStatus(id: string, status: RoleGrantStatus, error: string, now: string): Promise<void> {
    await this.#db
      .prepare('UPDATE role_grants SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .bind(status, error, now, id)
      .run();
  }

  async listExpiredGrants(now: string, limit = 100): Promise<RoleGrant[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT * FROM role_grants
          WHERE status = 'granted' AND expires_at IS NOT NULL AND expires_at <= ?
          ORDER BY expires_at ASC LIMIT ?`,
      )
      .bind(now, Math.max(1, Math.min(limit, 500)))
      .all<GrantRow>();
    return (results ?? []).map(toGrant);
  }

  async revokeGrantsForRole(guildId: string, userId: string, roleId: string, now: string): Promise<void> {
    await this.#db
      .prepare(
        `UPDATE role_grants SET status = 'revoked', updated_at = ?
          WHERE guild_id = ? AND user_id = ? AND role_id = ? AND status IN ('pending', 'granted')`,
      )
      .bind(now, guildId, userId, roleId)
      .run();
  }

  async listGrantsForRole(guildId: string, userId: string, roleId: string): Promise<RoleGrant[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT * FROM role_grants
          WHERE guild_id = ? AND user_id = ? AND role_id = ? AND status IN ('pending', 'granted')
          ORDER BY created_at DESC`,
      )
      .bind(guildId, userId, roleId)
      .all<GrantRow>();
    return (results ?? []).map(toGrant);
  }

  async findGrantByRole(guildId: string, userId: string, roleId: string): Promise<RoleGrant | null> {
    const row = await this.#db
      .prepare(
        `SELECT * FROM role_grants
          WHERE guild_id = ? AND user_id = ? AND role_id = ? AND status IN ('pending', 'granted')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(guildId, userId, roleId)
      .first<GrantRow>();
    return row === null ? null : toGrant(row);
  }

  async hasProgressEvent(eventId: string): Promise<boolean> {
    const row = await this.#db
      .prepare('SELECT event_id FROM achievement_progress_events WHERE event_id = ?')
      .bind(eventId)
      .first<{ event_id: string }>();
    return row !== null;
  }

  async applyProgress(eventId: string, guildId: string, userId: string, key: string, delta: number, now: string): Promise<void> {
    await this.#db.batch([
      this.#db
        .prepare(
          'INSERT OR IGNORE INTO achievement_progress_events (event_id, guild_id, user_id, progress_key, delta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(eventId, guildId, userId, key, delta, now),
      this.#db
        .prepare(
          `INSERT INTO achievement_custom_progress (guild_id, user_id, progress_key, value, updated_at)
           SELECT ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM achievement_progress_events WHERE event_id = ? AND created_at = ?
            )
           ON CONFLICT (guild_id, user_id, progress_key) DO UPDATE SET
             value = achievement_custom_progress.value + excluded.value,
             updated_at = excluded.updated_at`,
        )
        .bind(guildId, userId, key, delta, now, eventId, now),
    ]);
  }
}
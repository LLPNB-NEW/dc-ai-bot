/**
 * 成就 / 雪花服务：所有会改余额、解锁、授角色的动作都在这里串行化。
 *
 * 设计约束：
 * - 每个用户的写操作走同一把锁，避免签到/抽奖/购买并发时余额漂移；
 * - 雪花只通过 adjustBalance / applyCheckIn / applyGacha 落账，三处都写 wallet_ledger；
 * - 身份组先记 pending 再调 Discord，失败保留 failed 记录供后台重试；
 * - 条件求值是纯函数，服务只负责把进度和记录拼起来。
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_ACHIEVEMENT_CONFIG,
  type AchievementConfig,
  type AchievementDefinition,
  type AchievementDefinitionInput,
  type AchievementOutcome,
  type AchievementPort,
  type AchievementProfile,
  type AchievementProgressLine,
  type AchievementUserDetail,
  type AchievementUserSummary,
  type DiscordRoleInfo,
  type GachaItem,
  type GachaItemInput,
  type GachaKind,
  type ObservedMessage,
  type RoleClaim,
  type RoleClaimInput,
  type RoleClaimPanel,
  type RoleClaimPanelInput,
  type RoleGrant,
  type ShopItem,
  type ShopItemInput,
} from '../../core/achievements/types';
import {
  conditionProgressLine,
  daysSince,
  evaluateConditions,
  normalizeConditions,
  normalizeMatchMode,
} from '../../core/achievements/conditions';
import { checkInReward, computeCheckIn, safeTimeZone } from '../../core/achievements/checkin';
import { normalizePanelConfig } from '../../core/achievements/panel';
import { claimBlockedReason, normalizeClaimPanelInput, normalizeRoleClaimInput } from '../../core/achievements/claim';
import { gachaKindLabel, planGachaRoll } from '../../core/achievements/gacha';
import {
  AchievementStore,
  type AchievementUserRecord,
  type GachaRollRow,
} from '../../workers/db/achievement-store';
import type { GuildMemberInfo } from '../../workers/discord/role-rest';

const DAY_MS = 86_400_000;
const MAX_SNOWFLAKES = 1_000_000_000;

export interface AchievementRoleClient {
  listRoles(guildId: string): Promise<DiscordRoleInfo[]>;
  getMember(guildId: string, userId: string): Promise<GuildMemberInfo>;
  grantRole(guildId: string, userId: string, roleId: string): Promise<void>;
  removeRole(guildId: string, userId: string, roleId: string): Promise<void>;
}

export interface AchievementServiceOptions {
  store: AchievementStore;
  roles?: AchievementRoleClient;
  send?: (channelId: string, content: string) => Promise<void>;
  now?: () => number;
  random?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
  /** 到期身份组清理间隔；0 关闭。默认 10 分钟。 */
  sweepIntervalMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value ?? fallback);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(numeric)));
}

function clampText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function isSnowflake(value: string): boolean {
  return /^\d{5,25}$/.test(value);
}

function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

function withPeriod(text: string): string {
  return /[。！？.!?]$/.test(text) ? text : text + '。';
}

export class AchievementService implements AchievementPort {
  readonly #store: AchievementStore;
  readonly #roles: AchievementRoleClient | undefined;
  readonly #send: ((channelId: string, content: string) => Promise<void>) | undefined;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #log: (level: 'info' | 'warn', message: string) => void;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #timer: ReturnType<typeof setInterval> | null;

  constructor(options: AchievementServiceOptions) {
    this.#store = options.store;
    this.#roles = options.roles;
    this.#send = options.send;
    this.#now = options.now ?? (() => Date.now());
    this.#random = options.random ?? Math.random;
    this.#log = options.log ?? ((level, message) => (level === 'warn' ? console.warn(message) : console.info(message)));
    const interval = options.sweepIntervalMs ?? 10 * 60_000;
    this.#timer =
      interval > 0
        ? setInterval(() => {
            void this.expireRoles().catch((error: unknown) => {
              this.#log('warn', '[achievements] 到期身份组清理失败：' + errorMessage(error));
            });
          }, interval)
        : null;
    this.#timer?.unref?.();
  }

  /** 停掉定时器；进程退出时调用。 */
  shutdown(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
  }

  available(guildId: string): boolean {
    return guildId.trim() !== '';
  }

  #id(prefix: string): string {
    return prefix + '-' + randomUUID();
  }

  #nowMs(): number {
    return this.#now();
  }

  #nowText(): string {
    return nowIso(this.#nowMs());
  }

  async #withUserLock<T>(guildId: string, userId: string, run: () => Promise<T>): Promise<T> {
    const key = guildId + ':' + userId;
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const current = previous.then(run, run);
    const tail: Promise<void> = current.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }

  async #ensureUser(guildId: string, userId: string, displayName: string): Promise<AchievementUserRecord> {
    const now = this.#nowText();
    await this.#store.ensureUser(guildId, userId, displayName, now);
    const record = await this.#store.getUser(guildId, userId);
    if (record === null) throw new Error('写入用户记录失败');
    return record;
  }

  async #progress(guildId: string, record: AchievementUserRecord) {
    const [channelMessages, keywordMessages, customProgress, roleIds, achievementsUnlocked] = await Promise.all([
      this.#store.getChannelMessages(guildId, record.userId),
      this.#store.getKeywordMessages(guildId, record.userId),
      this.#store.getCustomProgress(guildId, record.userId),
      this.#store.listActiveRoleIds(guildId, record.userId, this.#nowText()),
      this.#store.countUnlocks(guildId, record.userId),
    ]);
    return {
      messages: record.messages,
      channelMessages,
      keywordMessages,
      memberDays: daysSince(record.joinedAt || record.firstSeenAt, this.#nowMs()),
      roles: new Set(roleIds),
      checkinCount: record.checkinCount,
      checkinStreak: record.checkinStreak,
      snowflakesEarned: record.totalEarned,
      snowflakesSpent: record.totalSpent,
      gachaRolls: record.gachaRolls,
      achievementsUnlocked,
      customProgress,
    };
  }

  async #grantRoleLocked(
    guildId: string,
    userId: string,
    roleId: string,
    source: 'achievement' | 'gacha' | 'shop' | 'manual',
    sourceId: string,
    durationDays: number,
    roleName = '',
  ): Promise<AchievementOutcome> {
    if (roleId.trim() === '') return { ok: true, message: '这个奖励没有绑定身份组。' };
    if (this.#roles === undefined) {
      return { ok: false, message: '没有配置 DISCORD_BOT_TOKEN，暂时不能管理身份组。' };
    }
    const nowMs = this.#nowMs();
    const now = nowIso(nowMs);
    const grantKey = [guildId, userId, roleId, source, sourceId].join(':');
    const expiresAt = durationDays > 0 ? nowIso(nowMs + durationDays * DAY_MS) : null;
    const existing = await this.#store.findGrantByKey(grantKey);
    if (existing !== null && existing.status === 'granted') {
      return { ok: true, message: '这个身份组已经在发放记录里了。' };
    }
    if (existing === null) {
      await this.#store.insertRoleGrant({
        id: this.#id('grant'),
        grantKey,
        guildId,
        userId,
        roleId,
        roleName,
        source,
        sourceId,
        expiresAt,
        status: 'pending',
        error: '',
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await this.#store.updateGrantStatus(existing.id, 'pending', '', now);
    }
    const grant = existing ?? (await this.#store.findGrantByKey(grantKey));
    if (grant === null) return { ok: false, message: '身份组发放记录写入失败。' };
    try {
      await this.#roles.grantRole(guildId, userId, roleId);
      await this.#store.updateGrantStatus(grant.id, 'granted', '', this.#nowText());
      return { ok: true, message: '身份组已发放。' };
    } catch (error) {
      const message = errorMessage(error);
      await this.#store.updateGrantStatus(grant.id, 'failed', message.slice(0, 300), this.#nowText());
      this.#log('warn', '[achievements] 身份组发放失败 guild=' + guildId + ' user=' + userId + ' role=' + roleId + ' ' + message);
      return { ok: false, message: '身份组发放失败：' + message.slice(0, 160) };
    }
  }

  async #applyUnlockLocked(
    guildId: string,
    userId: string,
    definition: AchievementDefinition,
    source: string,
    record: AchievementUserRecord,
  ): Promise<AchievementUserRecord> {
    const now = this.#nowText();
    await this.#store.insertUnlock(guildId, userId, definition.id, source, now);
    let next = record;
    if (definition.rewardSnowflakes > 0) {
      next = await this.#adjustLocked(next, definition.rewardSnowflakes, '成就：' + definition.name, 'achievement:' + definition.id);
    }
    if (definition.roleId !== '') {
      const outcome = await this.#grantRoleLocked(
        guildId,
        userId,
        definition.roleId,
        'achievement',
        definition.id,
        0,
      );
      if (!outcome.ok) this.#log('warn', '[achievements] 成就身份组失败 ' + definition.name + '：' + outcome.message);
    }
    return next;
  }

  async #adjustLocked(
    record: AchievementUserRecord,
    delta: number,
    reason: string,
    refId: string,
  ): Promise<AchievementUserRecord> {
    const balanceAfter = record.balance + delta;
    if (balanceAfter < 0) throw new Error('雪花不够');
    await this.#store.adjustBalance(
      record.guildId,
      record.userId,
      delta,
      reason,
      refId,
      balanceAfter,
      this.#id('ledger'),
      this.#nowText(),
    );
    return {
      ...record,
      balance: balanceAfter,
      totalEarned: record.totalEarned + (delta > 0 ? delta : 0),
      totalSpent: record.totalSpent + (delta < 0 ? -delta : 0),
      updatedAt: this.#nowText(),
    };
  }

  /**
   * 反复求值直到没有新解锁：成就数条件会因为刚解锁的成就再次满足。
   * 每次只取第一个满足的，下一轮重新读进度，避免用过期快照连发。
   */
  async #evaluateLocked(
    guildId: string,
    userId: string,
    record: AchievementUserRecord,
    source: string,
  ): Promise<{ record: AchievementUserRecord; unlocked: string[] }> {
    let current = record;
    const unlocked: string[] = [];
    const seen = new Set((await this.#store.listUnlocks(guildId, userId)).map((line) => line.achievementId));
    for (let round = 0; round < 10; round += 1) {
      const achievements = await this.#store.listAchievements(guildId, false);
      if (achievements.length === 0) break;
      const progress = await this.#progress(guildId, current);
      const next = achievements.find(
        (definition) =>
          !seen.has(definition.id) &&
          evaluateConditions(definition.conditions, definition.matchMode, progress, false),
      );
      if (next === undefined) break;
      current = await this.#applyUnlockLocked(guildId, userId, next, source, current);
      seen.add(next.id);
      unlocked.push(next.name);
    }
    return { record: current, unlocked };
  }

  async #announce(guildId: string, userId: string, unlocked: readonly string[]): Promise<void> {
    if (unlocked.length === 0 || this.#send === undefined) return;
    const config = await this.#store.getSettings(guildId);
    if (config.announceChannelId === '') return;
    try {
      await this.#send(
        config.announceChannelId,
        '🎉 <@' + userId + '> 解锁成就：' + unlocked.join('、'),
      );
    } catch (error) {
      this.#log('warn', '[achievements] 成就公告发送失败：' + errorMessage(error));
    }
  }

  async profile(guildId: string, userId: string, displayName = ''): Promise<AchievementProfile> {
    return this.#withUserLock(guildId, userId, async () => {
      const record = await this.#ensureUser(guildId, userId, displayName);
      const [achievements, unlocks, progress] = await Promise.all([
        this.#store.listAchievements(guildId, false),
        this.#store.listUnlocks(guildId, userId),
        this.#progress(guildId, record),
      ]);
      const unlockedAt = new Map(unlocks.map((line) => [line.achievementId, line.unlockedAt]));
      const lines: AchievementProgressLine[] = achievements.map((definition) => ({
        achievementId: definition.id,
        name: definition.name,
        description: definition.description,
        conditionDescription: definition.conditionDescription,
        unlockedAt: unlockedAt.get(definition.id) ?? '',
        lines: definition.conditions.map((condition) => conditionProgressLine(condition, progress, false)),
      }));
      return {
        guildId,
        userId,
        displayName: record.displayName,
        balance: record.balance,
        checkinCount: record.checkinCount,
        checkinStreak: record.checkinStreak,
        messages: record.messages,
        unlockedCount: unlocks.length,
        totalAchievements: achievements.length,
        achievements: lines,
      };
    });
  }

  async describe(guildId: string, userId: string): Promise<string> {
    if (!this.available(guildId) || userId.trim() === '') return '';
    try {
      const profile = await this.profile(guildId, userId);
      const parts = [
        '雪花：' + profile.balance,
        '签到：累计 ' + profile.checkinCount + ' 天，连签 ' + profile.checkinStreak + ' 天',
        '成就：已解锁 ' + profile.unlockedCount + ' 个',
      ];
      return parts.join('\n').slice(0, 900);
    } catch (error) {
      this.#log('warn', '[achievements] 描述失败：' + errorMessage(error));
      return '';
    }
  }

  async checkIn(guildId: string, userId: string, displayName = ''): Promise<AchievementOutcome> {
    return this.#withUserLock(guildId, userId, async () => {
      const record = await this.#ensureUser(guildId, userId, displayName);
      const config = await this.#store.getSettings(guildId);
      const computation = computeCheckIn(record.lastCheckinDay, record.checkinStreak, this.#nowMs(), config.timezone);
      if (computation.already) {
        return { ok: false, message: '今天已经签到过了，明天再来。', balance: record.balance };
      }
      const reward = checkInReward(computation.streak, config.checkinBase, config.streakStep, config.streakCap);
      const balanceAfter = record.balance + reward;
      await this.#store.applyCheckIn(
        guildId,
        userId,
        computation.day,
        computation.streak,
        reward,
        balanceAfter,
        this.#id('ledger'),
        this.#nowText(),
      );
      const updated: AchievementUserRecord = {
        ...record,
        balance: balanceAfter,
        totalEarned: record.totalEarned + reward,
        checkinCount: record.checkinCount + 1,
        checkinStreak: computation.streak,
        lastCheckinDay: computation.day,
        updatedAt: this.#nowText(),
      };
      const evaluated = await this.#evaluateLocked(guildId, userId, updated, 'checkin');
      await this.#announce(guildId, userId, evaluated.unlocked);
      const suffix = evaluated.unlocked.length > 0 ? ' 解锁成就：' + evaluated.unlocked.join('、') : '';
      return {
        ok: true,
        message: '签到成功！获得 ' + reward + ' 雪花（连续 ' + computation.streak + ' 天），当前 ' + evaluated.record.balance + '。' + suffix,
        balance: evaluated.record.balance,
        unlocked: evaluated.unlocked,
      };
    });
  }

  async gacha(guildId: string, userId: string, displayName = ''): Promise<AchievementOutcome> {
    return this.#withUserLock(guildId, userId, async () => {
      let record = await this.#ensureUser(guildId, userId, displayName);
      const config = await this.#store.getSettings(guildId);
      if (record.balance < config.gachaCost) {
        return { ok: false, message: '雪花不够，抽一次要 ' + config.gachaCost + '，你还有 ' + record.balance + '。', balance: record.balance };
      }
      const items = await this.#store.listGacha(guildId);
      const plan = planGachaRoll(items, record.pityCounter, config.pityThreshold, this.#random);
      if (plan === null) {
        return { ok: false, message: '抽奖池里还没有可抽的东西，先让管理员配置。', balance: record.balance };
      }
      const item = items.find((candidate) => candidate.id === plan.itemId);
      if (item === undefined) {
        return { ok: false, message: '抽奖池配置有变化，再试一次。', balance: record.balance };
      }
      const cost = config.gachaCost;
      const balanceAfter = record.balance - cost;
      const rollId = this.#id('roll');
      const roll: GachaRollRow = {
        id: rollId,
        guildId,
        userId,
        cost,
        itemId: item.id,
        itemKind: item.kind,
        itemLabel: item.label,
        outcomeJson: JSON.stringify({ kind: item.kind, label: item.label, pity: plan.pityTriggered }),
        pityBefore: record.pityCounter,
        pityAfter: plan.pityAfter,
        createdAt: this.#nowText(),
      };
      await this.#store.applyGacha(guildId, userId, cost, balanceAfter, plan.pityAfter, roll);
      record = {
        ...record,
        balance: balanceAfter,
        totalSpent: record.totalSpent + cost,
        gachaRolls: record.gachaRolls + 1,
        pityCounter: plan.pityAfter,
        updatedAt: this.#nowText(),
      };
      if (item.stock !== null) await this.#store.decrementGachaStock(guildId, item.id);

      let resultText = '谢谢参与';
      let duplicated = false;
      if (item.kind === 'snowflakes') {
        const amount = Math.max(0, item.snowflakes);
        if (amount > 0) record = await this.#adjustLocked(record, amount, '抽奖：' + item.label, rollId);
        resultText = '抽到 ' + amount + ' 雪花';
      } else if (item.kind === 'achievement') {
        const definition = await this.#store.findAchievement(guildId, item.achievementId);
        if (definition === null) {
          const amount = Math.max(0, item.duplicateSnowflakes || config.duplicateSnowflakes);
          if (amount > 0) record = await this.#adjustLocked(record, amount, '抽奖补偿：' + item.label, rollId);
          resultText = '抽到已失效的成就，折算 ' + amount + ' 雪花';
        } else if (await this.#store.isUnlocked(guildId, userId, definition.id)) {
          duplicated = true;
          const amount = Math.max(0, item.duplicateSnowflakes || config.duplicateSnowflakes);
          if (amount > 0) record = await this.#adjustLocked(record, amount, '重复成就：' + definition.name, rollId);
          resultText = '成就「' + definition.name + '」已经有了，折算 ' + amount + ' 雪花';
        } else {
          record = await this.#applyUnlockLocked(guildId, userId, definition, 'gacha', record);
          resultText = '抽到成就「' + definition.name + '」';
        }
      } else if (item.kind === 'role') {
        const grant = await this.#grantRoleLocked(guildId, userId, item.roleId, 'gacha', rollId, item.durationDays, item.label);
        resultText = grant.ok ? '抽到身份组「' + (item.label || item.roleId) + '」' : '抽到身份组，但发放失败：' + grant.message;
      } else {
        resultText = item.label.trim() === '' ? '谢谢参与' : item.label;
      }

      const evaluated = await this.#evaluateLocked(guildId, userId, record, 'gacha');
      await this.#announce(guildId, userId, evaluated.unlocked);
      const suffix = evaluated.unlocked.length > 0 ? ' 同时解锁：' + evaluated.unlocked.join('、') : '';
      const pity = plan.pityTriggered ? '（保底触发）' : '';
      return {
        ok: true,
        message: '🎰 ' + resultText + pity + (duplicated ? '' : '') + '，余额 ' + evaluated.record.balance + '。' + suffix,
        balance: evaluated.record.balance,
        unlocked: evaluated.unlocked,
      };
    });
  }

  async shop(guildId: string): Promise<ShopItem[]> {
    const items = await this.#store.listShop(guildId);
    return items.filter((item) => item.enabled && (item.stock === null || item.stock > 0));
  }

  async buy(guildId: string, userId: string, itemRef: string, displayName = ''): Promise<AchievementOutcome> {
    const ref = itemRef.trim();
    if (ref === '') return { ok: false, message: '要买什么？打开 /xiaoxue 面板，在商店里选一件。' };
    return this.#withUserLock(guildId, userId, async () => {
      let record = await this.#ensureUser(guildId, userId, displayName);
      const items = await this.#store.listShop(guildId);
      const item =
        items.find((candidate) => candidate.id === ref) ??
        items.find((candidate) => candidate.name.trim().toLowerCase() === ref.toLowerCase());
      if (item === undefined) return { ok: false, message: '货架上没有「' + ref + '」。', balance: record.balance };
      if (!item.enabled) return { ok: false, message: '这个商品已经下架了。', balance: record.balance };
      if (item.stock !== null && item.stock <= 0) return { ok: false, message: '这个商品卖光了。', balance: record.balance };
      if (item.price > record.balance) {
        return { ok: false, message: '雪花不够，这个要 ' + item.price + '，你还有 ' + record.balance + '。', balance: record.balance };
      }
      const purchaseId = this.#id('purchase');
      record = await this.#adjustLocked(record, -item.price, '购买：' + item.name, purchaseId);
      if (item.stock !== null) await this.#store.decrementShopStock(guildId, item.id);
      const grant = await this.#grantRoleLocked(guildId, userId, item.roleId, 'shop', purchaseId, item.durationDays, item.name);
      if (!grant.ok) {
        record = await this.#adjustLocked(record, item.price, '购买失败退款：' + item.name, purchaseId);
        if (item.stock !== null) await this.#store.incrementShopStock(guildId, item.id);
        return { ok: false, message: '身份组发放失败，已退回 ' + item.price + ' 雪花：' + grant.message, balance: record.balance };
      }
      const evaluated = await this.#evaluateLocked(guildId, userId, record, 'shop');
      await this.#announce(guildId, userId, evaluated.unlocked);
      const duration = item.durationDays > 0 ? '（' + item.durationDays + ' 天）' : '（永久）';
      const suffix = evaluated.unlocked.length > 0 ? ' 同时解锁：' + evaluated.unlocked.join('、') : '';
      return {
        ok: true,
        message: '购买成功：' + item.name + duration + '，余额 ' + evaluated.record.balance + '。' + suffix,
        balance: evaluated.record.balance,
        unlocked: evaluated.unlocked,
      };
    });
  }

  async getConfig(guildId: string): Promise<AchievementConfig> {
    const config = await this.#store.getSettings(guildId);
    return { ...DEFAULT_ACHIEVEMENT_CONFIG, ...config, panel: normalizePanelConfig(config.panel) };
  }

  async saveConfig(guildId: string, config: AchievementConfig): Promise<AchievementConfig> {
    const normalized: AchievementConfig = {
      timezone: safeTimeZone(clampText(config.timezone, 64) || DEFAULT_ACHIEVEMENT_CONFIG.timezone),
      checkinBase: clampInt(config.checkinBase, 0, MAX_SNOWFLAKES, DEFAULT_ACHIEVEMENT_CONFIG.checkinBase),
      streakStep: clampInt(config.streakStep, 0, MAX_SNOWFLAKES, DEFAULT_ACHIEVEMENT_CONFIG.streakStep),
      streakCap: clampInt(config.streakCap, 0, MAX_SNOWFLAKES, DEFAULT_ACHIEVEMENT_CONFIG.streakCap),
      gachaCost: clampInt(config.gachaCost, 0, MAX_SNOWFLAKES, DEFAULT_ACHIEVEMENT_CONFIG.gachaCost),
      pityThreshold: clampInt(config.pityThreshold, 0, 10_000, DEFAULT_ACHIEVEMENT_CONFIG.pityThreshold),
      duplicateSnowflakes: clampInt(config.duplicateSnowflakes, 0, MAX_SNOWFLAKES, DEFAULT_ACHIEVEMENT_CONFIG.duplicateSnowflakes),
      announceChannelId: clampText(config.announceChannelId, 32),
      panel: normalizePanelConfig(config.panel),
    };
    return this.#store.saveSettings(guildId, normalized, this.#nowText());
  }

  async listAchievements(guildId: string, includeDisabled = false): Promise<AchievementDefinition[]> {
    return this.#store.listAchievements(guildId, includeDisabled);
  }

  async saveAchievement(guildId: string, input: AchievementDefinitionInput, id = ''): Promise<AchievementDefinition> {
    const name = clampText(input.name, 80);
    if (name === '') throw new Error('成就名称不能为空');
    const conditions = normalizeConditions(input.conditions);
    if (conditions.length === 0) throw new Error('至少要有一个有效条件');
    const now = this.#nowText();
    const existing = id.trim() === '' ? null : await this.#store.findAchievement(guildId, id.trim());
    const definition: AchievementDefinition = {
      id: existing?.id ?? this.#id('ach'),
      guildId,
      name,
      description: clampText(input.description, 500),
      conditionDescription: clampText(input.conditionDescription, 300),
      roleId: clampText(input.roleId, 32),
      rewardSnowflakes: clampInt(input.rewardSnowflakes, 0, MAX_SNOWFLAKES, 0),
      matchMode: normalizeMatchMode(input.matchMode),
      conditions,
      enabled: input.enabled !== false,
      sort: clampInt(input.sort, -10_000, 10_000, 0),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existing === null) await this.#store.insertAchievement(definition);
    else await this.#store.updateAchievement(definition);
    return definition;
  }

  async deleteAchievement(guildId: string, id: string): Promise<void> {
    await this.#store.deleteAchievement(guildId, id);
  }

  async listGacha(guildId: string): Promise<GachaItem[]> {
    return this.#store.listGacha(guildId);
  }

  async saveGachaItem(guildId: string, input: GachaItemInput, id = ''): Promise<GachaItem> {
    const kind: GachaKind =
      input.kind === 'achievement' || input.kind === 'role' || input.kind === 'empty' ? input.kind : 'snowflakes';
    const existing = id.trim() === '' ? null : await this.#store.findGacha(guildId, id.trim());
    const item: GachaItem = {
      id: existing?.id ?? this.#id('gacha'),
      guildId,
      kind,
      label: clampText(input.label, 80) || gachaKindLabel(kind),
      weight: clampInt(input.weight, 1, 1_000_000, 1),
      stock: input.stock === null ? null : clampInt(input.stock, 0, MAX_SNOWFLAKES, 0),
      snowflakes: clampInt(input.snowflakes, 0, MAX_SNOWFLAKES, 0),
      achievementId: clampText(input.achievementId, 64),
      roleId: clampText(input.roleId, 32),
      durationDays: clampInt(input.durationDays, 0, 3650, 0),
      duplicateSnowflakes: clampInt(input.duplicateSnowflakes, 0, MAX_SNOWFLAKES, 0),
      enabled: input.enabled !== false,
      sort: clampInt(input.sort, -10_000, 10_000, 0),
    };
    if (existing === null) await this.#store.insertGacha(item);
    else await this.#store.updateGacha(item);
    return item;
  }

  async deleteGachaItem(guildId: string, id: string): Promise<void> {
    await this.#store.deleteGacha(guildId, id);
  }

  async listShop(guildId: string): Promise<ShopItem[]> {
    return this.#store.listShop(guildId);
  }

  async saveShopItem(guildId: string, input: ShopItemInput, id = ''): Promise<ShopItem> {
    const name = clampText(input.name, 80);
    if (name === '') throw new Error('商品名称不能为空');
    const existing = id.trim() === '' ? null : await this.#store.findShop(guildId, id.trim());
    const item: ShopItem = {
      id: existing?.id ?? this.#id('shop'),
      guildId,
      name,
      description: clampText(input.description, 500),
      roleId: clampText(input.roleId, 32),
      price: clampInt(input.price, 0, MAX_SNOWFLAKES, 0),
      durationDays: clampInt(input.durationDays, 0, 3650, 0),
      stock: input.stock === null ? null : clampInt(input.stock, 0, MAX_SNOWFLAKES, 0),
      enabled: input.enabled !== false,
      sort: clampInt(input.sort, -10_000, 10_000, 0),
    };
    if (existing === null) await this.#store.insertShop(item);
    else await this.#store.updateShop(item);
    return item;
  }

  async deleteShopItem(guildId: string, id: string): Promise<void> {
    await this.#store.deleteShop(guildId, id);
  }

  async listClaims(guildId: string, includeDisabled = false): Promise<RoleClaim[]> {
    return this.#store.listClaims(guildId, includeDisabled);
  }

  async saveClaim(guildId: string, input: RoleClaimInput, id = ''): Promise<RoleClaim> {
    const normalized = normalizeRoleClaimInput(input);
    if (!isSnowflake(normalized.roleId)) throw new Error('身份组 ID 看起来不对。');
    const claimId = id.trim();
    const existing = claimId === '' ? null : await this.#store.findClaim(guildId, claimId);
    if (claimId !== '' && existing === null) throw new Error('找不到这条领取配置。');
    const conflict = await this.#store.findClaimByRole(guildId, normalized.roleId);
    if (conflict !== null && conflict.id !== (existing?.id ?? '')) {
      throw new Error('这个身份组已经有一条领取配置了。');
    }
    const claim: RoleClaim = {
      id: existing?.id ?? this.#id('claim'),
      guildId,
      ...normalized,
      grantedCount: existing?.grantedCount ?? 0,
      pendingCount: existing?.pendingCount ?? 0,
    };
    try {
      if (existing === null) await this.#store.insertClaim(claim, this.#nowText());
      else await this.#store.updateClaim(claim);
    } catch (error) {
      const raced = await this.#store.findClaimByRole(guildId, normalized.roleId);
      if (raced !== null && raced.id !== claim.id) throw new Error('这个身份组已经有一条领取配置了。');
      throw error;
    }
    return (await this.#store.findClaim(guildId, claim.id)) ?? claim;
  }

  async deleteClaim(guildId: string, id: string): Promise<void> {
    const claim = await this.#store.findClaim(guildId, id.trim());
    if (claim === null) throw new Error('找不到这条领取配置。');
    await this.#store.deleteClaim(guildId, claim.id);
    this.#log('info', '[achievements] 已删除领取配置 claim=' + claim.id);
  }

  async claimRole(guildId: string, userId: string, claimId: string, displayName = ''): Promise<AchievementOutcome> {
    const id = claimId.trim();
    if (id === '') return { ok: false, message: '要领取哪个身份组？打开面板看看领取列表。' };
    return this.#withUserLock(guildId, userId, async () => {
      const claim = await this.#store.findClaim(guildId, id);
      if (claim === null) return { ok: false, message: '找不到这条领取配置。' };
      if (!claim.enabled) return { ok: false, message: '这个身份组已经下架了。' };
      const record = await this.#ensureUser(guildId, userId, displayName);
      const progress = await this.#progress(guildId, record);
      const blocked = claimBlockedReason(claim, progress);
      if (blocked !== null) return { ok: false, message: blocked };
      if (await this.#store.findClaimGrant(guildId, userId, claim.id) !== null) {
        return { ok: false, message: '你已经领过这个身份组了。' };
      }
      const roles = this.#roles;
      if (roles === undefined) return { ok: false, message: '没有配置 DISCORD_BOT_TOKEN，暂时不能管理身份组。' };
      let roleName = '';
      try {
        const guildRoles = await roles.listRoles(guildId);
        const role = guildRoles.find((candidate) => candidate.id === claim.roleId);
        if (role === undefined) return { ok: false, message: '这个身份组已经不存在了。' };
        if (!role.assignable) {
          return { ok: false, message: '这个身份组不能发放：它是 @everyone、由集成托管，或层级高于机器人。' };
        }
        roleName = role.name;
      } catch (error) {
        this.#log('warn', '[achievements] 读取身份组失败 guild=' + guildId + ' ' + errorMessage(error));
      }
      const label = claim.label.trim() !== '' ? claim.label : roleName !== '' ? roleName : claim.roleId;
      const nowMs = this.#now();
      const now = nowIso(nowMs);
      const expiresAt = claim.durationDays > 0 ? nowIso(nowMs + claim.durationDays * DAY_MS) : null;
      const grantId = this.#id('grant');
      const grantKey = 'claim:' + claim.id + ':' + userId + ':' + claim.roleId + ':' + grantId;
      try {
        const inserted = await this.#store.insertClaimGrantWithinCapacity(
          {
            id: grantId,
            grantKey,
            guildId,
            userId,
            roleId: claim.roleId,
            roleName: label,
            source: 'claim',
            sourceId: claim.id,
            expiresAt,
            status: 'pending',
            error: '',
            createdAt: now,
            updatedAt: now,
          },
          claim.capacity,
        );
        if (!inserted) return { ok: false, message: '名额已经满了。' };
      } catch (error) {
        const raced = await this.#store.findClaimGrant(guildId, userId, claim.id);
        if (raced !== null) return { ok: false, message: '你已经领过这个身份组了。' };
        this.#log('warn', '[achievements] 领取记录写入失败 claim=' + claim.id + ' user=' + userId + ' ' + errorMessage(error));
        return { ok: false, message: '领取记录写入失败，稍后再试。' };
      }
      try {
        await roles.grantRole(guildId, userId, claim.roleId);
        await this.#store.updateGrantStatus(grantId, 'granted', '', this.#nowText());
        return {
          ok: true,
          message:
            claim.durationDays > 0
              ? '已领取身份组「' + label + '」，' + claim.durationDays + ' 天后到期。'
              : '已领取身份组「' + label + '」，永久有效。',
        };
      } catch (error) {
        const message = errorMessage(error);
        await this.#store.updateGrantStatus(grantId, 'failed', message.slice(0, 300), this.#nowText());
        this.#log(
          'warn',
          '[achievements] 领取身份组失败 guild=' + guildId + ' user=' + userId + ' role=' + claim.roleId + ' ' + message,
        );
        return { ok: false, message: withPeriod('身份组发放失败：' + message.slice(0, 160)) };
      }
    });
  }

  async dropClaim(guildId: string, userId: string, claimId: string): Promise<AchievementOutcome> {
    const id = claimId.trim();
    if (id === '') return { ok: false, message: '要退还哪个身份组？打开面板看看已领取列表。' };
    return this.#withUserLock(guildId, userId, async () => {
      const claim = await this.#store.findClaim(guildId, id);
      const grant = await this.#store.findClaimGrant(guildId, userId, id);
      if (grant === null) {
        return { ok: false, message: claim === null ? '找不到这条领取配置。' : '你还没领过这个身份组。' };
      }
      if (grant.status === 'pending') return { ok: false, message: '还在发放中，稍后再试。' };
      const label = (claim?.label ?? grant.roleName) || grant.roleId;
      const now = this.#nowText();
      const stillActive = await this.#store.hasOtherActiveGrant(guildId, userId, grant.roleId, grant.id, now);
      if (!stillActive) {
        const roles = this.#roles;
        if (roles === undefined) return { ok: false, message: '没有配置 DISCORD_BOT_TOKEN，暂时不能管理身份组。' };
        try {
          await roles.removeRole(guildId, userId, grant.roleId);
        } catch (error) {
          return { ok: false, message: withPeriod('退还失败：' + errorMessage(error).slice(0, 160)) };
        }
      }
      await this.#store.updateGrantStatus(grant.id, 'revoked', '', this.#nowText());
      return {
        ok: true,
        message: stillActive
          ? '已退还身份组「' + label + '」，但还有其它来源在生效，身份组保留。'
          : '已退还身份组「' + label + '」。',
      };
    });
  }

  async listClaimRecords(guildId: string, claimId: string, limit: number): Promise<RoleGrant[]> {
    return this.#store.listClaimRecords(guildId, claimId.trim(), clampInt(limit, 1, 200, 100));
  }

  async getClaimPanel(guildId: string): Promise<RoleClaimPanel | null> {
    return this.#store.readClaimPanel(guildId);
  }

  async saveClaimPanel(guildId: string, input: RoleClaimPanelInput, messageId?: string): Promise<RoleClaimPanel> {
    const normalized = normalizeClaimPanelInput(input);
    if (normalized.channelId !== '' && !isSnowflake(normalized.channelId)) throw new Error('频道 ID 看起来不对。');
    const existing = await this.#store.readClaimPanel(guildId);
    const keepsMessage = existing !== null && existing.channelId === normalized.channelId;
    const panel: RoleClaimPanel = {
      guildId,
      ...normalized,
      messageId:
        messageId !== undefined
          ? messageId.trim().slice(0, 32)
          : keepsMessage
            ? existing.messageId
            : '',
      updatedAt: this.#nowText(),
    };
    await this.#store.upsertClaimPanel(panel);
    this.#log(
      'info',
      '[achievements] 常驻领取消息设置已保存 guild=' + guildId + ' channel=' + (panel.channelId === '' ? '未填' : panel.channelId) + ' message=' + (panel.messageId === '' ? '无' : panel.messageId),
    );
    return panel;
  }

  async listUsers(guildId: string, query: string, limit: number): Promise<AchievementUserSummary[]> {
    return this.#store.listUsers(guildId, query, limit);
  }

  async getUser(guildId: string, userId: string): Promise<AchievementUserDetail | null> {
    const record = await this.#store.getUser(guildId, userId);
    if (record === null) return null;
    const [unlocks, grants, ledger] = await Promise.all([
      this.#store.listUnlocks(guildId, userId),
      this.#store.listGrants(guildId, userId),
      this.#store.listLedger(guildId, userId, 50),
    ]);
    return { ...record, unlocks, grants, ledger };
  }

  async adjustSnowflakes(guildId: string, userId: string, delta: number, reason: string): Promise<AchievementOutcome> {
    const amount = Math.trunc(delta);
    if (!Number.isFinite(amount) || amount === 0) return { ok: false, message: '调整数量必须是非零整数。' };
    if (Math.abs(amount) > MAX_SNOWFLAKES) return { ok: false, message: '调整数量太大了。' };
    return this.#withUserLock(guildId, userId, async () => {
      let record = await this.#ensureUser(guildId, userId, '');
      if (record.balance + amount < 0) {
        return { ok: false, message: '扣完会变成负数，当前余额 ' + record.balance + '。', balance: record.balance };
      }
      record = await this.#adjustLocked(record, amount, clampText(reason, 100) || '管理员调整', this.#id('manual'));
      return { ok: true, message: '已调整 ' + (amount > 0 ? '+' : '') + amount + '，当前 ' + record.balance + '。', balance: record.balance };
    });
  }

  async grantAchievement(guildId: string, userId: string, achievementId: string): Promise<AchievementOutcome> {
    return this.#withUserLock(guildId, userId, async () => {
      let record = await this.#ensureUser(guildId, userId, '');
      const definition = await this.#store.findAchievement(guildId, achievementId);
      if (definition === null) return { ok: false, message: '找不到这个成就。', balance: record.balance };
      if (await this.#store.isUnlocked(guildId, userId, definition.id)) {
        return { ok: false, message: '这个成就已经解锁过了。', balance: record.balance };
      }
      record = await this.#applyUnlockLocked(guildId, userId, definition, 'manual', record);
      const evaluated = await this.#evaluateLocked(guildId, userId, record, 'manual');
      await this.#announce(guildId, userId, [definition.name, ...evaluated.unlocked]);
      const suffix = evaluated.unlocked.length > 0 ? ' 连带解锁：' + evaluated.unlocked.join('、') : '';
      return {
        ok: true,
        message: '已发放成就「' + definition.name + '」' + suffix,
        balance: evaluated.record.balance,
        unlocked: [definition.name, ...evaluated.unlocked],
      };
    });
  }

  async addProgress(input: import('../../core/achievements/types').AchievementProgressInput): Promise<AchievementOutcome> {
    const eventId = input.eventId.trim();
    const key = input.key.trim();
    const delta = Math.trunc(input.delta);
    if (eventId === '' || eventId.length > 120) return { ok: false, message: 'eventId 必须是 1-120 个字符。' };
    if (key === '' || key.length > 200) return { ok: false, message: '进度键必须是 1-200 个字符。' };
    if (!Number.isFinite(delta) || delta === 0) return { ok: false, message: 'delta 必须是非零整数。' };
    if (Math.abs(delta) > MAX_SNOWFLAKES) return { ok: false, message: 'delta 太大了。' };
    return this.#withUserLock(input.guildId, input.userId, async () => {
      if (await this.#store.hasProgressEvent(eventId)) {
        return { ok: true, message: '这个事件已经处理过了。' };
      }
      let record = await this.#ensureUser(input.guildId, input.userId, '');
      await this.#store.applyProgress(eventId, input.guildId, input.userId, key, delta, this.#nowText());
      const evaluated = await this.#evaluateLocked(input.guildId, input.userId, record, 'progress');
      record = evaluated.record;
      return {
        ok: true,
        message: '进度已记录。' + (evaluated.unlocked.length > 0 ? ' 解锁：' + evaluated.unlocked.join('、') : ''),
        balance: record.balance,
        unlocked: evaluated.unlocked,
      };
    });
  }

  async grantRole(guildId: string, userId: string, roleId: string, durationDays: number): Promise<AchievementOutcome> {
    if (!isSnowflake(roleId)) return { ok: false, message: '身份组 ID 看起来不对。' };
    return this.#withUserLock(guildId, userId, async () => {
      await this.#ensureUser(guildId, userId, '');
      return this.#grantRoleLocked(guildId, userId, roleId, 'manual', this.#id('manual'), Math.max(0, Math.trunc(durationDays)), '');
    });
  }

  async revokeRole(guildId: string, userId: string, roleId: string): Promise<AchievementOutcome> {
    if (this.#roles === undefined) return { ok: false, message: '没有配置 DISCORD_BOT_TOKEN，暂时不能管理身份组。' };
    return this.#withUserLock(guildId, userId, async () => {
      const grants = await this.#store.listGrantsForRole(guildId, userId, roleId);
      if (grants.length === 0) return { ok: false, message: '这个用户没有有效的身份组发放记录。' };
      try {
        await this.#roles!.removeRole(guildId, userId, roleId);
      } catch (error) {
        return { ok: false, message: '撤销失败：' + errorMessage(error).slice(0, 160) };
      }
      await this.#store.revokeGrantsForRole(guildId, userId, roleId, this.#nowText());
      return { ok: true, message: '已撤销身份组。' };
    });
  }

  async retryRoleGrant(guildId: string, grantId: string): Promise<AchievementOutcome> {
    if (this.#roles === undefined) return { ok: false, message: '没有配置 DISCORD_BOT_TOKEN，暂时不能管理身份组。' };
    const grant = await this.#store.getGrant(guildId, grantId);
    if (grant === null) return { ok: false, message: '找不到这条发放记录。' };
    if (grant.status !== 'failed' && grant.status !== 'pending') {
      return { ok: false, message: '这条记录不是失败状态，不需要重试。' };
    }
    return this.#withUserLock(guildId, grant.userId, async () => {
      try {
        await this.#roles!.grantRole(guildId, grant.userId, grant.roleId);
        await this.#store.updateGrantStatus(grant.id, 'granted', '', this.#nowText());
        return { ok: true, message: '身份组已补发。' };
      } catch (error) {
        const message = errorMessage(error);
        await this.#store.updateGrantStatus(grant.id, 'failed', message.slice(0, 300), this.#nowText());
        return { ok: false, message: '补发失败：' + message.slice(0, 160) };
      }
    });
  }

  async listRoles(guildId: string): Promise<DiscordRoleInfo[]> {
    if (this.#roles === undefined) return [];
    try {
      return await this.#roles.listRoles(guildId);
    } catch (error) {
      this.#log('warn', '[achievements] 读取身份组失败：' + errorMessage(error));
      return [];
    }
  }

  async expireRoles(): Promise<number> {
    if (this.#roles === undefined) return 0;
    const now = this.#nowText();
    const expired = await this.#store.listExpiredGrants(now);
    let count = 0;
    for (const grant of expired) {
      const stillActive = await this.#store.hasOtherActiveGrant(
        grant.guildId,
        grant.userId,
        grant.roleId,
        grant.id,
        now,
      );
      if (stillActive) {
        await this.#store.updateGrantStatus(grant.id, 'expired', '', now);
        count += 1;
        continue;
      }
      try {
        await this.#roles.removeRole(grant.guildId, grant.userId, grant.roleId);
        await this.#store.updateGrantStatus(grant.id, 'expired', '', now);
        count += 1;
      } catch (error) {
        this.#log(
          'warn',
          '[achievements] 到期身份组摘除失败 grant=' + grant.id + ' ' + errorMessage(error),
        );
      }
    }
    return count;
  }

  async observeMessage(message: ObservedMessage): Promise<void> {
    if (message.bot || !this.available(message.guildId)) return;
    const userId = message.userId.trim();
    const guildId = message.guildId.trim();
    if (userId === '' || guildId === '') return;
    await this.#ensureUser(guildId, userId, message.displayName);
    const achievements = await this.#store.listAchievements(guildId, false);
    const keywords = new Set<string>();
    for (const definition of achievements) {
      for (const condition of definition.conditions) {
        if (condition.type !== 'keyword_messages') continue;
        const key = (condition.key ?? '').trim();
        if (key !== '' && message.content.includes(key)) keywords.add(key);
      }
    }
    await this.#store.recordMessage(
      guildId,
      userId,
      message.displayName,
      message.channelId,
      [...keywords],
      this.#nowText(),
    );
    const record = await this.#store.getUser(guildId, userId);
    if (record === null) return;
    const evaluated = await this.#evaluateLocked(guildId, userId, record, 'message');
    if (evaluated.unlocked.length > 0) {
      await this.#announce(guildId, userId, evaluated.unlocked);
    }
  }
}

export function createAchievementService(options: AchievementServiceOptions): AchievementService {
  return new AchievementService(options);
}

/**
 * 成就 / 雪花：core 只认这些类型。Workers 与 Node 都会装配聊天和后台，
 * 所以这里不能 import node:*，也不能依赖数据库实现。
 */

export type AchievementMatchMode = 'all' | 'any';

export const ACHIEVEMENT_CONDITION_TYPES = [
  'messages',
  'channel_messages',
  'keyword_messages',
  'member_days',
  'has_role',
  'checkin_count',
  'checkin_streak',
  'snowflakes_earned',
  'snowflakes_spent',
  'gacha_rolls',
  'achievements_unlocked',
  'manual',
  'custom_progress',
] as const;

export type AchievementConditionType = (typeof ACHIEVEMENT_CONDITION_TYPES)[number];

export interface AchievementCondition {
  type: AchievementConditionType;
  /** 需要达到的数值；has_role / manual 只看键或是否手动发放。 */
  value: number;
  /** 频道 ID、关键词、身份组 ID、自定义进度键；不需要键的条件留空。 */
  key?: string;
}

export const ACHIEVEMENT_PANEL_FEATURES = ['checkin', 'profile', 'achievements', 'gacha', 'shop', 'claim'] as const;

export type AchievementPanelFeature = (typeof ACHIEVEMENT_PANEL_FEATURES)[number];

export interface AchievementPanelButton {
  feature: AchievementPanelFeature;
  label: string;
  enabled: boolean;
  order: number;
}

/** /xiaoxue 面板的外观与按钮；只影响展示，不改变经济规则。 */
export interface AchievementPanelConfig {
  enabled: boolean;
  title: string;
  description: string;
  footer: string;
  buttons: AchievementPanelButton[];
}

export const DEFAULT_ACHIEVEMENT_PANEL: AchievementPanelConfig = {
  enabled: true,
  title: '小雪花面板',
  description: '签到、看成就、抽奖、逛商店，都在这里。',
  footer: '',
  buttons: [
    { feature: 'checkin', label: '签到', enabled: true, order: 0 },
    { feature: 'profile', label: '我的资料', enabled: true, order: 10 },
    { feature: 'achievements', label: '成就', enabled: true, order: 20 },
    { feature: 'gacha', label: '抽奖', enabled: true, order: 30 },
    { feature: 'shop', label: '商店', enabled: true, order: 40 },
    { feature: 'claim', label: '领身份组', enabled: true, order: 50 },
  ],
};

export interface AchievementConfig {
  timezone: string;
  checkinBase: number;
  streakStep: number;
  streakCap: number;
  gachaCost: number;
  pityThreshold: number;
  duplicateSnowflakes: number;
  announceChannelId: string;
  panel: AchievementPanelConfig;
}

export const DEFAULT_ACHIEVEMENT_CONFIG: AchievementConfig = {
  timezone: 'Asia/Shanghai',
  checkinBase: 10,
  streakStep: 2,
  streakCap: 20,
  gachaCost: 100,
  pityThreshold: 20,
  duplicateSnowflakes: 50,
  announceChannelId: '',
  panel: DEFAULT_ACHIEVEMENT_PANEL,
};

export interface AchievementDefinition {
  id: string;
  guildId: string;
  name: string;
  /** 后台备注；不直接展示给玩家。 */
  description: string;
  /** 解锁后向玩家显示的条件说明；空串 = 不显示。 */
  conditionDescription: string;
  /** 解锁后授予的身份组；空串 = 不授角色。 */
  roleId: string;
  rewardSnowflakes: number;
  matchMode: AchievementMatchMode;
  conditions: AchievementCondition[];
  enabled: boolean;
  sort: number;
  createdAt: string;
  updatedAt: string;
}

export interface AchievementDefinitionInput {
  name: string;
  /** 后台备注；不直接展示给玩家。 */
  description: string;
  conditionDescription: string;
  roleId: string;
  rewardSnowflakes: number;
  matchMode: AchievementMatchMode;
  conditions: AchievementCondition[];
  enabled: boolean;
  sort: number;
}

export type GachaKind = 'snowflakes' | 'achievement' | 'role' | 'empty';

export interface GachaItem {
  id: string;
  guildId: string;
  kind: GachaKind;
  label: string;
  weight: number;
  /** null = 不限量。 */
  stock: number | null;
  snowflakes: number;
  achievementId: string;
  roleId: string;
  durationDays: number;
  duplicateSnowflakes: number;
  enabled: boolean;
  sort: number;
}

export interface GachaItemInput {
  kind: GachaKind;
  label: string;
  weight: number;
  stock: number | null;
  snowflakes: number;
  achievementId: string;
  roleId: string;
  durationDays: number;
  duplicateSnowflakes: number;
  enabled: boolean;
  sort: number;
}

export interface ShopItem {
  id: string;
  guildId: string;
  name: string;
  description: string;
  roleId: string;
  price: number;
  /** 0 = 永久。 */
  durationDays: number;
  /** null = 不限量。 */
  stock: number | null;
  enabled: boolean;
  sort: number;
}

export interface ShopItemInput {
  name: string;
  description: string;
  roleId: string;
  price: number;
  durationDays: number;
  stock: number | null;
  enabled: boolean;
  sort: number;
}

export type RoleGrantSource = 'achievement' | 'gacha' | 'shop' | 'claim' | 'manual';
export type RoleGrantStatus = 'pending' | 'granted' | 'failed' | 'revoked' | 'expired';

export interface RoleGrant {
  id: string;
  guildId: string;
  userId: string;
  roleId: string;
  roleName?: string;
  source: RoleGrantSource;
  sourceId: string;
  /** null = 永久。 */
  expiresAt: string | null;
  status: RoleGrantStatus;
  error: string;
  createdAt: string;
  updatedAt: string;
}

/** 领取身份组能用的门槛；none 表示不设条件，其余复用成就条件里的进度字段。 */
export const ROLE_CLAIM_CONDITION_TYPES = [
  'none',
  'messages',
  'member_days',
  'has_role',
  'checkin_count',
  'snowflakes_earned',
] as const;

export type RoleClaimConditionType = (typeof ROLE_CLAIM_CONDITION_TYPES)[number];

/** 一个可领取的身份组：和商店同形状，但不花雪花，且有「每人一份 + 可自助退还」的语义。 */
export interface RoleClaim {
  id: string;
  guildId: string;
  roleId: string;
  label: string;
  description: string;
  conditionType: RoleClaimConditionType;
  /** has_role 时是身份组 ID；其他条件留空。 */
  conditionKey: string;
  conditionValue: number;
  /** null = 不限名额；名额按 pending + granted 计。 */
  capacity: number | null;
  /** 0 = 永久。 */
  durationDays: number;
  enabled: boolean;
  sort: number;
  /** 已发放份数，只读；由仓储从 role_grants 统计。 */
  grantedCount: number;
  /** 正在发放（pending）份数，同样占名额，只读。 */
  pendingCount: number;
  /** 这条领取配置自己的常驻消息频道；空串 = 还没配。 */
  panelChannelId: string;
  /** 上次发布出来的消息 id；空串 = 还没发过，换频道时清空。 */
  panelMessageId: string;
  panelTitle: string;
  panelDescription: string;
  panelFooter: string;
  /** 按钮文案；空串 = 用「领取」「退还」。 */
  panelClaimLabel: string;
  panelDropLabel: string;
}

export interface RoleClaimInput {
  roleId: string;
  label: string;
  description: string;
  conditionType: RoleClaimConditionType;
  conditionKey: string;
  conditionValue: number;
  capacity: number | null;
  durationDays: number;
  enabled: boolean;
  sort: number;
  /** 常驻消息的频道与文案；文案留空表示用内置默认，消息 id 由发布后回写。 */
  panelChannelId: string;
  panelTitle: string;
  panelDescription: string;
  panelFooter: string;
  /** 按钮文案；空串 = 用「领取」「退还」。 */
  panelClaimLabel: string;
  panelDropLabel: string;
}

export interface AchievementUnlock {
  achievementId: string;
  name: string;
  source: string;
  unlockedAt: string;
}

export interface AchievementUserSummary {
  guildId: string;
  userId: string;
  displayName: string;
  balance: number;
  totalEarned: number;
  totalSpent: number;
  messages: number;
  checkinCount: number;
  checkinStreak: number;
  lastCheckinDay: string;
  gachaRolls: number;
  pityCounter: number;
  updatedAt: string;
}

export interface LedgerEntry {
  delta: number;
  balanceAfter: number;
  reason: string;
  createdAt: string;
}

export interface AchievementUserDetail extends AchievementUserSummary {
  unlocks: AchievementUnlock[];
  grants: RoleGrant[];
  ledger: LedgerEntry[];
}

export interface AchievementProgressLine {
  achievementId: string;
  name: string;
  description: string;
  conditionDescription: string;
  unlockedAt: string;
  lines: string[];
}

export interface AchievementProfile {
  guildId: string;
  userId: string;
  displayName: string;
  balance: number;
  checkinCount: number;
  checkinStreak: number;
  messages: number;
  unlockedCount: number;
  totalAchievements: number;
  achievements: AchievementProgressLine[];
}

export interface AchievementOutcome {
  ok: boolean;
  message: string;
  balance?: number;
  unlocked?: string[];
}

export interface AchievementProgressInput {
  guildId: string;
  userId: string;
  key: string;
  delta: number;
  eventId: string;
}

export interface DiscordRoleInfo {
  id: string;
  name: string;
  color: number;
  position: number;
  managed: boolean;
  /** bot 能否授予：非托管、非 @everyone、严格低于 bot 最高身份组。 */
  assignable: boolean;
}

/** 普通消息观察：只统计人类在服务器频道里的正文。 */
export interface ObservedMessage {
  guildId: string;
  userId: string;
  displayName: string;
  channelId: string;
  content: string;
  bot: boolean;
}

export interface AchievementPort {
  /** 这个 guild 是否启用成就（私聊 / 空 guild = false）。 */
  available(guildId: string): boolean;
  /** 给模型看的当前状态短描述。 */
  describe(guildId: string, userId: string): Promise<string>;
  profile(guildId: string, userId: string, displayName?: string): Promise<AchievementProfile>;
  checkIn(guildId: string, userId: string, displayName?: string): Promise<AchievementOutcome>;
  gacha(guildId: string, userId: string, displayName?: string): Promise<AchievementOutcome>;
  shop(guildId: string): Promise<ShopItem[]>;
  buy(guildId: string, userId: string, itemRef: string, displayName?: string): Promise<AchievementOutcome>;

  getConfig(guildId: string): Promise<AchievementConfig>;
  saveConfig(guildId: string, config: AchievementConfig): Promise<AchievementConfig>;
  listAchievements(guildId: string, includeDisabled?: boolean): Promise<AchievementDefinition[]>;
  saveAchievement(guildId: string, input: AchievementDefinitionInput, id?: string): Promise<AchievementDefinition>;
  deleteAchievement(guildId: string, id: string): Promise<void>;

  listGacha(guildId: string): Promise<GachaItem[]>;
  saveGachaItem(guildId: string, input: GachaItemInput, id?: string): Promise<GachaItem>;
  deleteGachaItem(guildId: string, id: string): Promise<void>;

  listShop(guildId: string): Promise<ShopItem[]>;
  saveShopItem(guildId: string, input: ShopItemInput, id?: string): Promise<ShopItem>;
  deleteShopItem(guildId: string, id: string): Promise<void>;

  listUsers(guildId: string, query: string, limit: number): Promise<AchievementUserSummary[]>;
  getUser(guildId: string, userId: string): Promise<AchievementUserDetail | null>;
  adjustSnowflakes(guildId: string, userId: string, delta: number, reason: string): Promise<AchievementOutcome>;
  grantAchievement(guildId: string, userId: string, achievementId: string): Promise<AchievementOutcome>;
  addProgress(input: AchievementProgressInput): Promise<AchievementOutcome>;

  grantRole(guildId: string, userId: string, roleId: string, durationDays: number): Promise<AchievementOutcome>;
  revokeRole(guildId: string, userId: string, roleId: string): Promise<AchievementOutcome>;
  retryRoleGrant(guildId: string, grantId: string): Promise<AchievementOutcome>;
  listRoles(guildId: string): Promise<DiscordRoleInfo[]>;

  listClaims(guildId: string, includeDisabled?: boolean): Promise<RoleClaim[]>;
  saveClaim(guildId: string, input: RoleClaimInput, id?: string): Promise<RoleClaim>;
  deleteClaim(guildId: string, id: string): Promise<void>;
  claimRole(guildId: string, userId: string, claimId: string, displayName?: string): Promise<AchievementOutcome>;
  dropClaim(guildId: string, userId: string, claimId: string): Promise<AchievementOutcome>;
  listClaimRecords(guildId: string, claimId: string, limit: number): Promise<RoleGrant[]>;
  /** 发布成功后记下消息 id；传空串表示下次发布重新建消息。 */
  recordClaimMessage(guildId: string, claimId: string, messageId: string): Promise<void>;

  expireRoles(): Promise<number>;
  observeMessage(message: ObservedMessage): Promise<void>;
}

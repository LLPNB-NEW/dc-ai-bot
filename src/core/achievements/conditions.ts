/**
 * 成就条件：解析、求值与展示。纯函数，不读库也不发 Discord。
 * 条件和「当前进度」分开传，仓储只负责把进度拼出来，规则只在这里判。
 */
import {
  ACHIEVEMENT_CONDITION_TYPES,
  type AchievementCondition,
  type AchievementConditionType,
  type AchievementMatchMode,
} from './types';

/** 这些条件必须带 key：频道 ID / 关键词 / 身份组 ID / 自定义进度键。 */
export const KEYED_CONDITION_TYPES: readonly AchievementConditionType[] = [
  'channel_messages',
  'keyword_messages',
  'has_role',
  'custom_progress',
];

const CONDITION_TYPE_SET = new Set<string>(ACHIEVEMENT_CONDITION_TYPES);
const KEYED_SET = new Set<string>(KEYED_CONDITION_TYPES);
const MAX_CONDITIONS = 20;
const MAX_KEY_CHARS = 200;

export interface AchievementProgress {
  messages: number;
  channelMessages: ReadonlyMap<string, number>;
  keywordMessages: ReadonlyMap<string, number>;
  memberDays: number;
  roles: ReadonlySet<string>;
  checkinCount: number;
  checkinStreak: number;
  snowflakesEarned: number;
  snowflakesSpent: number;
  gachaRolls: number;
  achievementsUnlocked: number;
  customProgress: ReadonlyMap<string, number>;
}

export function emptyProgress(): AchievementProgress {
  return {
    messages: 0,
    channelMessages: new Map(),
    keywordMessages: new Map(),
    memberDays: 0,
    roles: new Set(),
    checkinCount: 0,
    checkinStreak: 0,
    snowflakesEarned: 0,
    snowflakesSpent: 0,
    gachaRolls: 0,
    achievementsUnlocked: 0,
    customProgress: new Map(),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isAchievementConditionType(value: string): value is AchievementConditionType {
  return CONDITION_TYPE_SET.has(value);
}

/**
 * 后台/外部 API 的输入都从这里过：类型不对、数值为负、缺 key 一律返回 null，
 * 由调用方决定是 400 还是跳过这一条。不在这里抛错，便于批量过滤。
 */
export function normalizeCondition(input: unknown): AchievementCondition | null {
  const record = asRecord(input);
  if (record === null) return null;
  const type = typeof record.type === 'string' ? record.type.trim() : '';
  if (!isAchievementConditionType(type)) return null;
  const rawValue = record.value;
  const numeric = typeof rawValue === 'number' ? rawValue : Number(rawValue ?? 0);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  const value = Math.min(Math.floor(numeric), 1_000_000_000);
  const rawKey = typeof record.key === 'string' ? record.key.trim() : '';
  const key = rawKey.slice(0, MAX_KEY_CHARS);
  if (KEYED_SET.has(type) && key === '') return null;
  const condition: AchievementCondition = { type, value };
  if (key !== '') condition.key = key;
  return condition;
}

export function normalizeConditions(input: unknown): AchievementCondition[] {
  if (!Array.isArray(input)) return [];
  const result: AchievementCondition[] = [];
  for (const item of input) {
    if (result.length >= MAX_CONDITIONS) break;
    const condition = normalizeCondition(item);
    if (condition !== null) result.push(condition);
  }
  return result;
}

export function normalizeMatchMode(value: unknown): AchievementMatchMode {
  return value === 'any' ? 'any' : 'all';
}

export function conditionTarget(condition: AchievementCondition): number {
  if (condition.type === 'has_role' || condition.type === 'manual') return 1;
  return Math.max(1, Math.floor(condition.value));
}

export function conditionCurrent(
  condition: AchievementCondition,
  progress: AchievementProgress,
  manual: boolean,
): number {
  const key = condition.key ?? '';
  switch (condition.type) {
    case 'messages':
      return progress.messages;
    case 'channel_messages':
      return progress.channelMessages.get(key) ?? 0;
    case 'keyword_messages':
      return progress.keywordMessages.get(key) ?? 0;
    case 'member_days':
      return progress.memberDays;
    case 'has_role':
      return progress.roles.has(key) ? 1 : 0;
    case 'checkin_count':
      return progress.checkinCount;
    case 'checkin_streak':
      return progress.checkinStreak;
    case 'snowflakes_earned':
      return progress.snowflakesEarned;
    case 'snowflakes_spent':
      return progress.snowflakesSpent;
    case 'gacha_rolls':
      return progress.gachaRolls;
    case 'achievements_unlocked':
      return progress.achievementsUnlocked;
    case 'manual':
      return manual ? 1 : 0;
    case 'custom_progress':
      return progress.customProgress.get(key) ?? 0;
    default:
      return 0;
  }
}

export function conditionMet(condition: AchievementCondition, progress: AchievementProgress, manual: boolean): boolean {
  return conditionCurrent(condition, progress, manual) >= conditionTarget(condition);
}

export function evaluateConditions(
  conditions: readonly AchievementCondition[],
  matchMode: AchievementMatchMode,
  progress: AchievementProgress,
  manual: boolean,
): boolean {
  if (conditions.length === 0) return false;
  if (matchMode === 'any') {
    return conditions.some((condition) => conditionMet(condition, progress, manual));
  }
  return conditions.every((condition) => conditionMet(condition, progress, manual));
}

export function conditionLabel(condition: AchievementCondition): string {
  const value = conditionTarget(condition);
  const key = condition.key ?? '';
  switch (condition.type) {
    case 'messages':
      return '发言 ' + value + ' 条';
    case 'channel_messages':
      return '在频道 ' + key + ' 发言 ' + value + ' 条';
    case 'keyword_messages':
      return '提到「' + key + '」' + value + ' 次';
    case 'member_days':
      return '入群满 ' + value + ' 天';
    case 'has_role':
      return '持有身份组 ' + key;
    case 'checkin_count':
      return '累计签到 ' + value + ' 天';
    case 'checkin_streak':
      return '连续签到 ' + value + ' 天';
    case 'snowflakes_earned':
      return '累计获得 ' + value + ' 雪花';
    case 'snowflakes_spent':
      return '累计消耗 ' + value + ' 雪花';
    case 'gacha_rolls':
      return '抽奖 ' + value + ' 次';
    case 'achievements_unlocked':
      return '解锁 ' + value + ' 个成就';
    case 'manual':
      return '管理员手动发放';
    case 'custom_progress':
      return '自定义进度「' + key + '」达到 ' + value;
    default:
      return '未知条件';
  }
}

export function conditionProgressLine(
  condition: AchievementCondition,
  progress: AchievementProgress,
  manual: boolean,
): string {
  const current = conditionCurrent(condition, progress, manual);
  const target = conditionTarget(condition);
  return conditionLabel(condition) + '：' + current + '/' + target;
}

export function formatConditions(conditions: readonly AchievementCondition[]): string {
  return conditions.map(conditionLabel).join(' 且 ');
}

/** 入群天数：按 24 小时向下取整，坏时间当 0 天。 */
export function daysSince(iso: string, nowMs: number): number {
  const started = Date.parse(iso);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((nowMs - started) / 86_400_000));
}

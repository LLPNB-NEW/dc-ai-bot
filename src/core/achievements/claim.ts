/**
 * 领取身份组：类型之外的纯规则。条件是否达成仍由 conditions.ts 判，
 * 这里只把一条领取配置翻成一个条件，并合成「为什么领不了」的文案。
 * 不读库、不发 Discord，Workers 与 Node 都能 import。
 */
import { conditionLabel, conditionMet, type AchievementProgress } from './conditions';
import {
  ROLE_CLAIM_CONDITION_TYPES,
  type AchievementCondition,
  type RoleClaim,
  type RoleClaimConditionType,
  type RoleClaimInput,
} from './types';

export const CLAIM_LABEL_MAX = 80;
export const CLAIM_DESCRIPTION_MAX = 200;
export const CLAIM_VALUE_MAX = 1_000_000;
export const CLAIM_CAPACITY_MAX = 100_000;
export const CLAIM_DURATION_MAX_DAYS = 3650;
export const CLAIM_PANEL_TITLE_MAX = 100;
export const CLAIM_PANEL_DESCRIPTION_MAX = 2000;
export const CLAIM_PANEL_FOOTER_MAX = 200;
export const CLAIM_PANEL_BUTTON_MAX = 80;

const CONDITION_SET = new Set<string>(ROLE_CLAIM_CONDITION_TYPES);

export function isRoleClaimConditionType(value: unknown): value is RoleClaimConditionType {
  return typeof value === 'string' && CONDITION_SET.has(value);
}

function clampInt(value: unknown, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return min;
  const rounded = Math.trunc(parsed);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/** 网页表单与接口共用：先裁长度再夹数值，入库前一律过这里。 */
export function normalizeRoleClaimInput(input: RoleClaimInput): RoleClaimInput {
  const conditionType = isRoleClaimConditionType(input.conditionType) ? input.conditionType : 'none';
  const capacity = input.capacity === null || input.capacity === undefined
    ? null
    : clampInt(input.capacity, 0, CLAIM_CAPACITY_MAX);
  return {
    roleId: String(input.roleId ?? '').trim(),
    label: String(input.label ?? '').trim().slice(0, CLAIM_LABEL_MAX),
    description: String(input.description ?? '').trim().slice(0, CLAIM_DESCRIPTION_MAX),
    conditionType,
    conditionKey: conditionType === 'has_role' ? String(input.conditionKey ?? '').trim() : '',
    conditionValue: conditionType === 'none' ? 0 : clampInt(input.conditionValue, 0, CLAIM_VALUE_MAX),
    capacity: capacity !== null && capacity > 0 ? capacity : capacity === 0 ? 0 : null,
    durationDays: clampInt(input.durationDays, 0, CLAIM_DURATION_MAX_DAYS),
    enabled: input.enabled === true,
    sort: clampInt(input.sort, -1_000_000, 1_000_000),
    panelChannelId: String(input.panelChannelId ?? '').trim().slice(0, 32),
    panelTitle: String(input.panelTitle ?? '').trim().slice(0, CLAIM_PANEL_TITLE_MAX),
    panelDescription: String(input.panelDescription ?? '').trim().slice(0, CLAIM_PANEL_DESCRIPTION_MAX),
    panelFooter: String(input.panelFooter ?? '').trim().slice(0, CLAIM_PANEL_FOOTER_MAX),
    panelClaimLabel: String(input.panelClaimLabel ?? '').trim().slice(0, CLAIM_PANEL_BUTTON_MAX),
    panelDropLabel: String(input.panelDropLabel ?? '').trim().slice(0, CLAIM_PANEL_BUTTON_MAX),
  };
}

/** 领取配置 -> 成就条件；none 返回 null。 */
export function claimCondition(claim: RoleClaim): AchievementCondition | null {
  if (claim.conditionType === 'none') return null;
  const condition: AchievementCondition = { type: claim.conditionType, value: claim.conditionValue };
  const key = claim.conditionKey.trim();
  if (key !== '') condition.key = key;
  return condition;
}

export function claimConditionLine(claim: RoleClaim): string {
  const condition = claimCondition(claim);
  return condition === null ? '无门槛' : conditionLabel(condition);
}

export function claimQuotaLine(claim: RoleClaim): string {
  if (claim.capacity === null) return '不限名额';
  const used = claim.grantedCount + claim.pendingCount;
  const left = claim.capacity - used;
  return left > 0 ? '还剩 ' + String(left) + ' 个名额' : '名额已满';
}

/**
 * 领不了的原因；null 表示可以领。顺序固定：下架 -> 名额 -> 条件。
 * 名额把 pending 也算进去，避免两个并发的点击都看到还有名额。
 */
export function claimBlockedReason(
  claim: RoleClaim,
  progress: AchievementProgress,
): string | null {
  if (!claim.enabled) return '这个身份组已经下架了。';
  if (claim.capacity !== null) {
    const used = claim.grantedCount + claim.pendingCount;
    if (used >= claim.capacity) return '名额已经满了。';
  }
  const condition = claimCondition(claim);
  if (condition !== null && !conditionMet(condition, progress, false)) {
    return '领取条件还没达成：' + conditionLabel(condition);
  }
  return null;
}

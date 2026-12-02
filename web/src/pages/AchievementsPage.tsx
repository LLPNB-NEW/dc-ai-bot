import { useCallback, useEffect, useState } from 'react';
import {
  ACHIEVEMENT_CONDITION_KEY_LABELS,
  ACHIEVEMENT_CONDITION_LABELS,
  ACHIEVEMENT_CONDITION_TYPES,
  ACHIEVEMENT_CONFIG_DEFAULTS,
  ACHIEVEMENT_PANEL_FEATURE_LABELS,
  ACHIEVEMENT_MATCH_MODES,
  ACHIEVEMENT_MATCH_MODE_LABELS,
  ApiError,
  GACHA_KINDS,
  GACHA_KIND_LABELS,
  ROLE_CLAIM_CONDITION_LABELS,
  ROLE_CLAIM_CONDITION_TYPES,
  adjustUserSnowflakes,
  createAchievement,
  createGachaItem,
  createRoleClaim,
  createShopItem,
  deleteAchievement,
  deleteGachaItem,
  deleteRoleClaim,
  deleteShopItem,
  describeError,
  fetchAchievementOverview,
  fetchAchievementUser,
  fetchDiscordRoles,
  fetchRoleClaimRecords,
  fetchRoleClaims,
  grantAchievementToUser,
  grantUserRole,
  publishRoleClaim,
  retryRoleGrant,
  revokeRoleClaimGrant,
  revokeUserRole,
  saveAchievementConfig,
  searchAchievementUsers,
  updateAchievement,
  updateGachaItem,
  updateRoleClaim,
  updateShopItem,
  type AchievementCondition,
  type AchievementConditionType,
  type AchievementConfig,
  type AchievementItem,
  type AchievementMatchMode,
  type AchievementOverview,
  type AchievementPanelConfig,
  type AchievementPanelFeature,
  type AchievementRoleGrant,
  type AchievementUserDetail,
  type AchievementUserSummary,
  type DiscordRoleOption,
  type GachaItem,
  type GachaKind,
  type RoleClaim,
  type RoleClaimConditionType,
  type RoleClaimInput,
  type ShopItem,
} from '../api';

const GUILD_STORAGE_KEY = 'achievements.guildId';
const ROLE_OPTIONS_ID = 'achievement-role-options';
const ACHIEVEMENT_OPTIONS_ID = 'achievement-definition-options';

type Section = 'config' | 'achievements' | 'gacha' | 'shop' | 'claim' | 'users';

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: 'config', label: '设置' },
  { id: 'achievements', label: '成就' },
  { id: 'gacha', label: '抽奖' },
  { id: 'shop', label: '商店' },
  { id: 'claim', label: '领取' },
  { id: 'users', label: '用户' },
];

const GRANT_STATUS_LABELS: Record<string, string | undefined> = {
  pending: '待发放',
  granted: '已发放',
  failed: '失败',
  revoked: '已撤销',
  expired: '已到期',
};

const GRANT_SOURCE_LABELS: Record<string, string | undefined> = {
  achievement: '成就',
  gacha: '抽奖',
  shop: '商店',
  claim: '领取',
  manual: '手动',
};

interface PanelButtonDraft {
  feature: AchievementPanelFeature;
  label: string;
  enabled: boolean;
  order: string;
}

interface PanelDraft {
  enabled: boolean;
  title: string;
  description: string;
  footer: string;
  buttons: PanelButtonDraft[];
}

interface ConfigDraft {
  timezone: string;
  checkinBase: string;
  streakStep: string;
  streakCap: string;
  gachaCost: string;
  pityThreshold: string;
  duplicateSnowflakes: string;
  announceChannelId: string;
  panel: PanelDraft;
}

interface ConditionDraft {
  type: AchievementConditionType;
  value: string;
  key: string;
}

interface AchievementDraft {
  id: string | null;
  name: string;
  description: string;
  conditionDescription: string;
  roleId: string;
  rewardSnowflakes: string;
  matchMode: AchievementMatchMode;
  conditions: ConditionDraft[];
  enabled: boolean;
  sort: string;
}

interface GachaDraft {
  id: string | null;
  kind: GachaKind;
  label: string;
  weight: string;
  stock: string;
  snowflakes: string;
  achievementId: string;
  roleId: string;
  durationDays: string;
  duplicateSnowflakes: string;
  enabled: boolean;
  sort: string;
}

interface ShopDraft {
  id: string | null;
  name: string;
  description: string;
  roleId: string;
  price: string;
  durationDays: string;
  stock: string;
  enabled: boolean;
  sort: string;
}

interface RoleClaimDraft {
  id: string | null;
  roleId: string;
  label: string;
  description: string;
  panelChannelId: string;
  panelTitle: string;
  panelDescription: string;
  panelFooter: string;
  panelClaimLabel: string;
  panelDropLabel: string;
  conditionType: RoleClaimConditionType;
  conditionKey: string;
  conditionValue: string;
  capacity: string;
  durationDays: string;
  enabled: boolean;
  sort: string;
}

function readStoredGuildId(): string {
  try {
    return window.localStorage.getItem(GUILD_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function storeGuildId(value: string): void {
  try {
    window.localStorage.setItem(GUILD_STORAGE_KEY, value);
  } catch {
    // 隐身模式或站点数据被禁用时 localStorage 会抛，记住 ID 只是顺手，不该打断页面。
  }
}

function panelToDraft(panel: AchievementPanelConfig): PanelDraft {
  return {
    enabled: panel.enabled,
    title: panel.title,
    description: panel.description,
    footer: panel.footer,
    buttons: panel.buttons.map((button) => ({
      feature: button.feature,
      label: button.label,
      enabled: button.enabled,
      order: String(button.order),
    })),
  };
}

function configToDraft(config: AchievementConfig): ConfigDraft {
  return {
    timezone: config.timezone,
    checkinBase: String(config.checkinBase),
    streakStep: String(config.streakStep),
    streakCap: String(config.streakCap),
    gachaCost: String(config.gachaCost),
    pityThreshold: String(config.pityThreshold),
    duplicateSnowflakes: String(config.duplicateSnowflakes),
    announceChannelId: config.announceChannelId,
    panel: panelToDraft(config.panel),
  };
}

function parseWholeNumber(raw: string, label: string): number {
  const text = raw.trim();
  if (text === '') throw new Error(label + '不能为空');
  if (!/^-?\d+$/.test(text)) throw new Error(label + '必须是整数');
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(label + '超出可用范围');
  return value;
}

function parsePositiveInteger(raw: string, label: string): number {
  const value = parseWholeNumber(raw, label);
  if (value <= 0) throw new Error(label + '必须大于 0');
  return value;
}

function parseNonNegativeInteger(raw: string, label: string): number {
  const value = parseWholeNumber(raw, label);
  if (value < 0) throw new Error(label + '不能是负数');
  return value;
}

function parseStock(raw: string, label: string): number | null {
  if (raw.trim() === '') return null;
  return parseNonNegativeInteger(raw, label);
}

function nextSortValue(items: ReadonlyArray<{ sort: number }>): string {
  let max = 0;
  for (const item of items) {
    if (item.sort > max) max = item.sort;
  }
  return String(max + 10);
}

function formatTime(raw: string): string {
  if (raw === '') return '未知时间';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleString('zh-CN', { hour12: false });
}

function formatDelta(delta: number): string {
  return delta > 0 ? '+' + String(delta) : String(delta);
}

function toConditionType(raw: string): AchievementConditionType {
  for (const type of ACHIEVEMENT_CONDITION_TYPES) {
    if (type === raw) return type;
  }
  return 'messages';
}

function toGachaKind(raw: string): GachaKind {
  for (const kind of GACHA_KINDS) {
    if (kind === raw) return kind;
  }
  return 'snowflakes';
}

function describeCondition(condition: AchievementCondition): string {
  const label = ACHIEVEMENT_CONDITION_LABELS[condition.type];
  const keyLabel = ACHIEVEMENT_CONDITION_KEY_LABELS[condition.type];
  const key = condition.key === undefined ? '' : condition.key;
  if (keyLabel !== undefined && key !== '') {
    return label + '（' + keyLabel + ' ' + key + '）≥ ' + String(condition.value);
  }
  return label + ' ≥ ' + String(condition.value);
}

function describeConditions(conditions: AchievementCondition[], matchMode: AchievementMatchMode): string {
  if (conditions.length === 0) return '还没有条件';
  return conditions.map(describeCondition).join(matchMode === 'any' ? ' 或 ' : ' 且 ');
}

function describeGachaReward(item: GachaItem): string {
  if (item.kind === 'snowflakes') return '奖励 ' + String(item.snowflakes) + ' 雪花';
  if (item.kind === 'achievement') {
    const target = item.achievementId === '' ? '（未填成就 ID）' : item.achievementId;
    const duplicate =
      item.duplicateSnowflakes > 0 ? '，重复时折 ' + String(item.duplicateSnowflakes) + ' 雪花' : '';
    return '成就 ' + target + duplicate;
  }
  if (item.kind === 'role') {
    const target = item.roleId === '' ? '（未填身份组 ID）' : item.roleId;
    const duration = item.durationDays > 0 ? String(item.durationDays) + ' 天' : '永久';
    return '身份组 ' + target + ' · ' + duration;
  }
  return '空奖项，不发奖励，只消耗一次抽奖';
}

function describeShopReward(item: ShopItem): string {
  const target = item.roleId === '' ? '（未填身份组 ID）' : item.roleId;
  const duration = item.durationDays > 0 ? String(item.durationDays) + ' 天' : '永久';
  const stock = item.stock === null ? '不限' : String(item.stock);
  return '身份组 ' + target + ' · ' + String(item.price) + ' 雪花 · ' + duration + ' · 库存 ' + stock;
}

function toClaimConditionType(raw: string): RoleClaimConditionType {
  for (const type of ROLE_CLAIM_CONDITION_TYPES) {
    if (type === raw) return type;
  }
  return 'none';
}

/** 与服务端 claimConditionLine / claimQuotaLine 同一套口径，避免两边说法不一致。 */
function describeClaimCondition(claim: RoleClaim): string {
  if (claim.conditionType === 'none') return '无门槛';
  const label = ROLE_CLAIM_CONDITION_LABELS[claim.conditionType];
  if (claim.conditionType === 'has_role') {
    return label + ' ' + (claim.conditionKey === '' ? '（未填身份组 ID）' : claim.conditionKey);
  }
  return label + ' ≥ ' + String(claim.conditionValue);
}

function describeClaimQuota(claim: RoleClaim): string {
  if (claim.capacity === null) return '不限名额';
  const left = claim.capacity - claim.grantedCount - claim.pendingCount;
  return left > 0 ? '还剩 ' + String(left) + ' 个名额' : '名额已满';
}

export default function AchievementsPage() {
  const [guildId, setGuildId] = useState<string>(() => readStoredGuildId());
  const [section, setSection] = useState<Section>('config');
  const [overview, setOverview] = useState<AchievementOverview | null>(null);
  const [roles, setRoles] = useState<DiscordRoleOption[]>([]);
  const [rolesUnavailable, setRolesUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [configDraft, setConfigDraft] = useState<ConfigDraft>(() => configToDraft(ACHIEVEMENT_CONFIG_DEFAULTS));
  const [achievementDraft, setAchievementDraft] = useState<AchievementDraft | null>(null);
  const [gachaDraft, setGachaDraft] = useState<GachaDraft | null>(null);
  const [shopDraft, setShopDraft] = useState<ShopDraft | null>(null);
  const [userQuery, setUserQuery] = useState('');
  const [users, setUsers] = useState<AchievementUserSummary[]>([]);
  const [usersLoaded, setUsersLoaded] = useState(false);
  const [userDetail, setUserDetail] = useState<AchievementUserDetail | null>(null);
  const [adjustDelta, setAdjustDelta] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [grantAchievementId, setGrantAchievementId] = useState('');
  const [grantRoleId, setGrantRoleId] = useState('');
  const [grantRoleDays, setGrantRoleDays] = useState('0');
  const [claims, setClaims] = useState<RoleClaim[]>([]);
  const [claimsError, setClaimsError] = useState('');
  const [claimDraft, setClaimDraft] = useState<RoleClaimDraft | null>(null);
  const [expandedClaimId, setExpandedClaimId] = useState('');
  const [claimRecords, setClaimRecords] = useState<AchievementRoleGrant[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);

  const load = useCallback(async (target: string): Promise<AchievementOverview | null> => {
    setLoading(true);
    setError('');
    try {
      const next = await fetchAchievementOverview(target);
      setOverview(next);
      setConfigDraft(configToDraft(next.config));
      try {
        const roleList = await fetchDiscordRoles(target);
        setRoles(roleList);
        setRolesUnavailable(false);
      } catch {
        // 角色列表只是输入提示，拿不到就让用户手填 ID。
        setRoles([]);
        setRolesUnavailable(true);
      }
      try {
        setClaims(await fetchRoleClaims(target));
        setClaimsError('');
      } catch (claimError) {
        // 领取路由单独兜底：这一块读不到不该把别的分区一起判死。
        setClaims([]);
        setClaimsError('读取领取配置失败：' + describeError(claimError));
      }
      return next;
    } catch (loadError) {
      setOverview(null);
      setError(describeError(loadError));
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const stored = readStoredGuildId().trim();
    if (stored !== '') void load(stored);
  }, [load]);

  function handleGuildChange(value: string): void {
    setGuildId(value);
    storeGuildId(value);
  }

  async function handleReload(): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setOverview(null);
      setError('先填服务器 ID');
      return;
    }
    storeGuildId(target);
    setNotice('');
    setAchievementDraft(null);
    setGachaDraft(null);
    setShopDraft(null);
    setUsers([]);
    setUsersLoaded(false);
    setUserDetail(null);
    setClaimDraft(null);
    setExpandedClaimId('');
    setClaimRecords([]);
    const next = await load(target);
    if (next !== null) setNotice('已读取服务器 ' + target + ' 的成就数据');
  }

  async function runWrite(
    key: string,
    action: () => Promise<string>,
    after?: () => Promise<void>,
  ): Promise<boolean> {
    if (busy !== '') return false;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return false;
    }
    setBusy(key);
    setError('');
    setNotice('');
    try {
      const message = await action();
      if (after === undefined) {
        await load(target);
      } else {
        await after();
      }
      setNotice(message);
      return true;
    } catch (writeError) {
      setError(describeError(writeError));
      return false;
    } finally {
      setBusy('');
    }
  }

  function updateConfigDraft(patch: Partial<ConfigDraft>): void {
    setConfigDraft((previous) => ({ ...previous, ...patch }));
  }

  function updatePanelDraft(patch: Partial<PanelDraft>): void {
    setConfigDraft((previous) => ({ ...previous, panel: { ...previous.panel, ...patch } }));
  }

  function updatePanelButton(feature: AchievementPanelFeature, patch: Partial<PanelButtonDraft>): void {
    setConfigDraft((previous) => ({
      ...previous,
      panel: {
        ...previous.panel,
        buttons: previous.panel.buttons.map((button) =>
          button.feature === feature ? { ...button, ...patch } : button,
        ),
      },
    }));
  }

  async function handleSaveConfig(): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    await runWrite('config', async () => {
      const timezone = configDraft.timezone.trim();
      await saveAchievementConfig({
        guildId: target,
        timezone: timezone === '' ? ACHIEVEMENT_CONFIG_DEFAULTS.timezone : timezone,
        checkinBase: parseNonNegativeInteger(configDraft.checkinBase, '签到基础雪花'),
        streakStep: parseNonNegativeInteger(configDraft.streakStep, '连签步进'),
        streakCap: parseNonNegativeInteger(configDraft.streakCap, '连签封顶'),
        gachaCost: parseNonNegativeInteger(configDraft.gachaCost, '抽奖价格'),
        pityThreshold: parsePositiveInteger(configDraft.pityThreshold, '保底次数'),
        duplicateSnowflakes: parseNonNegativeInteger(configDraft.duplicateSnowflakes, '重复成就折雪花'),
        announceChannelId: configDraft.announceChannelId.trim(),
        panel: {
          enabled: configDraft.panel.enabled,
          title: configDraft.panel.title.trim(),
          description: configDraft.panel.description.trim(),
          footer: configDraft.panel.footer.trim(),
          buttons: configDraft.panel.buttons.map((button) => ({
            feature: button.feature,
            label:
              button.label.trim() === ''
                ? ACHIEVEMENT_PANEL_FEATURE_LABELS[button.feature]
                : button.label.trim(),
            enabled: button.enabled,
            order: parseWholeNumber(button.order, ACHIEVEMENT_PANEL_FEATURE_LABELS[button.feature] + '按钮顺序'),
          })),
        },
      });
      return '设置已保存';
    });
  }

  function resetConfigDraft(): void {
    setConfigDraft(configToDraft(overview === null ? ACHIEVEMENT_CONFIG_DEFAULTS : overview.config));
  }

  function updateAchievementDraft(patch: Partial<AchievementDraft>): void {
    setAchievementDraft((previous) => (previous === null ? null : { ...previous, ...patch }));
  }

  function updateCondition(index: number, patch: Partial<ConditionDraft>): void {
    setAchievementDraft((previous) => {
      if (previous === null) return null;
      const conditions = previous.conditions.map((condition, position) =>
        position === index ? { ...condition, ...patch } : condition,
      );
      return { ...previous, conditions };
    });
  }

  function addCondition(): void {
    setAchievementDraft((previous) => {
      if (previous === null) return null;
      return {
        ...previous,
        conditions: [...previous.conditions, { type: 'messages', value: '1', key: '' }],
      };
    });
  }

  function removeCondition(index: number): void {
    setAchievementDraft((previous) => {
      if (previous === null) return null;
      return { ...previous, conditions: previous.conditions.filter((_, position) => position !== index) };
    });
  }

  function startCreateAchievement(): void {
    if (overview === null) return;
    setAchievementDraft({
      id: null,
      name: '',
      description: '',
      conditionDescription: '',
      roleId: '',
      rewardSnowflakes: '0',
      matchMode: 'all',
      conditions: [{ type: 'messages', value: '10', key: '' }],
      enabled: true,
      sort: nextSortValue(overview.achievements),
    });
    setError('');
    setNotice('');
  }

  function startEditAchievement(item: AchievementItem): void {
    setAchievementDraft({
      id: item.id,
      name: item.name,
      description: item.description,
      conditionDescription: item.conditionDescription,
      roleId: item.roleId,
      rewardSnowflakes: String(item.rewardSnowflakes),
      matchMode: item.matchMode,
      conditions: item.conditions.map((condition) => ({
        type: condition.type,
        value: String(condition.value),
        key: condition.key === undefined ? '' : condition.key,
      })),
      enabled: item.enabled,
      sort: String(item.sort),
    });
    setError('');
    setNotice('');
  }

  async function handleSaveAchievement(): Promise<void> {
    const draft = achievementDraft;
    if (draft === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const creating = draft.id === null;
    await runWrite(
      'achievement:save',
      async () => {
        const name = draft.name.trim();
        if (name === '') throw new Error('成就名称不能为空');
        if (draft.conditions.length === 0) throw new Error('至少要有一个条件，否则这条成就永远解锁不了');
        const input = {
          name,
          description: draft.description.trim(),
          conditionDescription: draft.conditionDescription.trim(),
          roleId: draft.roleId.trim(),
          rewardSnowflakes: parseNonNegativeInteger(draft.rewardSnowflakes, '奖励雪花'),
          matchMode: draft.matchMode,
          conditions: draft.conditions.map((condition) => {
            const key = condition.key.trim();
            const keyLabel = ACHIEVEMENT_CONDITION_KEY_LABELS[condition.type];
            if (keyLabel !== undefined && key === '') throw new Error(keyLabel + '不能为空');
            const parsed: AchievementCondition = {
              type: condition.type,
              value: parseWholeNumber(condition.value, ACHIEVEMENT_CONDITION_LABELS[condition.type] + '的数值'),
            };
            if (key !== '') parsed.key = key;
            return parsed;
          }),
          enabled: draft.enabled,
          sort: parseWholeNumber(draft.sort, '排序'),
        };
        if (draft.id === null) {
          await createAchievement(target, input);
        } else {
          await updateAchievement(draft.id, target, input);
        }
        return (creating ? '已新建成就「' : '已保存成就「') + name + '」';
      },
      async () => {
        await load(target);
        setAchievementDraft(null);
      },
    );
  }

  async function handleDeleteAchievement(item: AchievementItem): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const label = item.name === '' ? item.id : item.name;
    if (!window.confirm('删除成就「' + label + '」？已解锁记录会留下成就 ID，但成就本身不可恢复。')) return;
    await runWrite(
      'achievement:delete',
      async () => {
        await deleteAchievement(item.id, target);
        return '已删除成就「' + label + '」';
      },
      async () => {
        await load(target);
        setAchievementDraft((previous) => (previous !== null && previous.id === item.id ? null : previous));
      },
    );
  }

  function updateGachaDraft(patch: Partial<GachaDraft>): void {
    setGachaDraft((previous) => (previous === null ? null : { ...previous, ...patch }));
  }

  function startCreateGacha(): void {
    if (overview === null) return;
    setGachaDraft({
      id: null,
      kind: 'snowflakes',
      label: '',
      weight: '10',
      stock: '',
      snowflakes: '50',
      achievementId: '',
      roleId: '',
      durationDays: '0',
      duplicateSnowflakes: '0',
      enabled: true,
      sort: nextSortValue(overview.gacha),
    });
    setError('');
    setNotice('');
  }

  function startEditGacha(item: GachaItem): void {
    setGachaDraft({
      id: item.id,
      kind: item.kind,
      label: item.label,
      weight: String(item.weight),
      stock: item.stock === null ? '' : String(item.stock),
      snowflakes: String(item.snowflakes),
      achievementId: item.achievementId,
      roleId: item.roleId,
      durationDays: String(item.durationDays),
      duplicateSnowflakes: String(item.duplicateSnowflakes),
      enabled: item.enabled,
      sort: String(item.sort),
    });
    setError('');
    setNotice('');
  }

  async function handleSaveGacha(): Promise<void> {
    const draft = gachaDraft;
    if (draft === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const creating = draft.id === null;
    await runWrite(
      'gacha:save',
      async () => {
        const label = draft.label.trim();
        if (label === '') throw new Error('标签不能为空，抽奖记录里要显示它');
        if (draft.kind === 'achievement' && draft.achievementId.trim() === '') {
          throw new Error('成就类奖项要填成就 ID');
        }
        if (draft.kind === 'role' && draft.roleId.trim() === '') {
          throw new Error('身份组类奖项要填身份组 ID');
        }
        const input = {
          kind: draft.kind,
          label,
          weight: parsePositiveInteger(draft.weight, '权重'),
          stock: parseStock(draft.stock, '库存'),
          snowflakes: draft.kind === 'snowflakes' ? parseNonNegativeInteger(draft.snowflakes, '雪花数') : 0,
          achievementId: draft.kind === 'achievement' ? draft.achievementId.trim() : '',
          roleId: draft.kind === 'role' ? draft.roleId.trim() : '',
          durationDays: draft.kind === 'role' ? parseNonNegativeInteger(draft.durationDays, '天数') : 0,
          duplicateSnowflakes:
            draft.kind === 'achievement'
              ? parseNonNegativeInteger(draft.duplicateSnowflakes, '重复折雪花')
              : 0,
          enabled: draft.enabled,
          sort: parseWholeNumber(draft.sort, '排序'),
        };
        if (draft.id === null) {
          await createGachaItem(target, input);
        } else {
          await updateGachaItem(draft.id, target, input);
        }
        return (creating ? '已新建奖项「' : '已保存奖项「') + label + '」';
      },
      async () => {
        await load(target);
        setGachaDraft(null);
      },
    );
  }

  async function handleDeleteGacha(item: GachaItem): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const label = item.label === '' ? item.id : item.label;
    if (!window.confirm('删除奖项「' + label + '」？')) return;
    await runWrite(
      'gacha:delete',
      async () => {
        await deleteGachaItem(item.id, target);
        return '已删除奖项「' + label + '」';
      },
      async () => {
        await load(target);
        setGachaDraft((previous) => (previous !== null && previous.id === item.id ? null : previous));
      },
    );
  }

  function updateShopDraft(patch: Partial<ShopDraft>): void {
    setShopDraft((previous) => (previous === null ? null : { ...previous, ...patch }));
  }

  function startCreateShop(): void {
    if (overview === null) return;
    setShopDraft({
      id: null,
      name: '',
      description: '',
      roleId: '',
      price: '100',
      durationDays: '30',
      stock: '',
      enabled: true,
      sort: nextSortValue(overview.shop),
    });
    setError('');
    setNotice('');
  }

  function startEditShop(item: ShopItem): void {
    setShopDraft({
      id: item.id,
      name: item.name,
      description: item.description,
      roleId: item.roleId,
      price: String(item.price),
      durationDays: String(item.durationDays),
      stock: item.stock === null ? '' : String(item.stock),
      enabled: item.enabled,
      sort: String(item.sort),
    });
    setError('');
    setNotice('');
  }

  async function handleSaveShop(): Promise<void> {
    const draft = shopDraft;
    if (draft === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const creating = draft.id === null;
    await runWrite(
      'shop:save',
      async () => {
        const name = draft.name.trim();
        if (name === '') throw new Error('商品名不能为空');
        const roleId = draft.roleId.trim();
        if (roleId === '') throw new Error('身份组 ID 不能为空，否则买了没东西可发');
        const input = {
          name,
          description: draft.description.trim(),
          roleId,
          price: parseNonNegativeInteger(draft.price, '价格'),
          durationDays: parseNonNegativeInteger(draft.durationDays, '天数'),
          stock: parseStock(draft.stock, '库存'),
          enabled: draft.enabled,
          sort: parseWholeNumber(draft.sort, '排序'),
        };
        if (draft.id === null) {
          await createShopItem(target, input);
        } else {
          await updateShopItem(draft.id, target, input);
        }
        return (creating ? '已上架商品「' : '已保存商品「') + name + '」';
      },
      async () => {
        await load(target);
        setShopDraft(null);
      },
    );
  }

  async function handleDeleteShop(item: ShopItem): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const label = item.name === '' ? item.id : item.name;
    if (!window.confirm('删除商品「' + label + '」？')) return;
    await runWrite(
      'shop:delete',
      async () => {
        await deleteShopItem(item.id, target);
        return '已删除商品「' + label + '」';
      },
      async () => {
        await load(target);
        setShopDraft((previous) => (previous !== null && previous.id === item.id ? null : previous));
      },
    );
  }

  async function handleSearchUsers(): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    if (busy !== '') return;
    setBusy('users:search');
    setError('');
    setNotice('');
    try {
      const list = await searchAchievementUsers(target, userQuery.trim());
      setUsers(list);
      setUsersLoaded(true);
      setUserDetail(null);
      setNotice('查到 ' + String(list.length) + ' 个用户');
    } catch (searchError) {
      setError(describeError(searchError));
    } finally {
      setBusy('');
    }
  }

  async function handleOpenUser(userId: string): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    if (busy !== '') return;
    setBusy('users:detail');
    setError('');
    setNotice('');
    try {
      const detail = await fetchAchievementUser(target, userId);
      setUserDetail(detail);
      setAdjustDelta('');
      setAdjustReason('');
      setGrantAchievementId('');
      setGrantRoleId('');
      setGrantRoleDays('0');
    } catch (detailError) {
      setError(describeError(detailError));
    } finally {
      setBusy('');
    }
  }

  async function refreshUser(target: string, userId: string): Promise<void> {
    await load(target);
    try {
      const detail = await fetchAchievementUser(target, userId);
      setUserDetail(detail);
    } catch (detailError) {
      setError(describeError(detailError));
    }
  }

  async function handleAdjust(): Promise<void> {
    const detail = userDetail;
    if (detail === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const ok = await runWrite(
      'users:adjust',
      async () => {
        const delta = parseWholeNumber(adjustDelta, '调整数量');
        if (delta === 0) throw new Error('调整数量不能是 0');
        const reason = adjustReason.trim();
        if (reason === '') throw new Error('写一条原因，流水里要靠它对账');
        const balance = await adjustUserSnowflakes(target, detail.userId, delta, reason);
        return balance === null ? '已调整雪花' : '已调整雪花，当前余额 ' + String(balance);
      },
      async () => {
        await refreshUser(target, detail.userId);
      },
    );
    if (ok) {
      setAdjustDelta('');
      setAdjustReason('');
    }
  }

  async function handleGrantAchievement(): Promise<void> {
    const detail = userDetail;
    if (detail === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const ok = await runWrite(
      'users:grant-achievement',
      async () => {
        const achievementId = grantAchievementId.trim();
        if (achievementId === '') throw new Error('先选或手填成就 ID');
        return await grantAchievementToUser(target, detail.userId, achievementId);
      },
      async () => {
        await refreshUser(target, detail.userId);
      },
    );
    if (ok) setGrantAchievementId('');
  }

  async function handleGrantRole(): Promise<void> {
    const detail = userDetail;
    if (detail === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const ok = await runWrite(
      'users:grant-role',
      async () => {
        const roleId = grantRoleId.trim();
        if (roleId === '') throw new Error('先选或手填身份组 ID');
        const days = parseNonNegativeInteger(grantRoleDays, '发放天数');
        return await grantUserRole(target, detail.userId, roleId, days);
      },
      async () => {
        await refreshUser(target, detail.userId);
      },
    );
    if (ok) setGrantRoleId('');
  }

  async function handleRevokeGrant(grant: AchievementRoleGrant): Promise<void> {
    const detail = userDetail;
    if (detail === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const roleLabel = grant.roleName === undefined ? grant.roleId : grant.roleName;
    if (!window.confirm('撤销身份组「' + roleLabel + '」？Discord 里会立刻移除。')) return;
    await runWrite(
      'users:revoke',
      async () => await revokeUserRole(target, detail.userId, grant.roleId),
      async () => {
        await refreshUser(target, detail.userId);
      },
    );
  }

  async function handleRetryGrant(grant: AchievementRoleGrant): Promise<void> {
    const detail = userDetail;
    if (detail === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    await runWrite(
      'users:retry',
      async () => await retryRoleGrant(target, grant.id),
      async () => {
        await refreshUser(target, detail.userId);
      },
    );
  }

  function updateClaimDraft(patch: Partial<RoleClaimDraft>): void {
    setClaimDraft((previous) => (previous === null ? null : { ...previous, ...patch }));
  }

  function startCreateClaim(): void {
    setClaimDraft({
      id: null,
      roleId: '',
      label: '',
      description: '',
      panelChannelId: '',
      panelTitle: '',
      panelDescription: '',
      panelFooter: '',
      panelClaimLabel: '',
      panelDropLabel: '',
      conditionType: 'none',
      conditionKey: '',
      conditionValue: '0',
      capacity: '',
      durationDays: '0',
      enabled: true,
      sort: nextSortValue(claims),
    });
    setError('');
    setNotice('');
  }

  function startEditClaim(claim: RoleClaim): void {
    setClaimDraft({
      id: claim.id,
      roleId: claim.roleId,
      label: claim.label,
      description: claim.description,
      panelChannelId: claim.panelChannelId,
      panelTitle: claim.panelTitle,
      panelDescription: claim.panelDescription,
      panelFooter: claim.panelFooter,
      panelClaimLabel: claim.panelClaimLabel,
      panelDropLabel: claim.panelDropLabel,
      conditionType: claim.conditionType,
      conditionKey: claim.conditionKey,
      conditionValue: String(claim.conditionValue),
      capacity: claim.capacity === null ? '' : String(claim.capacity),
      durationDays: String(claim.durationDays),
      enabled: claim.enabled,
      sort: String(claim.sort),
    });
    setError('');
    setNotice('');
  }

  async function handleSaveClaim(): Promise<void> {
    const draft = claimDraft;
    if (draft === null) return;
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const creating = draft.id === null;
    await runWrite(
      'claim:save',
      async () => {
        const label = draft.label.trim();
        if (label === '') throw new Error('名称不能为空，领取面板上要显示它');
        const roleId = draft.roleId.trim();
        if (roleId === '') throw new Error('身份组 ID 不能为空');
        const conditionKey = draft.conditionKey.trim();
        if (draft.conditionType === 'has_role' && conditionKey === '') {
          throw new Error('「已有身份组」这个门槛要填身份组 ID');
        }
        const input: RoleClaimInput = {
          roleId,
          label,
          description: draft.description.trim(),
          panelChannelId: draft.panelChannelId.trim(),
          panelTitle: draft.panelTitle.trim(),
          panelDescription: draft.panelDescription.trim(),
          panelFooter: draft.panelFooter.trim(),
          panelClaimLabel: draft.panelClaimLabel.trim(),
          panelDropLabel: draft.panelDropLabel.trim(),
          conditionType: draft.conditionType,
          conditionKey: draft.conditionType === 'has_role' ? conditionKey : '',
          conditionValue:
            draft.conditionType === 'none' || draft.conditionType === 'has_role'
              ? 0
              : parseNonNegativeInteger(draft.conditionValue, '门槛数值'),
          capacity: parseStock(draft.capacity, '名额'),
          durationDays: parseNonNegativeInteger(draft.durationDays, '限时天数'),
          enabled: draft.enabled,
          sort: parseWholeNumber(draft.sort, '排序'),
        };
        if (draft.id === null) {
          await createRoleClaim(target, input);
        } else {
          await updateRoleClaim(draft.id, target, input);
        }
        return (creating ? '已新建领取项「' : '已保存领取项「') + label + '」';
      },
      async () => {
        await load(target);
        setClaimDraft(null);
      },
    );
  }

  async function handleDeleteClaim(claim: RoleClaim): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const label = claim.label === '' ? claim.id : claim.label;
    if (!window.confirm('删除领取项「' + label + '」？已经发出去的身份组不会被收回，但这条配置不可恢复。')) return;
    await runWrite(
      'claim:delete',
      async () => {
        await deleteRoleClaim(claim.id, target);
        return '已删除领取项「' + label + '」';
      },
      async () => {
        await load(target);
        setClaimDraft((previous) => (previous !== null && previous.id === claim.id ? null : previous));
        setExpandedClaimId((previous) => (previous === claim.id ? '' : previous));
      },
    );
  }

  async function toggleClaimRecords(claim: RoleClaim): Promise<void> {
    if (expandedClaimId === claim.id) {
      setExpandedClaimId('');
      setClaimRecords([]);
      return;
    }
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    setExpandedClaimId(claim.id);
    setClaimRecords([]);
    setError('');
    setRecordsLoading(true);
    try {
      setClaimRecords(await fetchRoleClaimRecords(claim.id, target));
    } catch (recordsError) {
      setError(describeError(recordsError));
    } finally {
      setRecordsLoading(false);
    }
  }

  async function handleRevokeClaimGrant(claim: RoleClaim, grant: AchievementRoleGrant): Promise<void> {
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    const roleName = grant.roleName === undefined ? claim.label : grant.roleName;
    if (!window.confirm('撤销 ' + grant.userId + ' 的「' + roleName + '」？')) return;
    await runWrite(
      'claim:revoke',
      async () => await revokeRoleClaimGrant(claim.id, target, grant.userId),
      async () => {
        await load(target);
        setClaimRecords(await fetchRoleClaimRecords(claim.id, target));
      },
    );
  }

  async function handlePublishClaim(): Promise<void> {
    const draft = claimDraft;
    if (draft === null) return;
    const claimId = draft.id;
    if (claimId === null) {
      setError('先保存这条配置，再发布常驻消息。');
      return;
    }
    const savedClaim = claims.find((claim) => claim.id === claimId) ?? null;
    if (savedClaim !== null && savedClaim.panelChannelId === '') {
      setError('这条配置还没有频道 ID：先填频道 ID 并保存，再发布常驻消息。');
      return;
    }
    const target = guildId.trim();
    if (target === '') {
      setError('先填服务器 ID');
      return;
    }
    await runWrite(
      'claim:panel-publish',
      async () => {
        try {
          const result = await publishRoleClaim(target, claimId);
          // 就地回填这条的消息 ID：不整页 load，免得冲掉别处正在编辑的草稿。
          setClaims((previous) =>
            previous.map((claim) =>
              claim.id === claimId ? { ...claim, panelMessageId: result.messageId } : claim,
            ),
          );
          return result.edited ? '已更新常驻领取消息。' : '已发布新的常驻领取消息。';
        } catch (publishError) {
          if (
            publishError instanceof ApiError &&
            (publishError.status === 501 || publishError.code === 'CLAIM_PANEL_UNAVAILABLE')
          ) {
            throw new Error('当前运行时不能发布常驻消息（需要 Node 运行时）。');
          }
          throw publishError;
        }
      },
      async () => {},
    );
  }

  const data = overview;
  const locked = busy !== '';
  const editingClaimId = claimDraft === null ? null : claimDraft.id;
  const editingClaim =
    editingClaimId === null ? null : (claims.find((claim) => claim.id === editingClaimId) ?? null);

  return (
    <div className="page achievements">
      <section className="card">
        <div className="backup-head">
          <h2>成就 / 雪花</h2>
          <span className={data === null ? 'badge' : 'badge ok-badge'}>
            {loading ? '读取中' : data === null ? '未加载' : '已加载'}
          </span>
        </div>
        <p className="hint">
          雪花由签到、成就和抽奖发放。每个服务器各存一份配置，先填服务器 ID 再刷新，下面六个分区共用这一个 ID。
        </p>
        <div className="row achievement-form">
          <label className="field">
            <span>服务器 ID（记在浏览器本地，下次进来自动带出）</span>
            <input
              value={guildId}
              disabled={locked}
              placeholder="例如 123456789012345678"
              onChange={(event) => handleGuildChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void handleReload();
              }}
            />
          </label>
          <div className="actions achievement-actions">
            <button
              type="button"
              className="primary"
              disabled={loading || locked}
              onClick={() => void handleReload()}
            >
              {loading ? '正在读取…' : '刷新'}
            </button>
          </div>
        </div>
        <nav className="tabs achievement-tabs">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={item.id === section ? 'tab active' : 'tab'}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        {error === '' ? null : <p className="error">{error}</p>}
        {notice === '' ? null : <p className="ok">{notice}</p>}
        {rolesUnavailable ? (
          <p className="hint">读不到这个服务器的身份组列表（bot token 未配置或被 Discord 拒绝），身份组和频道都可以直接手填 ID。</p>
        ) : null}
      </section>

      <datalist id={ROLE_OPTIONS_ID}>
        {roles.map((role) => (
          <option key={role.id} value={role.id}>
            {role.name + ' (' + role.id + ')' + (role.assignable ? '' : ' · 机器人不可管理')}
          </option>
        ))}
      </datalist>
      <datalist id={ACHIEVEMENT_OPTIONS_ID}>
        {(data === null ? [] : data.achievements).map((item) => (
          <option key={item.id} value={item.id}>
            {(item.name === '' ? item.id : item.name) + ' (' + item.id + ')'}
          </option>
        ))}
      </datalist>

      {data === null ? (
        <section className="card">
          <p className="hint">
            {loading ? '正在读取这个服务器的成就数据…' : '填好服务器 ID 后点「刷新」，这里才会出现设置、成就、抽奖、商店和用户。'}
          </p>
        </section>
      ) : (
        <>
          {section === 'config' ? (
            <section className="card">
              <h2>签到与抽奖设置</h2>
              <p className="hint">
                签到一次得到「基础 + 步进 ×（连签天数 − 1）」，到封顶为止。抽奖一次扣「抽奖价格」，连续未中奖到「保底次数」时下一次必定出非空奖项；重复拿到已解锁的成就按时折成雪花。
              </p>
              <div className="row achievement-form">
                <label className="field">
                  <span>时区（IANA 名字）</span>
                  <input
                    value={configDraft.timezone}
                    disabled={locked}
                    placeholder="Asia/Shanghai"
                    onChange={(event) => updateConfigDraft({ timezone: event.target.value })}
                  />
                </label>
                <label className="field narrow">
                  <span>签到基础雪花</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={configDraft.checkinBase}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ checkinBase: event.target.value })}
                  />
                </label>
                <label className="field narrow">
                  <span>连签步进</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={configDraft.streakStep}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ streakStep: event.target.value })}
                  />
                </label>
              </div>
              <div className="row achievement-form">
                <label className="field narrow">
                  <span>连签封顶</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={configDraft.streakCap}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ streakCap: event.target.value })}
                  />
                </label>
                <label className="field narrow">
                  <span>抽奖价格</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={configDraft.gachaCost}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ gachaCost: event.target.value })}
                  />
                </label>
                <label className="field narrow">
                  <span>保底次数</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={configDraft.pityThreshold}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ pityThreshold: event.target.value })}
                  />
                </label>
                <label className="field narrow">
                  <span>重复成就折雪花</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={configDraft.duplicateSnowflakes}
                    disabled={locked}
                    onChange={(event) => updateConfigDraft({ duplicateSnowflakes: event.target.value })}
                  />
                </label>
              </div>
              <div className="row achievement-form">
                <label className="field">
                  <span>公告频道 ID（留空 = 不公告）</span>
                  <input
                    value={configDraft.announceChannelId}
                    disabled={locked}
                    placeholder="例如 987654321098765432"
                    onChange={(event) => updateConfigDraft({ announceChannelId: event.target.value })}
                  />
                </label>
              </div>

              <div className="achievement-panel-editor">
                <h2>成就面板</h2>
                <p className="hint">
                  玩家输入 /xiaoxue 打开的面板。标题、简介、页脚和按钮文字都显示在 Discord 里；按钮顺序数字小的排在前面，关掉的按钮不会出现。
                </p>
                <label className="row checkbox">
                  <input
                    type="checkbox"
                    checked={configDraft.panel.enabled}
                    disabled={locked}
                    onChange={(event) => updatePanelDraft({ enabled: event.target.checked })}
                  />
                  <span>启用成就面板</span>
                </label>
                <div className="row achievement-form">
                  <label className="field">
                    <span>面板标题</span>
                    <input
                      value={configDraft.panel.title}
                      disabled={locked}
                      maxLength={100}
                      placeholder="小雪花面板"
                      onChange={(event) => updatePanelDraft({ title: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>页脚（留空 = 不显示）</span>
                    <input
                      value={configDraft.panel.footer}
                      disabled={locked}
                      maxLength={200}
                      placeholder="例如 每天签到都有雪花"
                      onChange={(event) => updatePanelDraft({ footer: event.target.value })}
                    />
                  </label>
                </div>
                <label className="field">
                  <span>面板简介（留空 = 不显示）</span>
                  <textarea
                    rows={3}
                    maxLength={500}
                    value={configDraft.panel.description}
                    disabled={locked}
                    onChange={(event) => updatePanelDraft({ description: event.target.value })}
                  />
                </label>
                <ul className="items achievement-panel-buttons">
                  {configDraft.panel.buttons.map((button) => (
                    <li key={button.feature}>
                      <div className="achievement-panel-button-head">
                        <strong>{ACHIEVEMENT_PANEL_FEATURE_LABELS[button.feature]}</strong>
                        <span className="badge">{button.feature}</span>
                      </div>
                      <label className="field">
                        <span>按钮文字</span>
                        <input
                          value={button.label}
                          disabled={locked}
                          maxLength={80}
                          onChange={(event) => updatePanelButton(button.feature, { label: event.target.value })}
                        />
                      </label>
                      <label className="field narrow">
                        <span>顺序</span>
                        <input
                          type="number"
                          step={1}
                          value={button.order}
                          disabled={locked}
                          onChange={(event) => updatePanelButton(button.feature, { order: event.target.value })}
                        />
                      </label>
                      <label className="row checkbox">
                        <input
                          type="checkbox"
                          checked={button.enabled}
                          disabled={locked}
                          onChange={(event) => updatePanelButton(button.feature, { enabled: event.target.checked })}
                        />
                        <span>显示</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="actions achievement-actions">
                <button type="button" className="primary" disabled={locked} onClick={() => void handleSaveConfig()}>
                  保存设置
                </button>
                <button type="button" className="ghost" disabled={locked} onClick={resetConfigDraft}>
                  放弃修改
                </button>
                <span className="hint">时区用 IANA 名字，例如 Asia/Shanghai、UTC。</span>
              </div>
            </section>
          ) : null}

          {section === 'achievements' ? (
            <>
              <section className="card">
                <div className="backup-head">
                  <h2>成就</h2>
                  <span className="badge">{data.achievements.length} 条</span>
                </div>
                <p className="hint">
                  条件按 matchMode 全部或任一达成后解锁，解锁时发雪花、授身份组。身份组留空就只发雪花。
                </p>
                <div className="actions achievement-actions">
                  <button type="button" className="primary" disabled={locked} onClick={startCreateAchievement}>
                    新建成就
                  </button>
                </div>
                {data.achievements.length === 0 ? (
                  <p className="hint">这个服务器还没有成就。</p>
                ) : (
                  <ul className="items achievement-list">
                    {data.achievements.map((item) => (
                      <li key={item.id}>
                        <div className="achievement-item-head">
                          <strong>{item.name === '' ? item.id : item.name}</strong>
                          <span className={item.enabled ? 'badge ok-badge' : 'badge'}>
                            {item.enabled ? '启用' : '停用'}
                          </span>
                          <span className="badge">{item.matchMode === 'any' ? '任一条件' : '全部条件'}</span>
                          <span className="badge">奖励 {item.rewardSnowflakes} 雪花</span>
                          <span className="badge">排序 {item.sort}</span>
                        </div>
                        <p className="achievement-meta">{item.description === '' ? '没有描述' : item.description}</p>
                        <p className="achievement-meta">
                          解锁条件说明：
                          {item.conditionDescription === '' ? '未填写（解锁后不显示额外说明）' : item.conditionDescription}
                        </p>
                        <p className="achievement-meta">{describeConditions(item.conditions, item.matchMode)}</p>
                        <p className="achievement-meta">
                          身份组 {item.roleId === '' ? '不发放' : item.roleId} · 更新于 {formatTime(item.updatedAt)}
                        </p>
                        <div className="actions achievement-actions">
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => startEditAchievement(item)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="small danger"
                            disabled={locked}
                            onClick={() => void handleDeleteAchievement(item)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {achievementDraft === null ? null : (
                <section className="card">
                  <h2>{achievementDraft.id === null ? '新建成就' : '编辑成就'}</h2>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>名称</span>
                      <input
                        value={achievementDraft.name}
                        disabled={locked}
                        placeholder="例如 话痨"
                        onChange={(event) => updateAchievementDraft({ name: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>描述（后台备注）</span>
                      <input
                        value={achievementDraft.description}
                        disabled={locked}
                        placeholder="这条成就是什么"
                        onChange={(event) => updateAchievementDraft({ description: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>解锁条件说明（解锁后显示）</span>
                      <input
                        value={achievementDraft.conditionDescription}
                        disabled={locked}
                        maxLength={300}
                        placeholder="例如：常来聊天，就会突然解锁"
                        onChange={(event) => updateAchievementDraft({ conditionDescription: event.target.value })}
                      />
                    </label>
                  </div>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>授予身份组（可手填 ID，留空 = 不授）</span>
                      <input
                        list={ROLE_OPTIONS_ID}
                        value={achievementDraft.roleId}
                        disabled={locked}
                        placeholder="身份组 ID"
                        onChange={(event) => updateAchievementDraft({ roleId: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>奖励雪花</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={achievementDraft.rewardSnowflakes}
                        disabled={locked}
                        onChange={(event) => updateAchievementDraft({ rewardSnowflakes: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>排序</span>
                      <input
                        type="number"
                        step={1}
                        value={achievementDraft.sort}
                        disabled={locked}
                        onChange={(event) => updateAchievementDraft({ sort: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>条件判定</span>
                      <select
                        value={achievementDraft.matchMode}
                        disabled={locked}
                        onChange={(event) =>
                          updateAchievementDraft({ matchMode: event.target.value === 'any' ? 'any' : 'all' })
                        }
                      >
                        {ACHIEVEMENT_MATCH_MODES.map((mode) => (
                          <option key={mode} value={mode}>
                            {ACHIEVEMENT_MATCH_MODE_LABELS[mode]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label className="row checkbox">
                    <input
                      type="checkbox"
                      checked={achievementDraft.enabled}
                      onChange={(event) => updateAchievementDraft({ enabled: event.target.checked })}
                    />
                    <span>启用这条成就</span>
                  </label>

                  <h3>条件</h3>
                  <ul className="items achievement-conditions">
                    {achievementDraft.conditions.map((condition, index) => {
                      const keyLabel = ACHIEVEMENT_CONDITION_KEY_LABELS[condition.type];
                      return (
                        <li key={String(index)}>
                          <label className="field">
                            <span>类型</span>
                            <select
                              value={condition.type}
                              disabled={locked}
                              onChange={(event) =>
                                updateCondition(index, { type: toConditionType(event.target.value) })
                              }
                            >
                              {ACHIEVEMENT_CONDITION_TYPES.map((type) => (
                                <option key={type} value={type}>
                                  {ACHIEVEMENT_CONDITION_LABELS[type] + '（' + type + '）'}
                                </option>
                              ))}
                            </select>
                          </label>
                          {keyLabel === undefined ? null : (
                            <label className="field">
                              <span>{keyLabel}</span>
                              <input
                                value={condition.key}
                                disabled={locked}
                                placeholder={keyLabel}
                                onChange={(event) => updateCondition(index, { key: event.target.value })}
                              />
                            </label>
                          )}
                          <label className="field narrow">
                            <span>数值</span>
                            <input
                              type="number"
                              step={1}
                              value={condition.value}
                              disabled={locked}
                              onChange={(event) => updateCondition(index, { value: event.target.value })}
                            />
                          </label>
                          <button
                            type="button"
                            className="small danger"
                            disabled={locked}
                            onClick={() => removeCondition(index)}
                          >
                            删除条件
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {achievementDraft.conditions.length === 0 ? (
                    <p className="hint">至少要有一个条件，否则这条成就永远解锁不了。</p>
                  ) : null}
                  <div className="actions achievement-actions">
                    <button type="button" className="ghost" disabled={locked} onClick={addCondition}>
                      加一个条件
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={locked}
                      onClick={() => void handleSaveAchievement()}
                    >
                      保存
                    </button>
                    <button type="button" className="ghost" disabled={locked} onClick={() => setAchievementDraft(null)}>
                      取消
                    </button>
                  </div>
                </section>
              )}
            </>
          ) : null}

          {section === 'gacha' ? (
            <>
              <section className="card">
                <div className="backup-head">
                  <h2>抽奖池</h2>
                  <span className="badge">{data.gacha.length} 个奖项</span>
                </div>
                <p className="hint">
                  权重越大越容易抽到；库存留空表示不限，抽完即止的奖项填库存。空奖项只消耗一次抽奖。
                </p>
                <div className="actions achievement-actions">
                  <button type="button" className="primary" disabled={locked} onClick={startCreateGacha}>
                    新建奖项
                  </button>
                </div>
                {data.gacha.length === 0 ? (
                  <p className="hint">抽奖池还是空的。</p>
                ) : (
                  <ul className="items achievement-list">
                    {data.gacha.map((item) => (
                      <li key={item.id}>
                        <div className="achievement-item-head">
                          <strong>{item.label === '' ? '未命名奖项' : item.label}</strong>
                          <span className="badge">{GACHA_KIND_LABELS[item.kind]}</span>
                          <span className={item.enabled ? 'badge ok-badge' : 'badge'}>
                            {item.enabled ? '启用' : '停用'}
                          </span>
                          <span className="badge">权重 {item.weight}</span>
                          <span className="badge">库存 {item.stock === null ? '不限' : item.stock}</span>
                          <span className="badge">排序 {item.sort}</span>
                        </div>
                        <p className="achievement-meta">{describeGachaReward(item)}</p>
                        <div className="actions achievement-actions">
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => startEditGacha(item)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="small danger"
                            disabled={locked}
                            onClick={() => void handleDeleteGacha(item)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {gachaDraft === null ? null : (
                <section className="card">
                  <h2>{gachaDraft.id === null ? '新建奖项' : '编辑奖项'}</h2>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>类型</span>
                      <select
                        value={gachaDraft.kind}
                        disabled={locked}
                        onChange={(event) => updateGachaDraft({ kind: toGachaKind(event.target.value) })}
                      >
                        {GACHA_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {GACHA_KIND_LABELS[kind] + '（' + kind + '）'}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>标签（抽到时显示的名字）</span>
                      <input
                        value={gachaDraft.label}
                        disabled={locked}
                        placeholder="例如 一小把雪花"
                        onChange={(event) => updateGachaDraft({ label: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>权重</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={gachaDraft.weight}
                        disabled={locked}
                        onChange={(event) => updateGachaDraft({ weight: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>库存（留空 = 不限）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={gachaDraft.stock}
                        disabled={locked}
                        placeholder="不限"
                        onChange={(event) => updateGachaDraft({ stock: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>排序</span>
                      <input
                        type="number"
                        step={1}
                        value={gachaDraft.sort}
                        disabled={locked}
                        onChange={(event) => updateGachaDraft({ sort: event.target.value })}
                      />
                    </label>
                  </div>
                  {gachaDraft.kind === 'snowflakes' ? (
                    <div className="row achievement-form">
                      <label className="field narrow">
                        <span>雪花数</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={gachaDraft.snowflakes}
                          disabled={locked}
                          onChange={(event) => updateGachaDraft({ snowflakes: event.target.value })}
                        />
                      </label>
                    </div>
                  ) : null}
                  {gachaDraft.kind === 'achievement' ? (
                    <div className="row achievement-form">
                      <label className="field">
                        <span>成就（下拉或手填 ID）</span>
                        <input
                          list={ACHIEVEMENT_OPTIONS_ID}
                          value={gachaDraft.achievementId}
                          disabled={locked}
                          placeholder="成就 ID"
                          onChange={(event) => updateGachaDraft({ achievementId: event.target.value })}
                        />
                      </label>
                      <label className="field narrow">
                        <span>重复时折雪花</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={gachaDraft.duplicateSnowflakes}
                          disabled={locked}
                          onChange={(event) => updateGachaDraft({ duplicateSnowflakes: event.target.value })}
                        />
                      </label>
                    </div>
                  ) : null}
                  {gachaDraft.kind === 'role' ? (
                    <div className="row achievement-form">
                      <label className="field">
                        <span>身份组（下拉或手填 ID）</span>
                        <input
                          list={ROLE_OPTIONS_ID}
                          value={gachaDraft.roleId}
                          disabled={locked}
                          placeholder="身份组 ID"
                          onChange={(event) => updateGachaDraft({ roleId: event.target.value })}
                        />
                      </label>
                      <label className="field narrow">
                        <span>天数（0 = 永久）</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={gachaDraft.durationDays}
                          disabled={locked}
                          onChange={(event) => updateGachaDraft({ durationDays: event.target.value })}
                        />
                      </label>
                    </div>
                  ) : null}
                  {gachaDraft.kind === 'empty' ? (
                    <p className="hint">空奖项不发任何奖励，抽到只消耗一次抽奖并计入保底。</p>
                  ) : null}
                  <label className="row checkbox">
                    <input
                      type="checkbox"
                      checked={gachaDraft.enabled}
                      onChange={(event) => updateGachaDraft({ enabled: event.target.checked })}
                    />
                    <span>启用这个奖项</span>
                  </label>
                  <div className="actions achievement-actions">
                    <button type="button" className="primary" disabled={locked} onClick={() => void handleSaveGacha()}>
                      保存
                    </button>
                    <button type="button" className="ghost" disabled={locked} onClick={() => setGachaDraft(null)}>
                      取消
                    </button>
                  </div>
                </section>
              )}
            </>
          ) : null}

          {section === 'shop' ? (
            <>
              <section className="card">
                <div className="backup-head">
                  <h2>身份组商店</h2>
                  <span className="badge">{data.shop.length} 件商品</span>
                </div>
                <p className="hint">用户用雪花买身份组，天数填 0 表示永久，库存留空表示不限。</p>
                <div className="actions achievement-actions">
                  <button type="button" className="primary" disabled={locked} onClick={startCreateShop}>
                    新建商品
                  </button>
                </div>
                {data.shop.length === 0 ? (
                  <p className="hint">商店还是空的。</p>
                ) : (
                  <ul className="items achievement-list">
                    {data.shop.map((item) => (
                      <li key={item.id}>
                        <div className="achievement-item-head">
                          <strong>{item.name === '' ? item.id : item.name}</strong>
                          <span className={item.enabled ? 'badge ok-badge' : 'badge'}>
                            {item.enabled ? '上架' : '下架'}
                          </span>
                          <span className="badge">价格 {item.price}</span>
                          <span className="badge">库存 {item.stock === null ? '不限' : item.stock}</span>
                          <span className="badge">排序 {item.sort}</span>
                        </div>
                        <p className="achievement-meta">
                          {item.description === '' ? '没有描述' : item.description}
                        </p>
                        <p className="achievement-meta">{describeShopReward(item)}</p>
                        <div className="actions achievement-actions">
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => startEditShop(item)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="small danger"
                            disabled={locked}
                            onClick={() => void handleDeleteShop(item)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {shopDraft === null ? null : (
                <section className="card">
                  <h2>{shopDraft.id === null ? '新建商品' : '编辑商品'}</h2>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>名称</span>
                      <input
                        value={shopDraft.name}
                        disabled={locked}
                        placeholder="例如 粉色身份组 30 天"
                        onChange={(event) => updateShopDraft({ name: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>描述</span>
                      <input
                        value={shopDraft.description}
                        disabled={locked}
                        placeholder="商品说明"
                        onChange={(event) => updateShopDraft({ description: event.target.value })}
                      />
                    </label>
                  </div>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>身份组（下拉或手填 ID）</span>
                      <input
                        list={ROLE_OPTIONS_ID}
                        value={shopDraft.roleId}
                        disabled={locked}
                        placeholder="身份组 ID"
                        onChange={(event) => updateShopDraft({ roleId: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>价格（雪花）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={shopDraft.price}
                        disabled={locked}
                        onChange={(event) => updateShopDraft({ price: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>天数（0 = 永久）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={shopDraft.durationDays}
                        disabled={locked}
                        onChange={(event) => updateShopDraft({ durationDays: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>库存（留空 = 不限）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={shopDraft.stock}
                        disabled={locked}
                        placeholder="不限"
                        onChange={(event) => updateShopDraft({ stock: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>排序</span>
                      <input
                        type="number"
                        step={1}
                        value={shopDraft.sort}
                        disabled={locked}
                        onChange={(event) => updateShopDraft({ sort: event.target.value })}
                      />
                    </label>
                  </div>
                  <label className="row checkbox">
                    <input
                      type="checkbox"
                      checked={shopDraft.enabled}
                      onChange={(event) => updateShopDraft({ enabled: event.target.checked })}
                    />
                    <span>上架这件商品</span>
                  </label>
                  <div className="actions achievement-actions">
                    <button type="button" className="primary" disabled={locked} onClick={() => void handleSaveShop()}>
                      保存
                    </button>
                    <button type="button" className="ghost" disabled={locked} onClick={() => setShopDraft(null)}>
                      取消
                    </button>
                  </div>
                </section>
              )}
            </>
          ) : null}

          {section === 'claim' ? (
            <>
              <section className="card">
                <div className="backup-head">
                  <h2>身份组领取</h2>
                  <span className="badge">{claims.length} 个领取项</span>
                </div>
                <p className="hint">
                  达标的人自己在面板里领身份组，不花雪花；名额留空表示不限（已领 + 待发放一起占名额），限时天数填 0 表示永久。
                </p>
                {claimsError === '' ? null : <p className="error">{claimsError}</p>}
                {rolesUnavailable && roles.length === 0 ? (
                  <p className="hint">角色列表读不出来，身份组直接手填 ID。</p>
                ) : null}
                <div className="actions achievement-actions">
                  <button type="button" className="primary" disabled={locked} onClick={startCreateClaim}>
                    新建领取项
                  </button>
                </div>
                {claims.length === 0 ? (
                  <p className="hint">还没有可领取的身份组。</p>
                ) : (
                  <ul className="items achievement-list">
                    {claims.map((claim) => (
                      <li key={claim.id}>
                        <div className="achievement-item-head">
                          <strong>{claim.label === '' ? claim.id : claim.label}</strong>
                          <span className={claim.enabled ? 'badge ok-badge' : 'badge'}>
                            {claim.enabled ? '启用' : '停用'}
                          </span>
                          <span className="badge">{describeClaimCondition(claim)}</span>
                          <span className="badge">
                            已领 {claim.grantedCount} / {claim.capacity === null ? '不限' : claim.capacity}
                          </span>
                          <span className="badge">
                            {claim.durationDays > 0 ? '限时 ' + String(claim.durationDays) + ' 天' : '永久'}
                          </span>
                          <span className="badge">排序 {claim.sort}</span>
                          <span className={claim.panelMessageId === '' ? 'badge' : 'badge ok-badge'}>
                            {claim.panelMessageId === '' ? '常驻消息：未发布' : '常驻消息：已发布'}
                          </span>
                        </div>
                        <p className="achievement-meta">身份组 {claim.roleId === '' ? '（未填）' : claim.roleId}</p>
                        <p className="achievement-meta">
                          {claim.description === '' ? '没有描述' : claim.description}
                        </p>
                        <p className="achievement-meta">
                          名额：{describeClaimQuota(claim)}
                          {claim.pendingCount > 0 ? ' · 待发放 ' + String(claim.pendingCount) : ''}
                        </p>
                        <div className="actions achievement-actions">
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => startEditClaim(claim)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="small danger"
                            disabled={locked}
                            onClick={() => void handleDeleteClaim(claim)}
                          >
                            删除
                          </button>
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => void toggleClaimRecords(claim)}
                          >
                            {expandedClaimId === claim.id ? '收起记录' : '领取记录'}
                          </button>
                        </div>
                        {expandedClaimId === claim.id ? (
                          recordsLoading ? (
                            <p className="hint">读取领取记录中…</p>
                          ) : claimRecords.length === 0 ? (
                            <p className="hint">还没有人领取。</p>
                          ) : (
                            <ul className="items achievement-grants">
                              {claimRecords.map((record) => (
                                <li key={record.id}>
                                  <div className="achievement-grant-main">
                                    <div className="achievement-item-head">
                                      <strong>{record.userId}</strong>
                                      <span
                                        className={
                                          record.status === 'granted'
                                            ? 'badge ok-badge'
                                            : record.status === 'failed'
                                              ? 'badge danger-badge'
                                              : 'badge'
                                        }
                                      >
                                        {GRANT_STATUS_LABELS[record.status] ?? record.status}
                                      </span>
                                    </div>
                                    <p className="achievement-meta">
                                      到期 {record.expiresAt === null ? '永久' : formatTime(record.expiresAt)}
                                    </p>
                                    {record.error === '' ? null : (
                                      <p className="achievement-meta">错误 {record.error}</p>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    className="small danger"
                                    disabled={locked}
                                    onClick={() => void handleRevokeClaimGrant(claim, record)}
                                  >
                                    撤销
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {claimDraft === null ? null : (
                <section className="card">
                  <h2>{claimDraft.id === null ? '新建领取项' : '编辑领取项'}</h2>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>名称</span>
                      <input
                        value={claimDraft.label}
                        disabled={locked}
                        placeholder="例如 活跃成员专享"
                        onChange={(event) => updateClaimDraft({ label: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>描述</span>
                      <input
                        value={claimDraft.description}
                        disabled={locked}
                        placeholder="面板上显示的说明"
                        onChange={(event) => updateClaimDraft({ description: event.target.value })}
                      />
                    </label>
                  </div>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>身份组（只列 bot 授得了的）</span>
                      {roles.length === 0 ? (
                        <input
                          value={claimDraft.roleId}
                          disabled={locked}
                          placeholder="身份组 ID"
                          onChange={(event) => updateClaimDraft({ roleId: event.target.value })}
                        />
                      ) : (
                        <select
                          value={claimDraft.roleId}
                          disabled={locked}
                          onChange={(event) => updateClaimDraft({ roleId: event.target.value })}
                        >
                          <option value="">选择身份组</option>
                          {roles.map((role) => (
                            <option key={role.id} value={role.id} disabled={!role.assignable}>
                              {role.name +
                                ' (' +
                                role.id +
                                ')' +
                                (role.assignable ? '' : ' · bot 授不了这个身份组')}
                            </option>
                          ))}
                          {claimDraft.roleId === '' || roles.some((role) => role.id === claimDraft.roleId) ? null : (
                            <option value={claimDraft.roleId}>{claimDraft.roleId + '（不在当前列表里）'}</option>
                          )}
                        </select>
                      )}
                    </label>
                    <label className="field">
                      <span>门槛</span>
                      <select
                        value={claimDraft.conditionType}
                        disabled={locked}
                        onChange={(event) =>
                          updateClaimDraft({ conditionType: toClaimConditionType(event.target.value) })
                        }
                      >
                        {ROLE_CLAIM_CONDITION_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {ROLE_CLAIM_CONDITION_LABELS[type]}
                          </option>
                        ))}
                      </select>
                    </label>
                    {claimDraft.conditionType === 'has_role' ? (
                      <label className="field">
                        <span>已有身份组 ID</span>
                        <input
                          list={ROLE_OPTIONS_ID}
                          value={claimDraft.conditionKey}
                          disabled={locked}
                          placeholder="身份组 ID"
                          onChange={(event) => updateClaimDraft({ conditionKey: event.target.value })}
                        />
                      </label>
                    ) : claimDraft.conditionType === 'none' ? null : (
                      <label className="field narrow">
                        <span>门槛数值</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={claimDraft.conditionValue}
                          disabled={locked}
                          onChange={(event) => updateClaimDraft({ conditionValue: event.target.value })}
                        />
                      </label>
                    )}
                  </div>
                  <div className="row achievement-form">
                    <label className="field narrow">
                      <span>名额（留空 = 不限）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={claimDraft.capacity}
                        disabled={locked}
                        placeholder="不限"
                        onChange={(event) => updateClaimDraft({ capacity: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>限时天数（0 = 永久）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={claimDraft.durationDays}
                        disabled={locked}
                        onChange={(event) => updateClaimDraft({ durationDays: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>排序</span>
                      <input
                        type="number"
                        step={1}
                        value={claimDraft.sort}
                        disabled={locked}
                        onChange={(event) => updateClaimDraft({ sort: event.target.value })}
                      />
                    </label>
                  </div>
                  <label className="row checkbox">
                    <input
                      type="checkbox"
                      checked={claimDraft.enabled}
                      onChange={(event) => updateClaimDraft({ enabled: event.target.checked })}
                    />
                    <span>在面板里开放领取</span>
                  </label>
                  <h3>常驻领取消息</h3>
                  <p className="hint">
                    每条领取项各自发一条常驻消息：先保存本页配置，再点「发布 / 更新常驻消息」，之后每次发布改的都是同一条。
                  </p>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>频道 ID（发布前必填）</span>
                      <input
                        value={claimDraft.panelChannelId}
                        disabled={locked}
                        maxLength={64}
                        placeholder="例如 123456789012345678"
                        onChange={(event) => updateClaimDraft({ panelChannelId: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>标题（留空 = 用身份组名）</span>
                      <input
                        value={claimDraft.panelTitle}
                        disabled={locked}
                        maxLength={100}
                        placeholder="例如 活跃成员专享"
                        onChange={(event) => updateClaimDraft({ panelTitle: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>页脚（留空 = 不显示）</span>
                      <input
                        value={claimDraft.panelFooter}
                        disabled={locked}
                        maxLength={200}
                        placeholder="例如 达标后自己来领"
                        onChange={(event) => updateClaimDraft({ panelFooter: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>领取按钮（留空 = 领取）</span>
                      <input
                        value={claimDraft.panelClaimLabel}
                        disabled={locked}
                        maxLength={80}
                        placeholder="领取"
                        onChange={(event) => updateClaimDraft({ panelClaimLabel: event.target.value })}
                      />
                    </label>
                    <label className="field narrow">
                      <span>退还按钮（留空 = 退还）</span>
                      <input
                        value={claimDraft.panelDropLabel}
                        disabled={locked}
                        maxLength={80}
                        placeholder="退还"
                        onChange={(event) => updateClaimDraft({ panelDropLabel: event.target.value })}
                      />
                    </label>
                  </div>
                  <label className="field">
                    <span>正文（留空 = 条件与名额自动生成）</span>
                    <textarea
                      rows={3}
                      value={claimDraft.panelDescription}
                      disabled={locked}
                      maxLength={2000}
                      onChange={(event) => updateClaimDraft({ panelDescription: event.target.value })}
                    />
                  </label>
                  <div className="actions achievement-actions">
                    <button
                      type="button"
                      className="small"
                      disabled={locked || claimDraft.id === null}
                      onClick={() => void handlePublishClaim()}
                    >
                      发布 / 更新常驻消息
                    </button>
                    <span className="hint">
                      {claimDraft.id === null
                        ? '先保存这条配置，再发布常驻消息。'
                        : editingClaim === null || editingClaim.panelMessageId === ''
                          ? '当前消息 ID：还没发布。'
                          : '当前消息 ID：' + editingClaim.panelMessageId}
                    </span>
                  </div>
                  <div className="actions achievement-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={locked}
                      onClick={() => void handleSaveClaim()}
                    >
                      保存
                    </button>
                    <button type="button" className="ghost" disabled={locked} onClick={() => setClaimDraft(null)}>
                      取消
                    </button>
                  </div>
                </section>
              )}
            </>
          ) : null}

          {section === 'users' ? (
            <>
              <section className="card">
                <h2>用户</h2>
                <p className="hint">按显示名或用户 ID 查，留空查询就是最近更新的 50 人。查不到的人也可以直接手填用户 ID 操作。</p>
                <div className="row achievement-form">
                  <label className="field">
                    <span>查询（显示名 / 用户 ID）</span>
                    <input
                      value={userQuery}
                      disabled={locked}
                      placeholder="用户名或 123456789012345678"
                      onChange={(event) => setUserQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void handleSearchUsers();
                      }}
                    />
                  </label>
                  <div className="actions achievement-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={locked}
                      onClick={() => void handleSearchUsers()}
                    >
                      查询
                    </button>
                  </div>
                </div>
                {usersLoaded && users.length === 0 ? (
                  <p className="hint">这个服务器还没有成就系统的用户记录。</p>
                ) : null}
                {users.length === 0 ? null : (
                  <ul className="items achievement-list">
                    {users.map((user) => (
                      <li key={user.userId}>
                        <div className="achievement-item-head">
                          <strong>{user.displayName === '' ? user.userId : user.displayName}</strong>
                          <span className="badge">{user.userId}</span>
                          {userDetail !== null && userDetail.userId === user.userId ? (
                            <span className="badge ok-badge">已打开</span>
                          ) : null}
                        </div>
                        <p className="achievement-meta">
                          余额 {user.balance} · 连签 {user.checkinStreak} 天 · 签到 {user.checkinCount} 次 · 发言{' '}
                          {user.messages} · 抽奖 {user.gachaRolls} 次
                        </p>
                        <div className="actions achievement-actions">
                          <button
                            type="button"
                            className="small"
                            disabled={locked}
                            onClick={() => void handleOpenUser(user.userId)}
                          >
                            查看详情
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {userDetail === null ? null : (
                <section className="card">
                  <div className="backup-head">
                    <h2>{userDetail.displayName === '' ? userDetail.userId : userDetail.displayName}</h2>
                    <span className="badge">{userDetail.userId}</span>
                  </div>
                  <p className="hint">
                    余额 {userDetail.balance} · 累计获得 {userDetail.totalEarned} · 累计消费 {userDetail.totalSpent} ·
                    解锁成就 {userDetail.unlocks.length} · 保底计数 {userDetail.pityCounter}/
                    {data.config.pityThreshold}
                  </p>

                  <h3>调整雪花</h3>
                  <div className="row achievement-form">
                    <label className="field narrow">
                      <span>数量（正数加 / 负数减）</span>
                      <input
                        type="number"
                        step={1}
                        value={adjustDelta}
                        disabled={locked}
                        placeholder="例如 50 或 -20"
                        onChange={(event) => setAdjustDelta(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span>原因（写进流水）</span>
                      <input
                        value={adjustReason}
                        disabled={locked}
                        placeholder="例如 活动补偿"
                        onChange={(event) => setAdjustReason(event.target.value)}
                      />
                    </label>
                    <div className="actions achievement-actions">
                      <button type="button" className="primary" disabled={locked} onClick={() => void handleAdjust()}>
                        调整余额
                      </button>
                    </div>
                  </div>

                  <h3>手动发放</h3>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>成就（下拉或手填 ID）</span>
                      <input
                        list={ACHIEVEMENT_OPTIONS_ID}
                        value={grantAchievementId}
                        disabled={locked}
                        placeholder="成就 ID"
                        onChange={(event) => setGrantAchievementId(event.target.value)}
                      />
                    </label>
                    <div className="actions achievement-actions">
                      <button
                        type="button"
                        className="primary"
                        disabled={locked}
                        onClick={() => void handleGrantAchievement()}
                      >
                        授予成就
                      </button>
                    </div>
                  </div>
                  <div className="row achievement-form">
                    <label className="field">
                      <span>身份组（下拉或手填 ID）</span>
                      <input
                        list={ROLE_OPTIONS_ID}
                        value={grantRoleId}
                        disabled={locked}
                        placeholder="身份组 ID"
                        onChange={(event) => setGrantRoleId(event.target.value)}
                      />
                    </label>
                    <label className="field narrow">
                      <span>天数（0 = 永久）</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={grantRoleDays}
                        disabled={locked}
                        onChange={(event) => setGrantRoleDays(event.target.value)}
                      />
                    </label>
                    <div className="actions achievement-actions">
                      <button type="button" className="primary" disabled={locked} onClick={() => void handleGrantRole()}>
                        授予身份组
                      </button>
                    </div>
                  </div>

                  <h3>解锁成就（{userDetail.unlocks.length}）</h3>
                  {userDetail.unlocks.length === 0 ? (
                    <p className="hint">还没有解锁任何成就。</p>
                  ) : (
                    <ul className="items achievement-unlocks">
                      {userDetail.unlocks.map((unlock) => (
                        <li key={unlock.achievementId}>
                          <strong>{unlock.name === '' ? unlock.achievementId : unlock.name}</strong>
                          <span className="achievement-meta">
                            {unlock.achievementId} · 来源 {unlock.source} · {formatTime(unlock.unlockedAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h3>身份组发放（{userDetail.grants.length}）</h3>
                  {userDetail.grants.length === 0 ? (
                    <p className="hint">还没有发过身份组。</p>
                  ) : (
                    <ul className="items achievement-grants">
                      {userDetail.grants.map((grant) => (
                        <li key={grant.id}>
                          <div className="achievement-grant-main">
                            <div className="achievement-item-head">
                              <strong>
                                {grant.roleName === undefined || grant.roleName === ''
                                  ? grant.roleId
                                  : grant.roleName}
                              </strong>
                              <span className="badge">{grant.roleId}</span>
                              <span
                                className={
                                  grant.status === 'failed'
                                    ? 'badge danger-badge'
                                    : grant.status === 'granted'
                                      ? 'badge ok-badge'
                                      : 'badge'
                                }
                              >
                                {GRANT_STATUS_LABELS[grant.status] ?? grant.status}
                              </span>
                            </div>
                            <p className="achievement-meta">
                              来源 {GRANT_SOURCE_LABELS[grant.source] ?? grant.source} · 到期{' '}
                              {grant.expiresAt === null ? '永久' : formatTime(grant.expiresAt)}
                              {grant.error === '' ? '' : ' · 失败原因 ' + grant.error}
                            </p>
                          </div>
                          <div className="actions achievement-actions">
                            {grant.status === 'failed' ? (
                              <button
                                type="button"
                                className="small"
                                disabled={locked}
                                onClick={() => void handleRetryGrant(grant)}
                              >
                                重试发放
                              </button>
                            ) : null}
                            {grant.status === 'pending' || grant.status === 'granted' ? (
                              <button
                                type="button"
                                className="small danger"
                                disabled={locked}
                                onClick={() => void handleRevokeGrant(grant)}
                              >
                                撤销
                              </button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h3>雪花流水（最近 {userDetail.ledger.length} 条）</h3>
                  {userDetail.ledger.length === 0 ? (
                    <p className="hint">还没有流水。</p>
                  ) : (
                    <ul className="items achievement-ledger">
                      {userDetail.ledger.map((entry, index) => (
                        <li key={String(index)}>
                          <span
                            className={
                              entry.delta >= 0 ? 'achievement-delta plus' : 'achievement-delta minus'
                            }
                          >
                            {formatDelta(entry.delta)}
                          </span>
                          <span className="achievement-meta">
                            余额 {entry.balanceAfter} · {entry.reason === '' ? '未写原因' : entry.reason} ·{' '}
                            {formatTime(entry.createdAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

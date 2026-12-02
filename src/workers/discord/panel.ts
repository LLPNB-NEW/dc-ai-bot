/**
 * /xiaoxue 面板的 Discord payload 构造与 custom_id 解析。
 * 只负责“长什么样”，经济动作仍由 handler 调 AchievementPort 执行。
 */
import type {
  AchievementConfig,
  AchievementPanelButton,
  AchievementPanelFeature,
  AchievementProfile,
  AchievementProgressLine,
  RoleClaim,
  ShopItem,
} from '../../core/achievements/types';
import { normalizePanelConfig } from '../../core/achievements/panel';
import { claimListEmbed, claimSelectRows } from './claim-panel';

export const PANEL_PREFIX = 'xiaoxue';
export const PANEL_ACTION_HOME = 'home';
export const PANEL_ACTION_SHOP_SELECT = 'shop-select';
export const PANEL_ACTION_SHOP_BUY = 'shop-buy';
/** 领身份组的三个动作都不带 userId：常驻消息是给大家点的，操作者从 interaction 现取 */
export const PANEL_ACTION_CLAIM_SELECT = 'claim-select';
export const PANEL_ACTION_CLAIM_PICK = 'claim-pick';
export const PANEL_ACTION_CLAIM_DROP = 'claim-drop';

export interface PanelEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface PanelEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: PanelEmbedField[];
  footer?: { text: string };
}

export interface PanelButton {
  type: 2;
  style: number;
  label: string;
  custom_id: string;
  emoji?: { name: string };
  disabled?: boolean;
}

export interface PanelSelectOption {
  label: string;
  value: string;
  description?: string;
}

export interface PanelSelect {
  type: 3;
  custom_id: string;
  placeholder: string;
  min_values: number;
  max_values: number;
  options: PanelSelectOption[];
}

export interface PanelActionRow {
  type: 1;
  components: (PanelButton | PanelSelect)[];
}

export interface PanelPayload {
  content?: string;
  embeds?: PanelEmbed[];
  components?: PanelActionRow[];
}

export type PanelActionKind =
  | AchievementPanelFeature
  | typeof PANEL_ACTION_HOME
  | typeof PANEL_ACTION_SHOP_SELECT
  | typeof PANEL_ACTION_SHOP_BUY
  | typeof PANEL_ACTION_CLAIM_SELECT
  | typeof PANEL_ACTION_CLAIM_PICK
  | typeof PANEL_ACTION_CLAIM_DROP;

export interface PanelAction {
  action: PanelActionKind;
  userId: string;
  itemId: string;
}

const PANEL_ACTIONS: readonly PanelActionKind[] = [
  'checkin',
  'profile',
  'achievements',
  'gacha',
  'shop',
  'claim',
  PANEL_ACTION_HOME,
  PANEL_ACTION_SHOP_SELECT,
  PANEL_ACTION_SHOP_BUY,
  PANEL_ACTION_CLAIM_SELECT,
  PANEL_ACTION_CLAIM_PICK,
  PANEL_ACTION_CLAIM_DROP,
];

const FEATURE_META: Record<AchievementPanelFeature, { emoji: string; style: number }> = {
  checkin: { emoji: '📅', style: 1 },
  profile: { emoji: '👤', style: 2 },
  achievements: { emoji: '🏆', style: 2 },
  gacha: { emoji: '🎰', style: 1 },
  shop: { emoji: '🛒', style: 2 },
  claim: { emoji: '🎫', style: 1 },
};

const COLOR_OK = 0x57f287;
const COLOR_BAD = 0xed4245;
const COLOR_INFO = 0x5865f2;

function clip(value: string, limit: number): string {
  const trimmed = value.trim();
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit - 1) + '…';
}

function customId(action: PanelActionKind, userId: string, itemId = ''): string {
  return itemId === ''
    ? PANEL_PREFIX + ':' + action + ':' + userId
    : PANEL_PREFIX + ':' + action + ':' + userId + ':' + itemId;
}

export function parsePanelCustomId(raw: string): PanelAction | null {
  const parts = raw.split(':');
  if (parts.length < 2 || parts[0] !== PANEL_PREFIX) return null;
  const action = parts[1] as PanelActionKind;
  if (!PANEL_ACTIONS.includes(action)) return null;
  // 领取三个动作不绑人：第三段是 claimId 而不是 userId。
  if (action === PANEL_ACTION_CLAIM_SELECT) {
    return parts.length === 2 ? { action, userId: '', itemId: '' } : null;
  }
  if (action === PANEL_ACTION_CLAIM_PICK || action === PANEL_ACTION_CLAIM_DROP) {
    const claimId = (parts[2] ?? '').trim();
    return claimId === '' ? null : { action, userId: '', itemId: claimId };
  }
  if (parts.length < 3) return null;
  const userId = parts[2] ?? '';
  if (userId === '') return null;
  return { action, userId, itemId: parts[3] ?? '' };
}

function homeButton(userId: string): PanelButton {
  return { type: 2, style: 2, label: '返回面板', custom_id: customId(PANEL_ACTION_HOME, userId), emoji: { name: '🏠' } };
}

function actionRow(buttons: PanelButton[]): PanelActionRow[] {
  return buttons.length === 0 ? [] : [{ type: 1, components: buttons.slice(0, 5) }];
}

/** 主面板按钮会超过 5 个（默认 6 个），按每行 5 个折行，最多 5 行。 */
function actionRows(buttons: PanelButton[]): PanelActionRow[] {
  const rows: PanelActionRow[] = [];
  for (let index = 0; index < buttons.length && rows.length < 5; index += 5) {
    rows.push({ type: 1, components: buttons.slice(index, index + 5) });
  }
  return rows;
}

function panelButton(button: AchievementPanelButton, userId: string): PanelButton {
  const meta = FEATURE_META[button.feature];
  return {
    type: 2,
    style: meta.style,
    label: clip(button.label, 80),
    custom_id: customId(button.feature, userId),
    emoji: { name: meta.emoji },
  };
}

function panelOf(config: AchievementConfig): AchievementConfig['panel'] {
  return normalizePanelConfig(config.panel);
}

function footerOf(panel: AchievementConfig['panel']): { text: string } | undefined {
  return panel.footer === '' ? undefined : { text: clip(panel.footer, 200) };
}

function statusFields(profile: AchievementProfile): PanelEmbedField[] {
  return [
    { name: '雪花', value: String(profile.balance), inline: true },
    { name: '签到', value: '累计 ' + profile.checkinCount + ' 天 · 连签 ' + profile.checkinStreak + ' 天', inline: true },
    { name: '成就', value: '已解锁 ' + profile.unlockedCount + ' 个', inline: true },
    { name: '发言', value: String(profile.messages), inline: true },
  ];
}

export function buildHomeView(config: AchievementConfig, profile: AchievementProfile, userId: string): PanelPayload {
  const panel = panelOf(config);
  const embed: PanelEmbed = {
    title: clip(panel.title, 256),
    color: COLOR_INFO,
    fields: statusFields(profile),
  };
  if (panel.description !== '') embed.description = clip(panel.description, 4000);
  const footer = footerOf(panel);
  if (footer !== undefined) embed.footer = footer;
  const buttons = panel.buttons.filter((button) => button.enabled).map((button) => panelButton(button, userId));
  return { embeds: [embed], components: actionRows(buttons) };
}

export function buildProfileView(profile: AchievementProfile, userId: string): PanelPayload {
  const embed: PanelEmbed = {
    title: '我的资料',
    color: COLOR_INFO,
    description: profile.displayName === '' ? undefined : clip(profile.displayName, 200),
    fields: statusFields(profile),
  };
  return { embeds: [embed], components: actionRow([homeButton(userId)]) };
}

function unlockedLine(line: AchievementProgressLine): string {
  const title = '✅ ' + line.name + '（' + line.unlockedAt.slice(0, 10) + '）';
  const note = line.conditionDescription.trim();
  return note === '' ? title : title + '\n　　' + note;
}

export function buildAchievementsView(profile: AchievementProfile, userId: string): PanelPayload {
  // 未解锁成就的名称与条件不展示，保留“以后会突然解锁”的惊喜感。
  const unlocked = profile.achievements.filter((line) => line.unlockedAt !== '');
  const description = unlocked.length === 0 ? '还没有解锁任何成就，继续玩吧。' : clip(unlocked.map(unlockedLine).join('\n'), 4000);
  const embed: PanelEmbed = {
    title: '已解锁成就 · ' + unlocked.length,
    color: COLOR_INFO,
    description,
  };
  return { embeds: [embed], components: actionRow([homeButton(userId)]) };
}

function shopLine(item: ShopItem): string {
  const duration = item.durationDays > 0 ? item.durationDays + ' 天' : '永久';
  const stock = item.stock === null ? '不限量' : '剩 ' + item.stock;
  return '• **' + item.name + '** — ' + item.price + ' 雪花 / ' + duration + ' / ' + stock;
}

export function buildShopView(items: readonly ShopItem[], userId: string): PanelPayload {
  const embed: PanelEmbed = {
    title: '雪花商店',
    color: COLOR_INFO,
    description:
      items.length === 0 ? '商店里还没有上架商品。' : clip(items.slice(0, 20).map(shopLine).join('\n'), 4000),
  };
  const components: PanelActionRow[] = [];
  if (items.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: customId(PANEL_ACTION_SHOP_SELECT, userId),
          placeholder: '选一件想买的东西',
          min_values: 1,
          max_values: 1,
          options: items.slice(0, 25).map((item) => ({
            label: clip(item.name, 100),
            value: item.id,
            description: clip(item.price + ' 雪花 · ' + (item.durationDays > 0 ? item.durationDays + ' 天' : '永久'), 100),
          })),
        },
      ],
    });
  }
  components.push({ type: 1, components: [homeButton(userId)] });
  return { embeds: [embed], components };
}

export function buildShopDetailView(item: ShopItem, userId: string): PanelPayload {
  const embed: PanelEmbed = {
    title: clip(item.name, 256),
    color: COLOR_INFO,
    description: item.description === '' ? undefined : clip(item.description, 4000),
    fields: [
      { name: '价格', value: item.price + ' 雪花', inline: true },
      { name: '期限', value: item.durationDays > 0 ? item.durationDays + ' 天' : '永久', inline: true },
      { name: '库存', value: item.stock === null ? '不限量' : '剩 ' + item.stock, inline: true },
    ],
  };
  return {
    embeds: [embed],
    components: actionRow([
      {
        type: 2,
        style: 3,
        label: '确认购买',
        custom_id: customId(PANEL_ACTION_SHOP_BUY, userId, item.id),
        emoji: { name: '💳' },
      },
      homeButton(userId),
    ]),
  };
}

function claimActionId(action: typeof PANEL_ACTION_CLAIM_PICK | typeof PANEL_ACTION_CLAIM_DROP, claimId: string): string {
  return PANEL_PREFIX + ':' + action + ':' + claimId;
}

/** 领取分区：下拉列可领的，选中后才出现「领取 / 退还」两个动作。 */
export function buildClaimView(claims: readonly RoleClaim[], userId: string, selectedClaimId = ''): PanelPayload {
  const embed = claimListEmbed(claims);
  const components: PanelActionRow[] = claimSelectRows(claims);
  const selected = claims.find((claim) => claim.enabled && claim.id === selectedClaimId);
  const buttons: PanelButton[] = [];
  if (selected !== undefined) {
    embed.description = clip((embed.description ?? '') + '\n\n已选择：**' + clip(selected.label, 80) + '**', 4000);
    buttons.push({
      type: 2,
      style: 1,
      label: clip(selected.panelClaimLabel, 80) || '领取',
      custom_id: claimActionId(PANEL_ACTION_CLAIM_PICK, selected.id),
      emoji: { name: '🎫' },
    });
    buttons.push({
      type: 2,
      style: 4,
      label: clip(selected.panelDropLabel, 80) || '退还',
      custom_id: claimActionId(PANEL_ACTION_CLAIM_DROP, selected.id),
      emoji: { name: '↩️' },
    });
  }
  buttons.push(homeButton(userId));
  components.push(...actionRow(buttons));
  return { embeds: [embed], components };
}

export function buildResultView(message: string, ok: boolean, userId: string): PanelPayload {
  return {
    embeds: [{ title: ok ? '完成' : '没有成功', color: ok ? COLOR_OK : COLOR_BAD, description: clip(message, 4000) }],
    components: actionRow([homeButton(userId)]),
  };
}

export function buildNoPermissionView(): PanelPayload {
  return { embeds: [{ title: '这个面板不是你的', color: COLOR_BAD, description: '请自己输入 /xiaoxue 打开面板。' }] };
}

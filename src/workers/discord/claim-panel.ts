/**
 * 「领取身份组」面板：/xiaoxue 里的清单下拉，以及每条配置自己的常驻消息（architecture §102 / §104）。
 * 只负责长什么样、怎么把它发出去；能不能领仍由 handler 调 AchievementPort 判。
 */
import { claimConditionLine, claimQuotaLine } from '../../core/achievements/claim';
import type { RoleClaim } from '../../core/achievements/types';
import type { PanelActionRow, PanelEmbed } from './panel';
import { DEFAULT_API_BASE, type ChannelRestOptions } from './rest';

/**
 * 与 panel.ts 的 PANEL_PREFIX 同值。这里写字面量而不是 import 那个值：
 * panel.ts 会反向 import 本文件的 claimListEmbed / claimSelectRows，值依赖成环会踩 TDZ。
 */
const CLAIM_PREFIX = 'xiaoxue';
export const CLAIM_SELECT_CUSTOM_ID = CLAIM_PREFIX + ':claim-select';
export const CLAIM_EMPTY_TEXT = '管理员还没放可领取的身份组。';

const CLAIM_TITLE = '领取身份组';
const DEFAULT_CLAIM_DESCRIPTION = '选一个身份组，点「领取」拿角色；不想要了点「退还」，名额会放回去。';
/** Discord 下拉最多 25 项；超出的按 sort 截断并在文案里说明。 */
const CLAIM_LIMIT = 25;
const COLOR_INFO = 0x5865f2;

export interface ClaimPanelPayload {
  embeds: PanelEmbed[];
  components: PanelActionRow[];
}

/** 后台可编辑的文案；空串表示用内置默认（标题回落身份组名，说明用一句内置介绍，页脚没有）。 */
export interface ClaimPanelCopy {
  title: string;
  description: string;
  footer: string;
}

function clip(value: string, limit: number): string {
  const trimmed = value.trim();
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit - 1) + '…';
}

function claimLine(claim: RoleClaim): string {
  return '• **' + clip(claim.label, 80) + '** — ' + claimConditionLine(claim) + ' · ' + claimQuotaLine(claim);
}

/** 只列上架的，按 sort 升序（同 sort 保持输入顺序）。 */
function selectableClaims(claims: readonly RoleClaim[]): RoleClaim[] {
  return claims.filter((claim) => claim.enabled).sort((left, right) => left.sort - right.sort);
}

export function claimListEmbed(claims: readonly RoleClaim[], copy?: ClaimPanelCopy): PanelEmbed {
  const enabled = selectableClaims(claims);
  const shown = enabled.slice(0, CLAIM_LIMIT);
  let listing = enabled.length === 0 ? CLAIM_EMPTY_TEXT : clip(shown.map(claimLine).join('\n'), 3000);
  if (enabled.length > CLAIM_LIMIT) {
    listing = clip(
      listing + '\n还有 ' + String(enabled.length - CLAIM_LIMIT) + ' 个没显示，上面是按顺序排在前面的。',
      3000,
    );
  }
  const intro = clip(copy?.description ?? '', 2000);
  const embed: PanelEmbed = {
    title: clip(copy?.title ?? '', 100) || CLAIM_TITLE,
    color: COLOR_INFO,
    description: intro === '' ? listing : clip(intro + '\n\n' + listing, 4000),
  };
  const footer = clip(copy?.footer ?? '', 200);
  if (footer !== '') embed.footer = { text: footer };
  return embed;
}

export function claimSelectRows(claims: readonly RoleClaim[]): PanelActionRow[] {
  const shown = selectableClaims(claims).slice(0, CLAIM_LIMIT);
  if (shown.length === 0) return [];
  return [
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: CLAIM_SELECT_CUSTOM_ID,
          placeholder: '选一个想领的身份组',
          min_values: 1,
          max_values: 1,
          options: shown.map((claim) => ({
            label: clip(claim.label, 100),
            value: claim.id,
            description: clip(claimConditionLine(claim) + ' · ' + claimQuotaLine(claim), 100),
          })),
        },
      ],
    },
  ];
}

const DEFAULT_CLAIM_MESSAGE = '点「领取」拿身份组，不想要了点「退还」，名额会放回去。';

/** 一条消息只讲一个身份组：标题默认用它的名字，条件与名额放字段里，按钮绑这条配置。 */
export function claimMessage(claim: RoleClaim, copy?: ClaimPanelCopy): ClaimPanelPayload {
  const embed: PanelEmbed = {
    title: clip(copy?.title ?? '', 100) || clip(claim.label, 100) || CLAIM_TITLE,
    color: COLOR_INFO,
    description: clip(copy?.description ?? '', 2000) || DEFAULT_CLAIM_MESSAGE,
    fields: [
      { name: '条件', value: clip(claimConditionLine(claim), 200), inline: true },
      { name: '名额', value: clip(claimQuotaLine(claim), 200), inline: true },
    ],
  };
  const footer = clip(copy?.footer ?? '', 200);
  if (footer !== '') embed.footer = { text: footer };
  const row: PanelActionRow = {
    type: 1,
    components: [
      { type: 2, style: 3, label: clip(claim.panelClaimLabel, 80) || '领取', custom_id: CLAIM_PREFIX + ':claim-pick:' + claim.id, emoji: { name: '🎫' } },
      { type: 2, style: 2, label: clip(claim.panelDropLabel, 80) || '退还', custom_id: CLAIM_PREFIX + ':claim-drop:' + claim.id, emoji: { name: '↩️' } },
    ],
  };
  return { embeds: [embed], components: [row] };
}

/**
 * 发或改一条单身份组常驻消息：给了 messageId 就 PATCH 那条，404 说明消息被删了，重发一条。
 * 返回最终消息 id 与是不是编辑（edited=false 表示这一次新建了消息）。不会 ping 任何人。
 */
export async function publishClaimMessage(
  options: ChannelRestOptions,
  channelId: string,
  claim: RoleClaim,
  copy?: ClaimPanelCopy,
  messageId = '',
): Promise<{ messageId: string; edited: boolean }> {
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const doFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
  const body = JSON.stringify({ ...claimMessage(claim, copy), allowed_mentions: { parse: [] } });
  const headers = {
    authorization: 'Bot ' + options.botToken.trim(),
    'content-type': 'application/json',
  };
  const existing = messageId.trim();
  if (existing !== '') {
    const patched = await doFetch(
      apiBase + '/channels/' + encodeURIComponent(channelId) + '/messages/' + encodeURIComponent(existing),
      { method: 'PATCH', headers, body },
    );
    const patchText = await patched.text().catch(() => '');
    if (patched.ok) return { messageId: existing, edited: true };
    if (patched.status !== 404) {
      throw new Error('discord HTTP ' + String(patched.status) + ': ' + patchText.slice(0, 200));
    }
  }
  const response = await doFetch(apiBase + '/channels/' + encodeURIComponent(channelId) + '/messages?wait=true', {
    method: 'POST',
    headers,
    body,
  });
  const text = await response.text().catch(() => '');
  if (!response.ok) throw new Error('discord HTTP ' + String(response.status) + ': ' + text.slice(0, 200));
  let created: { id?: unknown } = {};
  try {
    created = text === '' ? {} : (JSON.parse(text) as { id?: unknown });
  } catch {
    created = {};
  }
  const id = typeof created.id === 'string' ? created.id : '';
  if (id === '') throw new Error('discord 没有返回消息 id：' + text.slice(0, 200));
  return { messageId: id, edited: false };
}

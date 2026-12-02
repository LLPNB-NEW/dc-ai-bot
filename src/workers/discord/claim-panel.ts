/**
 * 「领取身份组」面板：列表 payload 与频道常驻消息（architecture §96）。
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
/** Discord 下拉最多 25 项；超出的按 sort 截断并在文案里说明。 */
const CLAIM_LIMIT = 25;
const COLOR_INFO = 0x5865f2;

export interface ClaimPanelPayload {
  embeds: PanelEmbed[];
  components: PanelActionRow[];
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

export function claimListEmbed(claims: readonly RoleClaim[]): PanelEmbed {
  const enabled = selectableClaims(claims);
  const shown = enabled.slice(0, CLAIM_LIMIT);
  let description = enabled.length === 0 ? CLAIM_EMPTY_TEXT : clip(shown.map(claimLine).join('\n'), 4000);
  if (enabled.length > CLAIM_LIMIT) {
    description = clip(
      description + '\n还有 ' + String(enabled.length - CLAIM_LIMIT) + ' 个没显示，上面是按顺序排在前面的。',
      4000,
    );
  }
  return { title: CLAIM_TITLE, color: COLOR_INFO, description };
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

export function claimPanelMessage(claims: readonly RoleClaim[]): ClaimPanelPayload {
  return { embeds: [claimListEmbed(claims)], components: claimSelectRows(claims) };
}

/**
 * 发一条常驻领取消息：Bot token 直连 POST /channels/{id}/messages（交互 webhook 只能改自己那条）。
 * 返回新消息 id；不会 ping 任何人。
 */
export async function publishClaimPanel(
  options: ChannelRestOptions,
  channelId: string,
  claims: readonly RoleClaim[],
): Promise<string> {
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const doFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
  const response = await doFetch(apiBase + '/channels/' + encodeURIComponent(channelId) + '/messages?wait=true', {
    method: 'POST',
    headers: {
      authorization: 'Bot ' + options.botToken.trim(),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ...claimPanelMessage(claims), allowed_mentions: { parse: [] } }),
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
  return id;
}

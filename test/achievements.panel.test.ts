import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ACHIEVEMENT_CONFIG,
  DEFAULT_ACHIEVEMENT_PANEL,
  type AchievementProfile,
  type RoleClaim,
} from '../src/core/achievements/types';
import { normalizePanelConfig } from '../src/core/achievements/panel';
import {
  CLAIM_EMPTY_TEXT,
  claimListEmbed,
  claimMessage,
  claimSelectRows,
  publishClaimMessage,
} from '../src/workers/discord/claim-panel';
import {
  buildAchievementsView,
  buildClaimView,
  buildHomeView,
  buildResultView,
  buildShopDetailView,
  parsePanelCustomId,
} from '../src/workers/discord/panel';

const PROFILE: AchievementProfile = {
  guildId: 'guild-1',
  userId: 'user-1',
  displayName: '小雪',
  balance: 120,
  checkinCount: 3,
  checkinStreak: 2,
  messages: 45,
  unlockedCount: 1,
  totalAchievements: 2,
  achievements: [
    {
      achievementId: 'a1',
      name: '话痨',
      description: '',
      conditionDescription: '第一次开口就解锁',
      unlockedAt: '2026-11-01T00:00:00.000Z',
      lines: [],
    },
    {
      achievementId: 'a2',
      name: '常客',
      description: '',
      conditionDescription: '不该显示的隐藏说明',
      unlockedAt: '',
      lines: ['签到 1/5'],
    },
  ],
};

describe('normalizePanelConfig', () => {
  it('缺省值回完整面板，标题为空时回默认', () => {
    expect(normalizePanelConfig(undefined)).toEqual(DEFAULT_ACHIEVEMENT_PANEL);
    expect(normalizePanelConfig({ title: '   ' }).title).toBe(DEFAULT_ACHIEVEMENT_PANEL.title);
  });

  it('允许显式清空简介和页脚', () => {
    const panel = normalizePanelConfig({ description: '', footer: '' });
    expect(panel.description).toBe('');
    expect(panel.footer).toBe('');
  });

  it('按 order 排序、丢弃未知项、同功能只取第一个', () => {
    const panel = normalizePanelConfig({
      buttons: [
        { feature: 'shop', label: '小卖部', enabled: false, order: -5 },
        { feature: 'checkin', label: '打卡', order: 5 },
        { feature: 'shop', label: '后一个', order: 99 },
        { feature: 'unknown', label: '坏项' },
      ],
    });
    expect(panel.buttons.map((button) => button.feature)).toEqual([
      'shop',
      'checkin',
      'profile',
      'achievements',
      'gacha',
      'claim',
    ]);
    expect(panel.buttons[0]).toMatchObject({ label: '小卖部', enabled: false, order: -5 });
    expect(panel.buttons[1]).toMatchObject({ label: '打卡', order: 5 });
  });
});

describe('panel views', () => {
  it('主面板只放启用的按钮，并使用自定义标题', () => {
    const panel = normalizePanelConfig({
      title: '鲸鱼面板',
      buttons: [
        { feature: 'checkin', enabled: false },
        { feature: 'shop', label: '小卖部' },
      ],
    });
    const view = buildHomeView({ ...DEFAULT_ACHIEVEMENT_CONFIG, panel }, PROFILE, 'user-1');
    expect(view.embeds?.[0]?.title).toBe('鲸鱼面板');
    const achievementField = view.embeds?.[0]?.fields?.find((field) => field.name === '成就');
    expect(achievementField?.value).toBe('已解锁 1 个');
    const labels = view.components?.[0]?.components.map((component) => ('label' in component ? component.label : ''));
    expect(labels).not.toContain('签到');
    expect(labels).toContain('小卖部');
  });

  it('成就与结果视图带进度和返回按钮', () => {
    const achievements = buildAchievementsView(PROFILE, 'user-1');
    expect(achievements.embeds?.[0]?.title).toBe('已解锁成就 · 1');
    expect(achievements.embeds?.[0]?.description).toContain('话痨');
    expect(achievements.embeds?.[0]?.description).toContain('第一次开口就解锁');
    expect(achievements.embeds?.[0]?.description).not.toContain('常客');
    expect(achievements.embeds?.[0]?.description).not.toContain('签到 1/5');
    expect(achievements.embeds?.[0]?.description).not.toContain('不该显示的隐藏说明');

    const result = buildResultView('签到成功！获得 10 雪花', true, 'user-1');
    expect(result.embeds?.[0]?.title).toBe('完成');
    expect(result.components?.[0]?.components[0]?.custom_id).toBe('xiaoxue:home:user-1');
  });

  it('商品详情按钮携带商品 id，custom_id 可往返解析', () => {
    const view = buildShopDetailView(
      {
        id: 'shop-1',
        guildId: 'guild-1',
        name: '猫娘',
        description: '换一个身份组',
        roleId: 'role-1',
        price: 50,
        durationDays: 30,
        stock: 3,
        enabled: true,
        sort: 0,
      },
      'user-1',
    );
    const button = view.components?.[0]?.components[0];
    expect(button?.custom_id).toBe('xiaoxue:shop-buy:user-1:shop-1');
    expect(parsePanelCustomId(button?.custom_id ?? '')).toEqual({
      action: 'shop-buy',
      userId: 'user-1',
      itemId: 'shop-1',
    });
    expect(parsePanelCustomId('bad')).toBeNull();
  });
});

const CLAIM: RoleClaim = {
  id: 'claim-1',
  guildId: 'guild-1',
  roleId: 'role-1',
  label: '猫娘',
  description: '换一个身份组',
  conditionType: 'messages',
  conditionKey: '',
  conditionValue: 50,
  capacity: 3,
  durationDays: 30,
  enabled: true,
  sort: 0,
  grantedCount: 1,
  pendingCount: 0,
  panelChannelId: '',
  panelMessageId: '',
  panelTitle: '',
  panelDescription: '',
  panelFooter: '',
  panelClaimLabel: '',
  panelDropLabel: '',
};

describe('领取身份组视图', () => {
  it('主面板 6 个默认按钮折成两行，claim 不再被切掉', () => {
    const view = buildHomeView(DEFAULT_ACHIEVEMENT_CONFIG, PROFILE, 'user-1');
    const labels = (view.components ?? []).flatMap((row) =>
      row.components.map((item) => ('label' in item ? item.label : '')),
    );
    expect(labels).toEqual(['签到', '我的资料', '成就', '抽奖', '商店', '领身份组']);
    expect(view.components).toHaveLength(2);
  });

  it('下拉只列上架项，description 是「门槛 · 名额」', () => {
    const row = claimSelectRows([CLAIM, { ...CLAIM, id: 'claim-2', label: '下架项', enabled: false }])[0];
    if (row === undefined) throw new Error('缺少领取动作行');
    const select = row.components[0];
    if (select === undefined || select.type !== 3) throw new Error('缺少领取下拉');
    expect(select.custom_id).toBe('xiaoxue:claim-select');
    expect(select.options.map((option) => option.label)).toEqual(['猫娘']);
    expect(select.options[0]?.description).toBe('发言 50 条 · 还剩 2 个名额');
  });

  it('没有配置时只留一句空态文案，动作行整段消失', () => {
    expect(claimSelectRows([])).toEqual([]);
    expect(claimListEmbed([]).description).toBe(CLAIM_EMPTY_TEXT);

    const view = buildClaimView([], 'user-1');
    expect(view.embeds?.[0]?.description).toBe(CLAIM_EMPTY_TEXT);
    const labels = (view.components ?? []).flatMap((row) =>
      row.components.map((item) => ('label' in item ? item.label : '')),
    );
    expect(labels).toEqual(['返回面板']);
  });

  it('超过 25 项按 sort 截断，并在文案里说明', () => {
    const many = Array.from({ length: 26 }, (_, index) => ({
      ...CLAIM,
      id: 'claim-' + String(index),
      label: '身份组 ' + String(index),
      sort: index,
    }));
    const row = claimSelectRows(many)[0];
    if (row === undefined) throw new Error('缺少领取动作行');
    const select = row.components[0];
    if (select === undefined || select.type !== 3) throw new Error('缺少领取下拉');
    expect(select.options).toHaveLength(25);
    expect(select.options[24]?.label).toBe('身份组 24');
    expect(claimListEmbed(many).description).toContain('没显示');
  });

  it('领取 / 退还按钮的 custom_id 不绑人，可往返解析', () => {
    const view = buildClaimView([CLAIM], 'user-1', 'claim-1');
    const lastRow = view.components?.at(-1);
    expect(lastRow?.components.map((item) => item.custom_id)).toEqual([
      'xiaoxue:claim-pick:claim-1',
      'xiaoxue:claim-drop:claim-1',
      'xiaoxue:home:user-1',
    ]);
    expect(view.embeds?.[0]?.description).toContain('已选择');
    expect(parsePanelCustomId('xiaoxue:claim-pick:claim-1')).toEqual({
      action: 'claim-pick',
      userId: '',
      itemId: 'claim-1',
    });
    expect(parsePanelCustomId('xiaoxue:claim-drop:claim-1')).toEqual({
      action: 'claim-drop',
      userId: '',
      itemId: 'claim-1',
    });
    expect(parsePanelCustomId('xiaoxue:claim-select')).toEqual({
      action: 'claim-select',
      userId: '',
      itemId: '',
    });
    expect(parsePanelCustomId('xiaoxue:claim-pick:')).toBeNull();
    expect(parsePanelCustomId('xiaoxue:claim-select:user-1')).toBeNull();
  });

  it('claimMessage 一条只讲一个身份组，后台文案覆盖标题、说明与页脚', () => {
    const payload = claimMessage(CLAIM, {
      title: '来领猫娘',
      description: '点下面领取，随时可以退还。',
      footer: '有问题找管理员',
    });
    const embed = payload.embeds[0] as {
      title?: string;
      description?: string;
      footer?: { text: string };
      fields?: { name: string; value: string }[];
    };
    expect(embed.title).toBe('来领猫娘');
    expect(embed.description).toBe('点下面领取，随时可以退还。');
    expect(embed.footer?.text).toBe('有问题找管理员');
    expect(embed.fields?.map((field) => field.name)).toEqual(['条件', '名额']);
    expect(embed.fields?.[0]?.value).toBe('发言 50 条');
    expect(embed.fields?.[1]?.value).toBe('还剩 2 个名额');
    expect(payload.components[0]?.components.map((item) => item.custom_id)).toEqual([
      'xiaoxue:claim-pick:claim-1',
      'xiaoxue:claim-drop:claim-1',
    ]);
    const buttonLabels = (payload.components[0]?.components ?? []).map((item) =>
      'label' in item ? item.label : '',
    );
    expect(buttonLabels).toEqual(['领取', '退还']);

    const renamed = { ...CLAIM, panelClaimLabel: '来领', panelDropLabel: '不要了' };
    const renamedButtons = (claimMessage(renamed).components[0]?.components ?? []).map((item) =>
      'label' in item ? item.label : '',
    );
    expect(renamedButtons).toEqual(['来领', '不要了']);
    const detail = buildClaimView([renamed], 'user-1', 'claim-1');
    const detailLabels = (detail.components ?? []).flatMap((row) =>
      row.components.map((item) => ('label' in item ? item.label : '')),
    );
    expect(detailLabels).toContain('来领');
    expect(detailLabels).toContain('不要了');

    const fallback = claimMessage({ ...CLAIM, label: '' });
    expect(fallback.embeds[0]?.title).toBe('领取身份组');
    expect(fallback.embeds[0]?.description).toBe('点「领取」拿身份组，不想要了点「退还」，名额会放回去。');
    expect(fallback.embeds[0]?.footer).toBeUndefined();

    const listing = claimListEmbed([]) as { title?: string; description?: string; footer?: unknown };
    expect(listing.title).toBe('领取身份组');
    expect(listing.description).toBe(CLAIM_EMPTY_TEXT);
    expect(listing.footer).toBeUndefined();
  });

  it('publishClaimMessage 带 messageId 时编辑原消息，404 才重发新消息', async () => {
    const patched: string[] = [];
    const patchOk = (async (input: RequestInfo | URL, init?: RequestInit) => {
      patched.push(init?.method + ' ' + String(input));
      return new Response(JSON.stringify({ id: 'msg-3' }), { status: 200 });
    }) as typeof fetch;
    const edited = await publishClaimMessage(
      { botToken: 'token', apiBase: 'https://discord.test/api/v10', fetch: patchOk },
      'channel-1',
      CLAIM,
      { title: '', description: '', footer: '' },
      'msg-3',
    );
    expect(edited).toEqual({ messageId: 'msg-3', edited: true });
    expect(patched).toEqual(['PATCH https://discord.test/api/v10/channels/channel-1/messages/msg-3']);

    const flow: string[] = [];
    let call = 0;
    const gone = (async (input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      flow.push(String(init?.method) + ' ' + String(input));
      if (call === 1) return new Response('unknown message', { status: 404 });
      return new Response(JSON.stringify({ id: 'msg-4' }), { status: 200 });
    }) as typeof fetch;
    const resent = await publishClaimMessage(
      { botToken: 'token', apiBase: 'https://discord.test/api/v10', fetch: gone },
      'channel-1',
      CLAIM,
      undefined,
      'msg-old',
    );
    expect(resent).toEqual({ messageId: 'msg-4', edited: false });
    expect(flow).toEqual([
      'PATCH https://discord.test/api/v10/channels/channel-1/messages/msg-old',
      'POST https://discord.test/api/v10/channels/channel-1/messages?wait=true',
    ]);

    const refused = (async () => new Response('boom', { status: 500 })) as typeof fetch;
    await expect(
      publishClaimMessage({ botToken: 'token', fetch: refused }, 'channel-1', CLAIM, undefined, 'msg-5'),
    ).rejects.toThrow('discord HTTP 500');
  });

  it('publishClaimMessage 用 bot token 直发频道消息并回消息 id', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: 'msg-9' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const created = await publishClaimMessage(
      { botToken: ' bot-token ', apiBase: 'https://discord.test/api/v10/', fetch: fetchImpl },
      'channel-1',
      CLAIM,
    );
    expect(created).toEqual({ messageId: 'msg-9', edited: false });
    expect(seen[0]?.url).toBe('https://discord.test/api/v10/channels/channel-1/messages?wait=true');
    expect(seen[0]?.init?.method).toBe('POST');
    const headers = seen[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bot bot-token');
    const body = JSON.parse(String(seen[0]?.init?.body)) as {
      embeds: { title: string }[];
      components: unknown[];
      allowed_mentions: { parse: string[] };
    };
    expect(body.embeds[0]?.title).toBe('猫娘');
    expect(body.components).toHaveLength(1);
    expect(body.allowed_mentions).toEqual({ parse: [] });

    const failing = (async () => new Response('nope', { status: 500 })) as typeof fetch;
    await expect(publishClaimMessage({ botToken: 'token', fetch: failing }, 'channel-1', CLAIM)).rejects.toThrow(
      'discord HTTP 500',
    );
    const noId = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    await expect(publishClaimMessage({ botToken: 'token', fetch: noId }, 'channel-1', CLAIM)).rejects.toThrow(
      '没有返回消息 id',
    );
  });
});

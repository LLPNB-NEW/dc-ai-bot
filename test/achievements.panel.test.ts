import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ACHIEVEMENT_CONFIG,
  DEFAULT_ACHIEVEMENT_PANEL,
  type AchievementProfile,
} from '../src/core/achievements/types';
import { normalizePanelConfig } from '../src/core/achievements/panel';
import {
  buildAchievementsView,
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

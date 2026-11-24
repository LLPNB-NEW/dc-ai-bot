import {
  ACHIEVEMENT_PANEL_FEATURES,
  DEFAULT_ACHIEVEMENT_PANEL,
  type AchievementPanelButton,
  type AchievementPanelConfig,
  type AchievementPanelFeature,
} from './types';

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function clampText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit);
}

function clampOrder(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(-10_000, Math.min(10_000, Math.trunc(numeric)));
}

function featureOf(value: unknown): AchievementPanelFeature | null {
  return (ACHIEVEMENT_PANEL_FEATURES as readonly string[]).includes(String(value))
    ? (value as AchievementPanelFeature)
    : null;
}

/** 把后台/旧配置里的任意 JSON 归一成完整面板配置；缺项走默认，坏项丢弃。 */
export function normalizePanelConfig(value: unknown): AchievementPanelConfig {
  const source = recordOf(value);
  const defaultByFeature = new Map<AchievementPanelFeature, AchievementPanelButton>(
    DEFAULT_ACHIEVEMENT_PANEL.buttons.map((button) => [button.feature, button]),
  );
  const rawButtons = Array.isArray(source.buttons) ? source.buttons : [];
  const byFeature = new Map<AchievementPanelFeature, Record<string, unknown>>();
  for (const item of rawButtons) {
    const raw = recordOf(item);
    const feature = featureOf(raw.feature);
    if (feature !== null && !byFeature.has(feature)) byFeature.set(feature, raw);
  }
  const ordered = ACHIEVEMENT_PANEL_FEATURES.map((feature, index) => {
    const fallback = defaultByFeature.get(feature) ?? { feature, label: feature, enabled: true, order: index * 10 };
    const raw = byFeature.get(feature);
    const button: AchievementPanelButton = {
      feature,
      label: clampText(raw?.label, 80) || fallback.label,
      enabled: raw?.enabled !== false,
      order: clampOrder(raw?.order, fallback.order),
    };
    return { button, index };
  });
  ordered.sort((left, right) => left.button.order - right.button.order || left.index - right.index);
  return {
    enabled: source.enabled !== false,
    title: clampText(source.title, 80) || DEFAULT_ACHIEVEMENT_PANEL.title,
    description:
      typeof source.description === 'string' ? clampText(source.description, 500) : DEFAULT_ACHIEVEMENT_PANEL.description,
    footer: typeof source.footer === 'string' ? clampText(source.footer, 200) : DEFAULT_ACHIEVEMENT_PANEL.footer,
    buttons: ordered.map((item) => item.button),
  };
}

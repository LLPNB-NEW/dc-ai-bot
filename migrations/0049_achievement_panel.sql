-- 0049 /xiaoxue 面板配置。
-- 只做加法：给 achievement_settings 增加一列 JSON，旧行默认 {} 由服务层补默认值；
-- 面板只影响展示与按钮顺序，经济规则仍由 0046-0048 的字段决定。

ALTER TABLE achievement_settings ADD COLUMN panel_json TEXT NOT NULL DEFAULT '{}';

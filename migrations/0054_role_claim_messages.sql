-- 领取身份组：每个身份组一条常驻消息（role-claims-3）。
-- 文案与频道挂在 role_claims 上；message_id 由发布后回写，换频道时清空。
ALTER TABLE role_claims ADD COLUMN panel_channel_id TEXT NOT NULL DEFAULT '';
ALTER TABLE role_claims ADD COLUMN panel_message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE role_claims ADD COLUMN panel_title TEXT NOT NULL DEFAULT '';
ALTER TABLE role_claims ADD COLUMN panel_description TEXT NOT NULL DEFAULT '';
ALTER TABLE role_claims ADD COLUMN panel_footer TEXT NOT NULL DEFAULT '';

-- 上一版整个服务器只有一条清单消息：把它的频道与文案铺给当时已有的领取配置。
-- 消息 id 不复制，那条是清单不是单条卡片，发布时逐条新建。
UPDATE role_claims SET
  panel_channel_id = IFNULL((SELECT p.channel_id FROM role_claim_panels p WHERE p.guild_id = role_claims.guild_id), ''),
  panel_title = IFNULL((SELECT p.title FROM role_claim_panels p WHERE p.guild_id = role_claims.guild_id), ''),
  panel_description = IFNULL((SELECT p.description FROM role_claim_panels p WHERE p.guild_id = role_claims.guild_id), ''),
  panel_footer = IFNULL((SELECT p.footer FROM role_claim_panels p WHERE p.guild_id = role_claims.guild_id), '');

DROP TABLE IF EXISTS role_claim_panels;

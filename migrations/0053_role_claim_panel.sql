-- 频道里那条常驻领取消息：每个服务器一条，记住频道、消息 id 与自定义文案。
-- message_id 为空表示还没发过；频道改了以后由服务层把 message_id 清空，下次发布重新建消息。
CREATE TABLE IF NOT EXISTS role_claim_panels (
  guild_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  footer TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

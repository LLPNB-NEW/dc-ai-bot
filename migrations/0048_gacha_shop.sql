-- 0048 抽奖池、商店与身份组发放。
-- 身份组用 pending -> granted/failed 状态机，失败保留错误供后台重试；
-- 到期时间 NULL 表示永久，最后一个有效来源消失时才真正摘角色。
-- 只做加法：新表，不动 0046/0047。

CREATE TABLE IF NOT EXISTS gacha_items (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('snowflakes', 'achievement', 'role', 'empty')),
  label TEXT NOT NULL DEFAULT '',
  weight INTEGER NOT NULL DEFAULT 1,
  stock INTEGER,
  snowflakes INTEGER NOT NULL DEFAULT 0,
  achievement_id TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL DEFAULT '',
  duration_days INTEGER NOT NULL DEFAULT 0,
  duplicate_snowflakes INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS gacha_items_guild_idx ON gacha_items (guild_id, sort);

CREATE TABLE IF NOT EXISTS gacha_rolls (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  cost INTEGER NOT NULL,
  item_id TEXT NOT NULL DEFAULT '',
  item_kind TEXT NOT NULL DEFAULT '',
  item_label TEXT NOT NULL DEFAULT '',
  outcome_json TEXT NOT NULL DEFAULT '{}',
  pity_before INTEGER NOT NULL DEFAULT 0,
  pity_after INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS gacha_rolls_user_idx ON gacha_rolls (guild_id, user_id, created_at);

CREATE TABLE IF NOT EXISTS shop_items (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0,
  duration_days INTEGER NOT NULL DEFAULT 0,
  stock INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS shop_items_guild_idx ON shop_items (guild_id, sort);

CREATE TABLE IF NOT EXISTS role_grants (
  id TEXT PRIMARY KEY,
  grant_key TEXT NOT NULL UNIQUE,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('achievement', 'gacha', 'shop', 'manual')),
  source_id TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'granted', 'failed', 'revoked', 'expired')),
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS role_grants_user_idx ON role_grants (guild_id, user_id, status);
CREATE INDEX IF NOT EXISTS role_grants_expiry_idx ON role_grants (status, expires_at);

-- 0052 领取身份组：新增 role_claims，并让 role_grants 认 source='claim'。
-- SQLite 改不了 CHECK 约束，所以 role_grants 走「建新表 -> 拷数据 -> drop -> rename -> 重建索引」。
-- 只做加法：role_claims 是新表；role_grants 的行一条不丢，索引与列顺序保持原样。

CREATE TABLE role_grants_next (
  id TEXT PRIMARY KEY,
  grant_key TEXT NOT NULL UNIQUE,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('achievement', 'gacha', 'shop', 'claim', 'manual')),
  source_id TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'granted', 'failed', 'revoked', 'expired')),
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO role_grants_next (
  id, grant_key, guild_id, user_id, role_id, role_name, source, source_id,
  expires_at, status, error, created_at, updated_at
)
SELECT
  id, grant_key, guild_id, user_id, role_id, role_name, source, source_id,
  expires_at, status, error, created_at, updated_at
FROM role_grants;

DROP TABLE role_grants;
ALTER TABLE role_grants_next RENAME TO role_grants;

CREATE INDEX IF NOT EXISTS role_grants_user_idx ON role_grants (guild_id, user_id, status);
CREATE INDEX IF NOT EXISTS role_grants_expiry_idx ON role_grants (status, expires_at);

-- 每条 claim 只认一个身份组；同一身份组不允许配两条，免得两个入口抢同一件事。
CREATE TABLE IF NOT EXISTS role_claims (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  condition_type TEXT NOT NULL DEFAULT 'none',
  condition_key TEXT NOT NULL DEFAULT '',
  condition_value INTEGER NOT NULL DEFAULT 0,
  capacity INTEGER,
  duration_days INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS role_claims_guild_idx ON role_claims (guild_id, sort);
CREATE UNIQUE INDEX IF NOT EXISTS role_claims_role_idx ON role_claims (guild_id, role_id);

-- 每人每角色最多一份生效记录：并发双击也只会落一条。
CREATE UNIQUE INDEX IF NOT EXISTS role_grants_claim_once
  ON role_grants (guild_id, user_id, role_id)
  WHERE source = 'claim' AND status IN ('pending', 'granted');

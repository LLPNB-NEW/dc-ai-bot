-- 0047 雪花钱包账本与签到记录。
-- 钱包余额在 achievement_users.balance；这里只追加不可变的收支流水和每日签到。
-- 只做加法：新表，不动 0046。

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  ref_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS wallet_ledger_user_idx ON wallet_ledger (guild_id, user_id, created_at);

CREATE TABLE IF NOT EXISTS checkins (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  streak INTEGER NOT NULL,
  reward INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id, day)
);

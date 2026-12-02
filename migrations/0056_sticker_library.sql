-- 机器人自己的表情库：抓到的一张图一行，字节以 base64 存在库里，双运行时共用一张表。
-- 同一服务器内 sha256 唯一：同一张图抓两次只留一条，避免库里堆重复。
-- data 是 base64，单条上限由服务层按 STICKER_MAX_BYTES（512KB 原图）卡住，不靠列类型。
CREATE TABLE IF NOT EXISTS sticker_library (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL CHECK (source_kind IN ('attachment', 'sticker', 'emoji', 'link')),
  source_url TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS sticker_library_digest_idx ON sticker_library(guild_id, sha256);
CREATE INDEX IF NOT EXISTS sticker_library_guild_idx ON sticker_library(guild_id, created_at);

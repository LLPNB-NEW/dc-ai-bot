-- 0046 成就系统：定义、用户进度、按频道/关键词的计数、自定义进度。
-- 只做加法：不改旧表结构，只给 messages 补一个 (guild,user,role) 索引，
-- 并把历史发言回填成成就进度，让上线前的发言也算数。

CREATE TABLE IF NOT EXISTS achievement_settings (
  guild_id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  checkin_base INTEGER NOT NULL DEFAULT 10,
  streak_step INTEGER NOT NULL DEFAULT 2,
  streak_cap INTEGER NOT NULL DEFAULT 20,
  gacha_cost INTEGER NOT NULL DEFAULT 100,
  pity_threshold INTEGER NOT NULL DEFAULT 20,
  duplicate_snowflakes INTEGER NOT NULL DEFAULT 50,
  announce_channel_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS achievements (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL DEFAULT '',
  reward_snowflakes INTEGER NOT NULL DEFAULT 0,
  match_mode TEXT NOT NULL DEFAULT 'all' CHECK (match_mode IN ('all', 'any')),
  conditions_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS achievements_guild_sort_idx ON achievements (guild_id, sort, created_at);

CREATE TABLE IF NOT EXISTS achievement_users (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  balance INTEGER NOT NULL DEFAULT 0,
  total_earned INTEGER NOT NULL DEFAULT 0,
  total_spent INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  checkin_count INTEGER NOT NULL DEFAULT 0,
  checkin_streak INTEGER NOT NULL DEFAULT 0,
  last_checkin_day TEXT NOT NULL DEFAULT '',
  gacha_rolls INTEGER NOT NULL DEFAULT 0,
  pity_counter INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL DEFAULT '',
  joined_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS achievement_channel_stats (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, channel_id)
);

CREATE TABLE IF NOT EXISTS achievement_keyword_stats (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  keyword TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, keyword)
);

CREATE TABLE IF NOT EXISTS achievement_unlocks (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  achievement_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'condition',
  unlocked_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id, achievement_id)
);

CREATE INDEX IF NOT EXISTS achievement_unlocks_user_idx ON achievement_unlocks (guild_id, user_id, unlocked_at);

CREATE TABLE IF NOT EXISTS achievement_custom_progress (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  progress_key TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id, progress_key)
);

-- 外部进度 API 的幂等账本：同一个 event_id 只加一次。
CREATE TABLE IF NOT EXISTS achievement_progress_events (
  event_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  progress_key TEXT NOT NULL,
  delta INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_user_role_idx ON messages (guild_id, user_id, role);

-- 历史发言回填：只统计人类正文，空 guild/空 user 不算。
INSERT INTO achievement_users (
  guild_id, user_id, display_name, balance, total_earned, total_spent,
  messages, checkin_count, checkin_streak, last_checkin_day, gacha_rolls, pity_counter,
  first_seen_at, joined_at, updated_at
)
SELECT
  guild_id,
  user_id,
  MAX(COALESCE(author_name, '')),
  0, 0, 0,
  COUNT(*),
  0, 0, '', 0, 0,
  MIN(created_at),
  MIN(created_at),
  MAX(created_at)
FROM messages
WHERE role = 'user' AND guild_id <> '' AND user_id <> ''
GROUP BY guild_id, user_id
ON CONFLICT (guild_id, user_id) DO UPDATE SET
  messages = excluded.messages,
  first_seen_at = CASE WHEN achievement_users.first_seen_at = '' THEN excluded.first_seen_at ELSE achievement_users.first_seen_at END,
  joined_at = CASE WHEN achievement_users.joined_at = '' THEN excluded.joined_at ELSE achievement_users.joined_at END,
  updated_at = excluded.updated_at;

INSERT INTO achievement_channel_stats (guild_id, user_id, channel_id, messages)
SELECT guild_id, user_id, channel_id, COUNT(*)
FROM messages
WHERE role = 'user' AND guild_id <> '' AND user_id <> ''
GROUP BY guild_id, user_id, channel_id
ON CONFLICT (guild_id, user_id, channel_id) DO UPDATE SET messages = excluded.messages;

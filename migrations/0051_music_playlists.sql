-- 0051 收藏歌单落库：原先是 dirname(DB_PATH)/music-playlists.json，多副本或并发写会互相覆盖整份收藏。
-- 只做加法：老部署首次启动时由 src/node/music/playlists.ts 的 importLegacy 把那个 JSON 导进来一次。

CREATE TABLE IF NOT EXISTS music_playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- 去空白 + 小写后的名字：查重与「按名字找歌单」都落在这列上，不在读侧比字符串
  name_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_music_playlists_name_key ON music_playlists (name_key);

CREATE TABLE IF NOT EXISTS music_playlist_songs (
  playlist_id TEXT NOT NULL,
  -- 顺序就是它：加歌取 max+1，删歌把后面的往前挪一格（对外契约是下标，见 PlaylistStore.removeSong）
  position INTEGER NOT NULL,
  mid TEXT NOT NULL,
  media_mid TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  -- 歌手名数组存 JSON 文本：QQ 音乐有时给多个歌手，拆表不值当
  singers TEXT NOT NULL DEFAULT '[]',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  vip INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (playlist_id, position)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_music_playlist_songs_mid ON music_playlist_songs (playlist_id, mid);

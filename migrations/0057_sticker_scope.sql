-- 表情库从「按服务器隔离」升级成「每条表情可标记为所有服务器可用」（§110）。
-- guild_id 仍然记着这张图是从哪台服抓来的：全局表情依旧归属原服务器，
-- 单服额度（STICKER_LIBRARY_MAX）按这一列算，口径不跟着可见性变。
ALTER TABLE sticker_library ADD COLUMN is_global INTEGER NOT NULL DEFAULT 0;

-- 同一张图不能有两份全局：两个服都把同一张图标成全局时按 sha256 拦住（局部索引，旧行 is_global=0 不受影响）。
CREATE UNIQUE INDEX IF NOT EXISTS sticker_library_global_digest_idx ON sticker_library(sha256) WHERE is_global = 1;

-- 每次列表都要「本服的 OR 全局的」，给可见性条件一条索引。
CREATE INDEX IF NOT EXISTS sticker_library_scope_idx ON sticker_library(is_global, created_at);

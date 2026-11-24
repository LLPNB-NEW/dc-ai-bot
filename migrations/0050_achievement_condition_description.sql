-- 0050 成就解锁条件说明：后台填写、玩家解锁后看到的自定义文字。
-- 只做加法：旧行默认空串，服务层与面板按“没有说明”处理。

ALTER TABLE achievements ADD COLUMN condition_description TEXT NOT NULL DEFAULT '';

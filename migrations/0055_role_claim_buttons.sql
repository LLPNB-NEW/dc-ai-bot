-- 领取身份组：每条常驻消息的两个按钮文案可改（role-claims-4）。
-- 空串表示用内置默认「领取」「退还」；Discord 按钮 label 上限 80。
ALTER TABLE role_claims ADD COLUMN panel_claim_label TEXT NOT NULL DEFAULT '';
ALTER TABLE role_claims ADD COLUMN panel_drop_label TEXT NOT NULL DEFAULT '';

/**
 * 抽奖的纯决策：谁在池子里、按权重抽到谁、保底什么时候触发。
 * 扣雪花、发成就、授角色这些副作用都在 service 里，这里只回答「抽中了哪一个」。
 */
export interface GachaCandidateLike {
  id: string;
  kind: string;
  weight: number;
  stock: number | null;
  enabled: boolean;
}

export interface GachaRollPlan {
  itemId: string;
  /** 这一抽是否由保底强制选出（已经到达 pityThreshold）。 */
  pityTriggered: boolean;
  /** 下一抽的保底计数：出成就/身份组后清零，否则 +1。 */
  pityAfter: number;
}

function isRare(kind: string): boolean {
  return kind === 'achievement' || kind === 'role';
}

export function eligibleGacha<T extends GachaCandidateLike>(items: readonly T[]): T[] {
  return items.filter((item) => item.enabled && (item.stock === null || item.stock > 0) && item.weight > 0);
}

function pickWeighted<T extends { id: string; weight: number }>(items: readonly T[], random: () => number): T | null {
  if (items.length === 0) return null;
  const total = items.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  if (total <= 0) return items[0] ?? null;
  // random() 理论上可以返回 1，夹一下避免落到数组外
  const point = Math.min(Math.max(random(), 0), 0.999999999) * total;
  let cursor = 0;
  for (const item of items) {
    cursor += Math.max(0, item.weight);
    if (point < cursor) return item;
  }
  return items[items.length - 1] ?? null;
}

/**
 * 保底：pityThreshold <= 0 关闭。到达阈值时优先从「成就/身份组」里按权重抽；
 * 池子里没有稀有项就退回全池，但仍然把计数清零——否则会永远卡在保底。
 */
export function planGachaRoll(
  items: readonly GachaCandidateLike[],
  pityBefore: number,
  pityThreshold: number,
  random: () => number = Math.random,
): GachaRollPlan | null {
  const pool = eligibleGacha(items);
  if (pool.length === 0) return null;
  const threshold = Math.max(0, Math.floor(pityThreshold));
  const before = Math.max(0, Math.floor(pityBefore));
  const atPity = threshold > 0 && before + 1 >= threshold;
  const rare = pool.filter((item) => isRare(item.kind));
  const chosen = atPity ? pickWeighted(rare.length > 0 ? rare : pool, random) : pickWeighted(pool, random);
  if (chosen === null) return null;
  const rareHit = isRare(chosen.kind);
  const pityAfter = rareHit ? 0 : before + 1;
  return { itemId: chosen.id, pityTriggered: atPity && rare.length > 0, pityAfter };
}

export function gachaKindLabel(kind: string): string {
  if (kind === 'snowflakes') return '雪花';
  if (kind === 'achievement') return '成就';
  if (kind === 'role') return '身份组';
  if (kind === 'empty') return '谢谢参与';
  return kind;
}

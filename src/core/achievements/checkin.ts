/**
 * 签到日期：按服务器时区算「今天」，连签按自然日判断，不依赖进程时区。
 */
const DAY_MS = 86_400_000;

export interface CheckInComputation {
  day: string;
  previous: string;
  streak: number;
  /** 今天已经签过：调用方直接返回原余额，不再加雪花。 */
  already: boolean;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function safeTimeZone(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (trimmed === '') return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return 'UTC';
  }
}

/** 返回 YYYY-MM-DD（en-CA 的日期形状刚好是 ISO 日期）。 */
export function checkInDay(nowMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const value: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') value[part.type] = part.value;
  }
  return (value.year ?? '1970') + '-' + (value.month ?? '01') + '-' + (value.day ?? '01');
}

/** 纯日期字符串加减天数：用 UTC 中午避开夏令时边界。 */
export function shiftDay(day: string, delta: number): string {
  const parsed = Date.parse(day + 'T12:00:00Z');
  if (!Number.isFinite(parsed)) return day;
  const shifted = new Date(parsed + delta * DAY_MS);
  return shifted.getUTCFullYear() + '-' + pad(shifted.getUTCMonth() + 1) + '-' + pad(shifted.getUTCDate());
}

export function computeCheckIn(lastDay: string, lastStreak: number, nowMs: number, timeZone: string): CheckInComputation {
  const day = checkInDay(nowMs, timeZone);
  const previous = shiftDay(day, -1);
  const safeLast = lastDay.trim();
  const safeStreak = Number.isFinite(lastStreak) && lastStreak > 0 ? Math.floor(lastStreak) : 0;
  if (safeLast === day) return { day, previous, streak: safeStreak, already: true };
  const streak = safeLast === previous ? safeStreak + 1 : 1;
  return { day, previous, streak, already: false };
}

export function checkInReward(streak: number, base: number, step: number, cap: number): number {
  const safeBase = Math.max(0, Math.floor(base));
  const safeStep = Math.max(0, Math.floor(step));
  const safeCap = Math.max(0, Math.floor(cap));
  const extra = Math.min(safeCap, Math.max(0, streak - 1) * safeStep);
  return safeBase + extra;
}

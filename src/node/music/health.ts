/// <reference types="node" />
/**
 * 语音房健康判定的纯函数：只回答「这一刻该做什么」，不碰连接与播放器。
 *
 * 线上出现过「人还在频道里、声音没了」：语音连接被 Discord 关掉（状态掉出 Ready）
 * 或 ffmpeg 读到一半不再出数据，两种都是静默的，不判定就永远停在那里。
 */

export const VOICE_HEALTH = {
  /** 掉出 Ready 多久后判定为需要重连。 */
  notReadyGraceMs: 12_000,
  /** 正在播却这么久没有音频数据，判定为卡住。 */
  audioStallMs: 20_000,
  /** 同一首歌最多自动重放几次，超过就跳下一首。 */
  maxRestartsPerTrack: 1,
  /** 一个窗口内最多重连几次，超了就停手，避免被踢后反复进屋。 */
  recoverLimit: 3,
  recoverWindowMs: 10 * 60_000,
} as const;

export interface VoiceHealthSnapshot {
  /** 语音连接当前是不是 Ready。 */
  connected: boolean;
  /** 有歌在播或队列里还有歌；没有活干时不做任何恢复。 */
  hasWork: boolean;
  /** 距离掉出 Ready 过去了多久；Ready 时传 0。 */
  notReadyForMs: number;
  /** 距离上一次 ffmpeg 吐出音频数据过去了多久。 */
  audioIdleForMs: number;
  /** 播放器是不是 Playing。 */
  playing: boolean;
  /** 这首已经自动重放过几次。 */
  restarts: number;
  /** 窗口内的重连次数。 */
  recoveries: number;
}

export type VoiceHealthAction = 'none' | 'reconnect' | 'restart-track' | 'skip-track';

export function decideVoiceHealth(snapshot: VoiceHealthSnapshot): VoiceHealthAction {
  if (snapshot.connected) {
    if (!snapshot.playing || snapshot.audioIdleForMs < VOICE_HEALTH.audioStallMs) return 'none';
    return snapshot.restarts >= VOICE_HEALTH.maxRestartsPerTrack ? 'skip-track' : 'restart-track';
  }
  if (!snapshot.hasWork) return 'none';
  if (snapshot.notReadyForMs < VOICE_HEALTH.notReadyGraceMs) return 'none';
  return snapshot.recoveries < VOICE_HEALTH.recoverLimit ? 'reconnect' : 'none';
}

import { describe, expect, it } from 'vitest';

import { VOICE_HEALTH, decideVoiceHealth, type VoiceHealthSnapshot } from '../src/node/music/health';

function snapshot(overrides: Partial<VoiceHealthSnapshot> = {}): VoiceHealthSnapshot {
  return {
    connected: true,
    hasWork: true,
    notReadyForMs: 0,
    audioIdleForMs: 0,
    playing: true,
    restarts: 0,
    recoveries: 0,
    ...overrides,
  };
}

describe('语音房健康判定', () => {
  it('正在正常出声时什么都不做', () => {
    expect(decideVoiceHealth(snapshot({ audioIdleForMs: 3_000 }))).toBe('none');
  });

  it('连着但不播放时也不动（没有歌在等）', () => {
    expect(decideVoiceHealth(snapshot({ playing: false, audioIdleForMs: 999_999 }))).toBe('none');
  });

  it('播放中长时间没有音频数据，先重放这首', () => {
    expect(decideVoiceHealth(snapshot({ audioIdleForMs: VOICE_HEALTH.audioStallMs }))).toBe('restart-track');
    expect(decideVoiceHealth(snapshot({ audioIdleForMs: 60_000, restarts: 0 }))).toBe('restart-track');
  });

  it('重放过还是卡住就跳下一首', () => {
    expect(decideVoiceHealth(snapshot({ audioIdleForMs: 60_000, restarts: 1 }))).toBe('skip-track');
  });

  it('掉出 Ready 还在宽限期内先不动，过了宽限期再重连', () => {
    expect(
      decideVoiceHealth(snapshot({ connected: false, notReadyForMs: VOICE_HEALTH.notReadyGraceMs - 1 })),
    ).toBe('none');
    expect(decideVoiceHealth(snapshot({ connected: false, notReadyForMs: VOICE_HEALTH.notReadyGraceMs }))).toBe(
      'reconnect',
    );
  });

  it('没有歌要放时不会为了空房间重连', () => {
    expect(decideVoiceHealth(snapshot({ connected: false, hasWork: false, notReadyForMs: 60_000 }))).toBe('none');
  });

  it('一个窗口内重连到上限就停手，避免被踢后反复进屋', () => {
    expect(
      decideVoiceHealth(
        snapshot({ connected: false, notReadyForMs: 60_000, recoveries: VOICE_HEALTH.recoverLimit }),
      ),
    ).toBe('none');
  });
});

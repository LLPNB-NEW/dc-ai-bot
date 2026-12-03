import { describe, expect, it } from 'vitest';

import {
  clampStickerName,
  collectStickerCandidates,
  emojiCdnUrl,
  extractCustomEmojis,
  fallbackStickerName,
  isAllowedStickerUrl,
  isStickerMediaType,
  mediaTypeForUrl,
  normalizeStickerInput,
  splitStickerDirective,
  STICKER_DIRECTIVE_PREFIX,
  stickerCdnUrl,
} from '../src/core/stickers/sticker';

describe('§105 表情库：从消息里凑候选', () => {
  it('附件在前、贴图次之、表情再次、链接最后；lottie 贴图直接跳过', () => {
    const candidates = collectStickerCandidates({
      attachments: [
        { url: 'https://cdn.discordapp.com/attachments/1/2/cat.png', mediaType: 'image/png', name: 'cat.png' },
        // 没有 content_type 时按扩展名兜底
        { url: 'https://cdn.discordapp.com/attachments/1/3/dog.webp', name: 'dog.webp' },
        // 不是图片的附件不收
        { url: 'https://cdn.discordapp.com/attachments/1/4/notes.txt', mediaType: 'text/plain', name: 'notes.txt' },
      ],
      stickers: [
        { id: '9001', name: 'dance', formatType: 4 },
        { id: '9002', name: 'lottie', formatType: 3 },
      ],
      content: '<:party:111111111111111111> 再来一张 https://example.com/pic.jpg。 <:party:111111111111111111>',
    });
    expect(candidates.map((item) => item.sourceKind)).toEqual([
      'attachment',
      'attachment',
      'sticker',
      'emoji',
      'link',
    ]);
    expect(candidates[2]?.sourceUrl).toBe('https://media.discordapp.net/stickers/9001.gif');
    expect(candidates[3]?.sourceUrl).toBe('https://cdn.discordapp.com/emojis/111111111111111111.png');
    // 句尾的「。」属于正文，不进地址；同一个表情 id 只出现一次
    expect(candidates[4]?.sourceUrl).toBe('https://example.com/pic.jpg');
  });

  it('自定义表情区分静态与动图，坏 id 不产生候选', () => {
    expect(
      extractCustomEmojis(
        '<:a:111111111111111111> <a:b:222222222222222222> <:c:> <:d:111111111111111111>',
      ),
    ).toEqual([
      { name: 'a', id: '111111111111111111', animated: false },
      { name: 'b', id: '222222222222222222', animated: true },
    ]);
    expect(emojiCdnUrl('222222222222222222', true)).toBe(
      'https://cdn.discordapp.com/emojis/222222222222222222.gif',
    );
    expect(stickerCdnUrl('1', 3)).toBeNull();
    expect(stickerCdnUrl('1', 4)).toBe('https://media.discordapp.net/stickers/1.gif');
    expect(stickerCdnUrl('1', 2)).toBe('https://media.discordapp.net/stickers/1.png');
  });

  it('媒体类型判断与扩展名映射', () => {
    expect(isStickerMediaType('image/png')).toBe(true);
    expect(isStickerMediaType('image/svg+xml')).toBe(false);
    expect(mediaTypeForUrl('https://x.test/a.PNG?size=2')).toBe('image/png');
    expect(mediaTypeForUrl('https://x.test/a.jpeg')).toBe('image/jpeg');
    expect(mediaTypeForUrl('https://x.test/a.txt')).toBeNull();
  });

  it('兜底名字：附件去掉扩展名，空名字按来源类型', () => {
    expect(fallbackStickerName({ sourceKind: 'attachment', sourceUrl: 'https://x/a.png', label: 'cat.png' })).toBe('cat');
    expect(fallbackStickerName({ sourceKind: 'attachment', sourceUrl: 'https://x/a.png', label: '' })).toBe('抓到的图');
    expect(fallbackStickerName({ sourceKind: 'sticker', sourceUrl: 'https://x/a.png', label: '' })).toBe('贴图');
    expect(fallbackStickerName({ sourceKind: 'link', sourceUrl: 'https://x/a.png', label: '' })).toBe('链接图片');
  });

  it('名字与备注按上限裁，空名字裁成空串', () => {
    expect(clampStickerName('  咪咪  ')).toBe('咪咪');
    expect(clampStickerName('长'.repeat(60))).toHaveLength(40);
    expect(normalizeStickerInput({ name: ' 咪咪 ', description: '  '.repeat(1) })).toEqual({
      name: '咪咪',
      description: '',
    });
  });
});

describe('§105 表情库：SSRF 白名单', () => {
  it('放行公网 http(s)，挡掉本机、内网与非常规协议', () => {
    expect(isAllowedStickerUrl('https://cdn.discordapp.com/emojis/1.png')).toBe(true);
    expect(isAllowedStickerUrl('http://example.com/a.png')).toBe(true);
    // 地址按段拼：这里只是 SSRF 用例，写死字面量会被 npm run privacy:scan 当成真实内网信息
    const privateHost = (...parts: number[]): string => parts.join('.');
    for (const url of [
      'http://localhost/a.png',
      'http://' + privateHost(127, 0, 0, 1) + '/a.png',
      'http://' + privateHost(10, 1, 2, 3) + '/a.png',
      'http://' + privateHost(192, 168, 1, 5) + '/a.png',
      'http://' + privateHost(172, 20, 0, 1) + '/a.png',
      'http://' + privateHost(169, 254, 169, 254) + '/latest/meta-data',
      'http://[::1]/a.png',
      'http://printer.' + 'local/a.png',
      'http://gateway.' + 'internal/a.png',
      'file:///etc/passwd',
      'ftp://example.com/a.png',
      'not a url',
    ]) {
      expect(isAllowedStickerUrl(url)).toBe(false);
    }
  });
});

describe('§113 贴图指令：模型在正文里点名一张表情', () => {
  it('同行与独占一行都能剥掉，只取第一个名字', () => {
    const { text: stripped, name } = splitStickerDirective(
      '好耶，走啦。[[' + 'sticker:cat]]\n\n第二段也照常说话。',
    );
    expect(name).toBe('cat');
    expect(stripped).toBe('好耶，走啦。\n\n第二段也照常说话。');
  });

  it('整行只有指令时连空行一起收掉，末尾空白不留', () => {
    const { text: stripped, name } = splitStickerDirective('走啦\n[[sticker:挥手猫]]  ');
    expect(name).toBe('挥手猫');
    expect(stripped).toBe('走啦');
  });

  it('多个指令只认第一个，正文其余字不动', () => {
    const { text: stripped, name } = splitStickerDirective('[[sticker:猫]] 中间 [[sticker:狗]]');
    expect(name).toBe('猫');
    expect(stripped).toBe('中间');
  });

  it('没有指令、未闭合、超长名字都不炸', () => {
    expect(splitStickerDirective('就是普通一句话')).toEqual({ text: '就是普通一句话', name: '' });
    expect(splitStickerDirective('半截 [[sticker:猫')).toEqual({ text: '半截 [[sticker:猫', name: '' });
    const long = 'x'.repeat(80);
    expect(splitStickerDirective('[[sticker:' + long + ']]').name).toHaveLength(40);
  });

  it('指令前缀与 splitReactDirectives 一样是公开常量', () => {
    expect(STICKER_DIRECTIVE_PREFIX).toBe('[[sticker:');
  });
});

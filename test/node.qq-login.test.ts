import { describe, expect, it } from 'vitest';

import {
  QrLoginManager,
  hash33,
  parsePtuiCb,
  type LoginFetch,
  type LoginRequestInit,
  type LoginResponse,
} from '../src/node/music/qq-login';

const PNG = Uint8Array.from([137, 80, 78, 71]);

interface ResponseInput {
  status?: number;
  text?: string;
  json?: unknown;
  bytes?: Uint8Array;
  headers?: Headers;
}

function response(input: ResponseInput = {}): LoginResponse {
  const status = input.status ?? 200;
  const text = input.text ?? (input.json === undefined ? '' : JSON.stringify(input.json));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: input.headers ?? new Headers(),
    text: async () => text,
    json: async () => (input.json === undefined ? (JSON.parse(text) as unknown) : input.json),
    arrayBuffer: async () => {
      const bytes = input.bytes ?? new TextEncoder().encode(text);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
  };
}

function headersOf(entries: Array<[string, string]>): Headers {
  const headers = new Headers();
  for (const [name, value] of entries) headers.append(name, value);
  return headers;
}

describe('QQ 扫码登录：hash33 与 ptuiCB', () => {
  it('hash33 与 QQ 的初始值一致', () => {
    expect(hash33('')).toBe(0);
    expect(hash33('abc')).toBe(108966);
    expect(hash33('p_skey', 5381)).toBe(337168208);
  });

  it('解析 ptuiCB 的 code、url、message', () => {
    expect(parsePtuiCb("ptuiCB('66','0','','0','二维码未失效。','')")).toEqual({
      code: 66,
      url: '',
      message: '二维码未失效。',
    });
    expect(
      parsePtuiCb(
        "ptuiCB('0','0','https://ptlogin2.graph.qq.com/check_sig?uin=123&ptsigx=sig&s_url=x','0','登录成功！','')",
      ),
    ).toEqual({
      code: 0,
      url: 'https://ptlogin2.graph.qq.com/check_sig?uin=123&ptsigx=sig&s_url=x',
      message: '登录成功！',
    });
    expect(parsePtuiCb('not a callback')).toBeNull();
  });
});

describe('QQ 扫码登录：完整流程', () => {
  it('取二维码、轮询、换 p_skey、授权并换到 Cookie', async () => {
    let now = 1_000_000;
    let qrPolls = 0;
    const calls: Array<{ url: string; init: LoginRequestInit | undefined }> = [];
    const logins: string[] = [];

    const fetch: LoginFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow')) {
        return response({ bytes: PNG, headers: headersOf([['set-cookie', 'qrsig=abc; Path=/; Domain=qq.com']]) });
      }
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrlogin')) {
        qrPolls += 1;
        if (qrPolls === 1) return response({ text: "ptuiCB('66','0','','0','二维码未失效。','')" });
        if (qrPolls === 2) return response({ text: "ptuiCB('67','0','','0','已扫码，请在手机上确认。','')" });
        return response({
          text: "ptuiCB('0','0','https://ptlogin2.graph.qq.com/check_sig?uin=123&ptsigx=sig&s_url=x','0','登录成功！','')",
        });
      }
      if (url.startsWith('https://ssl.ptlogin2.graph.qq.com/check_sig')) {
        return response({
          status: 302,
          headers: headersOf([
            ['set-cookie', 'p_skey=pskey; Path=/; Domain=qq.com'],
            ['set-cookie', 'uin=o123; Path=/; Domain=qq.com'],
          ]),
        });
      }
      if (url === 'https://graph.qq.com/oauth2.0/authorize') {
        return response({
          status: 302,
          headers: headersOf([['location', 'https://y.qq.com/portal/wx_redirect.html?code=CODE&state=state']]),
        });
      }
      if (url === 'https://u.y.qq.com/cgi-bin/musicu.fcg') {
        return response({
          json: {
            req_0: {
              data: { credential: { musicid: 123456, musickey: 'KEY', str_musicid: '123456' } },
            },
          },
        });
      }
      throw new Error('unexpected URL: ' + url);
    };

    const manager = new QrLoginManager({
      fetch,
      now: () => now,
      ttlMs: 180_000,
      onLogin: async (cookie) => {
        logins.push(cookie);
        return '登录成功，Cookie 已保存。';
      },
    });

    const started = await manager.start();
    expect(started.id).not.toBe('');
    expect(started.imageDataUrl).toBe('data:image/png;base64,' + Buffer.from(PNG).toString('base64'));
    expect(started.expiresAt).toBe(now + 180_000);

    expect((await manager.poll(started.id)).status).toBe('waiting');
    expect((await manager.poll(started.id)).status).toBe('scanned');
    const done = await manager.poll(started.id);
    expect(done).toEqual({ status: 'done', message: '登录成功，Cookie 已保存。' });
    expect(logins).toEqual(['uin=123456; qqmusic_uin=123456; qm_keyst=KEY; qqmusic_key=KEY']);

    const qrShow = calls.find((call) => call.url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow'));
    expect(qrShow).toBeDefined();
    expect(new URL(qrShow?.url ?? '').searchParams.get('pt_3rd_aid')).toBe('100497308');

    const qrLogin = calls.find((call) => call.url.startsWith('https://ssl.ptlogin2.qq.com/ptqrlogin'));
    expect(new URL(qrLogin?.url ?? '').searchParams.get('ptqrtoken')).toBe(String(hash33('abc')));
    expect(qrLogin?.init?.headers?.cookie).toBe('qrsig=abc');

    const check = calls.find((call) => call.url.startsWith('https://ssl.ptlogin2.graph.qq.com/check_sig'));
    expect(new URL(check?.url ?? '').searchParams.get('uin')).toBe('123');
    expect(new URL(check?.url ?? '').searchParams.get('ptsigx')).toBe('sig');

    const authorize = calls.find((call) => call.url === 'https://graph.qq.com/oauth2.0/authorize');
    expect(authorize?.init?.method).toBe('POST');
    expect(authorize?.init?.headers?.cookie).toContain('p_skey=pskey');
    const authParams = new URLSearchParams(authorize?.init?.body ?? '');
    expect(authParams.get('g_tk')).toBe(String(hash33('pskey', 5381)));
    expect(authParams.get('client_id')).toBe('100497308');

    const music = calls.find((call) => call.url === 'https://u.y.qq.com/cgi-bin/musicu.fcg');
    const musicBody = JSON.parse(music?.init?.body ?? '{}') as {
      req_0?: { module?: string; param?: { code?: string } };
    };
    expect(musicBody.req_0?.module).toBe('QQConnectLogin.LoginServer');
    expect(musicBody.req_0?.param?.code).toBe('CODE');
  });

  it('check_sig 只回 302 时跟随跳转拿 p_skey', async () => {
    let qrPolls = 0;
    const calls: Array<{ url: string; init: LoginRequestInit | undefined }> = [];

    const fetch: LoginFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow')) {
        return response({ bytes: PNG, headers: headersOf([['set-cookie', 'qrsig=abc; Path=/; Domain=qq.com']]) });
      }
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrlogin')) {
        qrPolls += 1;
        if (qrPolls === 1) return response({ text: "ptuiCB('66','0','','0','二维码未失效。','')" });
        return response({
          text: "ptuiCB('0','0','https://ptlogin2.graph.qq.com/check_sig?uin=123&ptsigx=sig&s_url=x','0','登录成功！','')",
        });
      }
      if (url.startsWith('https://ssl.ptlogin2.graph.qq.com/check_sig')) {
        return response({
          status: 302,
          headers: headersOf([
            ['location', 'https://ssl.ptlogin2.qq.com/jump?ptlang=2052&clientuin=123'],
            ['set-cookie', 'pt_oauth_token=TOKEN; Path=/; Domain=qq.com'],
          ]),
        });
      }
      if (url.startsWith('https://ssl.ptlogin2.qq.com/jump')) {
        return response({
          status: 302,
          headers: headersOf([
            ['location', 'https://graph.qq.com/oauth2.0/login_jump?x=1'],
            ['set-cookie', 'p_skey=pskey; Path=/; Domain=qq.com'],
          ]),
        });
      }
      if (url === 'https://graph.qq.com/oauth2.0/authorize') {
        return response({
          status: 302,
          headers: headersOf([['location', 'https://y.qq.com/portal/wx_redirect.html?code=CODE2&state=state']]),
        });
      }
      if (url === 'https://u.y.qq.com/cgi-bin/musicu.fcg') {
        return response({
          json: {
            req_0: { data: { credential: { musicid: 123456, musickey: 'KEY2', str_musicid: '123456' } } },
          },
        });
      }
      throw new Error('unexpected URL: ' + url);
    };

    const manager = new QrLoginManager({ fetch, onLogin: () => 'ok' });
    const started = await manager.start();
    expect((await manager.poll(started.id)).status).toBe('waiting');
    expect((await manager.poll(started.id)).status).toBe('done');

    const jump = calls.find((call) => call.url.startsWith('https://ssl.ptlogin2.qq.com/jump'));
    expect(jump?.init?.headers?.cookie).toContain('pt_oauth_token=TOKEN');
    const authorize = calls.find((call) => call.url === 'https://graph.qq.com/oauth2.0/authorize');
    expect(authorize?.init?.headers?.cookie).toContain('p_skey=pskey');
    expect(new URLSearchParams(authorize?.init?.body ?? '').get('g_tk')).toBe(String(hash33('pskey', 5381)));
    const music = calls.find((call) => call.url === 'https://u.y.qq.com/cgi-bin/musicu.fcg');
    const musicBody = JSON.parse(music?.init?.body ?? '{}') as { req_0?: { param?: { code?: string } } };
    expect(musicBody.req_0?.param?.code).toBe('CODE2');
  });

  it('check_sig 直接带 code 时跳过 authorize', async () => {
    let qrPolls = 0;
    const calls: Array<{ url: string; init: LoginRequestInit | undefined }> = [];

    const fetch: LoginFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow')) {
        return response({ bytes: PNG, headers: headersOf([['set-cookie', 'qrsig=abc; Path=/; Domain=qq.com']]) });
      }
      if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrlogin')) {
        qrPolls += 1;
        if (qrPolls === 1) return response({ text: "ptuiCB('66','0','','0','二维码未失效。','')" });
        return response({
          text: "ptuiCB('0','0','https://ptlogin2.graph.qq.com/check_sig?uin=123&ptsigx=sig&s_url=x','0','登录成功！','')",
        });
      }
      if (url.startsWith('https://ssl.ptlogin2.graph.qq.com/check_sig')) {
        return response({
          status: 302,
          headers: headersOf([
            ['location', 'https://y.qq.com/portal/wx_redirect.html?code=DIRECT&state=state'],
            ['set-cookie', 'pt_oauth_token=TOKEN; Path=/; Domain=qq.com'],
          ]),
        });
      }
      if (url === 'https://u.y.qq.com/cgi-bin/musicu.fcg') {
        return response({
          json: {
            req_0: { data: { credential: { musicid: 123456, musickey: 'KEY3', str_musicid: '123456' } } },
          },
        });
      }
      throw new Error('unexpected URL: ' + url);
    };

    const manager = new QrLoginManager({ fetch, onLogin: () => 'ok' });
    const started = await manager.start();
    expect((await manager.poll(started.id)).status).toBe('waiting');
    expect((await manager.poll(started.id)).status).toBe('done');
    expect(calls.some((call) => call.url === 'https://graph.qq.com/oauth2.0/authorize')).toBe(false);
    const music = calls.find((call) => call.url === 'https://u.y.qq.com/cgi-bin/musicu.fcg');
    const musicBody = JSON.parse(music?.init?.body ?? '{}') as { req_0?: { param?: { code?: string } } };
    expect(musicBody.req_0?.param?.code).toBe('DIRECT');
  });

  it('过期后不再请求 QQ，未知 id 也按过期处理', async () => {
    let now = 1_000;
    let fetches = 0;
    const manager = new QrLoginManager({
      now: () => now,
      ttlMs: 60_000,
      fetch: async (url) => {
        fetches += 1;
        if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow')) {
          return response({ bytes: PNG, headers: headersOf([['set-cookie', 'qrsig=abc']]) });
        }
        return response({ text: '' });
      },
      onLogin: () => undefined,
    });
    const started = await manager.start();
    now += 60_001;
    expect(await manager.poll(started.id)).toEqual({
      status: 'expired',
      message: '二维码过期了，重新获取一张。',
    });
    expect(fetches).toBe(1);
    expect((await manager.poll('missing')).status).toBe('expired');
  });

  it('手机拒绝时回 refused 并删除会话', async () => {
    let polls = 0;
    const manager = new QrLoginManager({
      fetch: async (url) => {
        if (url.startsWith('https://ssl.ptlogin2.qq.com/ptqrshow')) {
          return response({ bytes: PNG, headers: headersOf([['set-cookie', 'qrsig=abc']]) });
        }
        polls += 1;
        return response({ text: "ptuiCB('68','0','','0','用户拒绝登录。','')" });
      },
      onLogin: () => undefined,
    });
    const started = await manager.start();
    expect(await manager.poll(started.id)).toEqual({
      status: 'refused',
      message: '登录被取消了，重新扫码即可。',
    });
    expect(polls).toBe(1);
    expect((await manager.poll(started.id)).status).toBe('expired');
  });
});

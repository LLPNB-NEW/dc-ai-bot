/**
 * 普通消息的出口：频道消息 REST（Bot token 鉴权）。
 *
 * 斜杠命令那条路走 ./rest.ts 的 interaction webhook（靠 interaction token），
 * 这里补的是「主动发消息」——只有 Bot token 才能 POST /channels/{id}/messages。
 * §29 起这里还负责流式：首个 token 到了才 POST 第一条（拿回消息 id），之后不断 PATCH 它。
 */

import { sendChannelFile } from '../discord/rest';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';

export interface ChannelClientOptions {
  botToken: string;
  apiBase?: string;
  /**
   * 注入点：测试传假 fetch。生产留空时用箭头函数转调 globalThis.fetch ——
   * 不能把裸 fetch 引用塞进对象再当方法调用，workerd 会 brand-check 报 Illegal invocation。
   */
  fetch?: typeof fetch;
}

export interface DiscordChannel {
  id: string;
  name: string;
  /** 0 文字 / 2 语音 / 4 分类 / 13 舞台；后台只挑 2 与 13 */
  type: number;
  position?: number;
}

/** bot 已加入的服务器；后台音乐页用它给「启用哪一间」做候选。 */
export interface DiscordGuild {
  id: string;
  name: string;
}

export interface ChannelClient {
  sendMessage(channelId: string, content: string): Promise<void>;
  sendTyping(channelId: string): Promise<void>;
  /** §29：发一条消息并拿回它的消息 id（POST ?wait=true），流式编辑要有 id 才能 PATCH */
  createMessage(channelId: string, content: string): Promise<string>;
  /** §29：改写自己发出去的那条消息 */
  editMessage(channelId: string, messageId: string, content: string): Promise<void>;
  /** 附件：单独一条消息发一个文件；没有这条能力的通道不必实现，调用方跳过即可。
   *  不给 file 时按语音 mp3 发（既有调用点），给了就按它自己的文件名与类型发（图片） */
  sendFile?(channelId: string, bytes: Uint8Array, file?: { name: string; contentType: string }): Promise<void>;
  /** 后台音乐卡要列语音频道；测试桩可以不实现，音乐服务会当成空列表 */
  listGuildChannels?(guildId: string): Promise<DiscordChannel[]>;
  /** 后台音乐卡要列可选的服务器；测试桩可以不实现，音乐服务会当成空列表 */
  listGuilds?(): Promise<DiscordGuild[]>;
}

export function createChannelClient(options: ChannelClientOptions): ChannelClient {
  const apiBase = options.apiBase ?? DISCORD_API_BASE;
  const doFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
  const authorization = 'Bot ' + options.botToken;

  async function request(method: string, path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = {
      method,
      headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await doFetch(apiBase + path, init);
    if (!res.ok) {
      const detail = await res.text();
      throw new Error('discord HTTP ' + String(res.status) + ': ' + detail.slice(0, 300));
    }
    // GET 的响应体是数据（频道列表）；POST 只有 wait=true 才有 JSON 回来；PATCH 不需要响应体。
    if (method !== 'GET' && (method !== 'POST' || !path.includes('wait=true'))) return undefined;
    const payload: unknown = await res.json();
    return payload;
  }

  // 只解析用户提及：模型写的 @everyone / @角色 不该真的 ping，别人写的 <@id> 要能真 ping 到人
  const messageBody = (content: string): unknown => ({ content, allowed_mentions: { parse: ['users'] } });

  return {
    sendMessage: async (channelId: string, content: string): Promise<void> => {
      await request('POST', '/channels/' + channelId + '/messages', messageBody(content));
    },
    sendTyping: async (channelId: string): Promise<void> => {
      await request('POST', '/channels/' + channelId + '/typing', {});
    },
    createMessage: async (channelId: string, content: string): Promise<string> => {
      const payload = (await request(
        'POST',
        '/channels/' + channelId + '/messages?wait=true',
        messageBody(content),
      )) as { id?: unknown } | undefined;
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (id === '') throw new Error('discord 没有返回消息 id：' + JSON.stringify(payload).slice(0, 200));
      return id;
    },
    editMessage: async (channelId: string, messageId: string, content: string): Promise<void> => {
      await request('PATCH', '/channels/' + channelId + '/messages/' + messageId, messageBody(content));
    },
    sendFile: async (
      channelId: string,
      bytes: Uint8Array,
      file?: { name: string; contentType: string },
    ): Promise<void> => {
      // multipart 的实现只留一份（discord/rest.ts）：两条发送路径共用同一个附件形状
      await sendChannelFile(options, channelId, bytes, file);
    },
    listGuildChannels: async (guildId: string): Promise<DiscordChannel[]> => {
      const payload = (await request('GET', '/guilds/' + guildId + '/channels')) as unknown;
      if (!Array.isArray(payload)) return [];
      const channels: DiscordChannel[] = [];
      for (const item of payload) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        const name = typeof row['name'] === 'string' ? row['name'] : '';
        const type = typeof row['type'] === 'number' ? row['type'] : -1;
        if (id === '' || name === '' || (type !== 2 && type !== 13)) continue;
        const position = typeof row['position'] === 'number' ? row['position'] : 0;
        channels.push({ id, name, type, position });
      }
      channels.sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
      return channels;
    },
    listGuilds: async (): Promise<DiscordGuild[]> => {
      // limit=200 是 Discord 允许的上限；bot 超过 200 个服务器时只列前 200 个，够选就行
      const payload = (await request('GET', '/users/@me/guilds?limit=200')) as unknown;
      if (!Array.isArray(payload)) return [];
      const guilds: DiscordGuild[] = [];
      for (const item of payload) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        const name = typeof row['name'] === 'string' ? row['name'] : '';
        if (id === '' || name === '') continue;
        guilds.push({ id, name });
      }
      guilds.sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
      return guilds;
    },
  };
}

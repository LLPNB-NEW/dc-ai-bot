/**
 * 启动时同步斜杠命令：COMMANDS 是对外契约，改完不用再去跑 scripts/register-commands.mjs。
 * 全局命令（PUT /applications/{id}/commands）是覆盖式写入，传播有几秒延迟；失败只 warn，不影响机器人上线。
 */
import { DEFAULT_API_BASE } from '../../workers/discord/rest';
import { COMMANDS } from '../../workers/discord/commands';

export interface RegisterCommandsOptions {
  applicationId: string;
  botToken: string;
  apiBase?: string;
  fetch?: typeof fetch;
}

export async function syncDiscordCommands(options: RegisterCommandsOptions): Promise<number> {
  const applicationId = options.applicationId.trim();
  const botToken = options.botToken.trim();
  if (applicationId === '' || botToken === '') throw new Error('缺少 DISCORD_APPLICATION_ID 或 DISCORD_BOT_TOKEN');
  const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const doFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
  const response = await doFetch(base + '/applications/' + applicationId + '/commands', {
    method: 'PUT',
    headers: {
      authorization: 'Bot ' + botToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify(COMMANDS),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('discord HTTP ' + response.status + ': ' + text.slice(0, 300));
  }
  const body: unknown = await response.json().catch(() => null);
  return Array.isArray(body) ? body.length : COMMANDS.length;
}

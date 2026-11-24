/**
 * Discord 身份组 REST：Bot token 直连，不走 interaction token。
 *
 * 授予身份组的硬条件：Bot 有 Manage Roles，目标角色不是 @everyone、不是托管角色，
 * 且严格低于 Bot 自己的最高身份组。这里把「能不能授」算成 assignable 交给后台，
 * 真正 PUT 时仍由 Discord 做最终判定。
 */
import { DEFAULT_API_BASE, type ChannelRestOptions } from './rest';
import type { DiscordRoleInfo } from '../../core/achievements/types';

export interface RoleRestOptions extends ChannelRestOptions {
  /** 429 最多重试几次，默认 3。 */
  maxRetries?: number;
}

export interface GuildMemberInfo {
  userId: string;
  displayName: string;
  roles: string[];
}

interface DiscordRolePayload {
  id?: string;
  name?: string;
  color?: number;
  position?: number;
  managed?: boolean;
}

interface DiscordMemberPayload {
  nick?: string | null;
  roles?: string[];
  user?: { id?: string; username?: string; global_name?: string | null };
}

function doFetch(options: RoleRestOptions): typeof fetch {
  return (
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init))
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(options: RoleRestOptions, method: string, path: string): Promise<Response> {
  const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const maxRetries = Math.max(0, Math.min(options.maxRetries ?? 3, 5));
  for (let attempt = 0; ; attempt += 1) {
    const response = await doFetch(options)(base + path, {
      method,
      headers: { authorization: 'Bot ' + options.botToken.trim() },
    });
    if (response.status === 429 && attempt < maxRetries) {
      const raw = Number(response.headers.get('retry-after') ?? '1');
      const seconds = Number.isFinite(raw) ? Math.min(Math.max(raw, 0.2), 10) : 1;
      await sleep(seconds * 1000);
      continue;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error('discord HTTP ' + response.status + ': ' + text.slice(0, 200));
    }
    return response;
  }
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

export async function listGuildRoles(options: RoleRestOptions, guildId: string): Promise<DiscordRoleInfo[]> {
  if (guildId.trim() === '') return [];
  const [rolesResponse, meResponse] = await Promise.all([
    request(options, 'GET', '/guilds/' + encodeURIComponent(guildId) + '/roles'),
    request(options, 'GET', '/users/@me'),
  ]);
  const roles = await readJson<DiscordRolePayload[]>(rolesResponse);
  const me = await readJson<{ id?: string }>(meResponse);
  const botId = me.id ?? '';
  let botRoles: string[] = [];
  if (botId !== '') {
    try {
      const member = await getGuildMember(options, guildId, botId);
      botRoles = member.roles;
    } catch {
      // 取不到 Bot 成员时按「没有可授予角色」处理，后台仍可手填 ID
      botRoles = [];
    }
  }
  const botHighest = roles.reduce((highest, role) => {
    const id = role.id ?? '';
    if (!botRoles.includes(id)) return highest;
    return Math.max(highest, Number(role.position ?? 0));
  }, -1);
  return roles
    .filter((role): role is DiscordRolePayload & { id: string } => typeof role.id === 'string' && role.id !== '')
    .map((role) => {
      const id = role.id;
      const position = Number(role.position ?? 0);
      return {
        id,
        name: role.name ?? id,
        color: Number(role.color ?? 0),
        position,
        managed: role.managed === true,
        assignable: id !== guildId && role.managed !== true && position < botHighest,
      };
    })
    .sort((a, b) => b.position - a.position);
}

export async function getGuildMember(options: RoleRestOptions, guildId: string, userId: string): Promise<GuildMemberInfo> {
  const response = await request(
    options,
    'GET',
    '/guilds/' + encodeURIComponent(guildId) + '/members/' + encodeURIComponent(userId),
  );
  const payload = await readJson<DiscordMemberPayload>(response);
  const user = payload.user ?? {};
  return {
    userId: user.id ?? userId,
    displayName: payload.nick?.trim() || user.global_name?.trim() || user.username?.trim() || userId,
    roles: Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === 'string') : [],
  };
}

export async function grantGuildRole(
  options: RoleRestOptions,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await request(
    options,
    'PUT',
    '/guilds/' + encodeURIComponent(guildId) + '/members/' + encodeURIComponent(userId) + '/roles/' + encodeURIComponent(roleId),
  );
}

export async function removeGuildRole(
  options: RoleRestOptions,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  await request(
    options,
    'DELETE',
    '/guilds/' + encodeURIComponent(guildId) + '/members/' + encodeURIComponent(userId) + '/roles/' + encodeURIComponent(roleId),
  );
}

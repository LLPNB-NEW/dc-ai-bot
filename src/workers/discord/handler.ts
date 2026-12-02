import type {
  ReplySettingsStore,
  RouteRepository,
  TtsSettingsStore,
  TtsStyleStore,
  VoiceSettingsStore,
} from '../../core/ports';
import type {
  ProviderId,
  RouteConfig,
  Scope,
  ScopedKey,
  TtsDialect,
  TurnContext,
  VoiceSettingsConfig,
} from '../../core/types';
import {
  INTERACTION_TYPE_APPLICATION_COMMAND,
  INTERACTION_TYPE_MESSAGE_COMPONENT,
  INTERACTION_TYPE_PING,
  MESSAGE_FLAG_EPHEMERAL,
  RESPONSE_TYPE_DEFERRED,
  RESPONSE_TYPE_DEFERRED_UPDATE,
  RESPONSE_TYPE_MESSAGE,
  RESPONSE_TYPE_PONG,
  findCommand,
  hasManageGuildPermission,
  isModelViewRequest,
  isProviderId,
  parseCommandOptions,
  readStringOption,
  requiresManageGuild,
  type CommandOptionMap,
  type DiscordInteraction,
} from './commands';
import type { ChatRunner } from './ports';
import type { AchievementPort } from '../../core/achievements/types';
import { normalizePanelConfig } from '../../core/achievements/panel';
import {
  PANEL_ACTION_CLAIM_DROP,
  PANEL_ACTION_CLAIM_PICK,
  PANEL_ACTION_CLAIM_SELECT,
  PANEL_ACTION_HOME,
  PANEL_ACTION_SHOP_BUY,
  PANEL_ACTION_SHOP_SELECT,
  buildAchievementsView,
  buildClaimView,
  buildHomeView,
  buildProfileView,
  buildResultView,
  buildShopDetailView,
  buildShopView,
  parsePanelCustomId,
  type PanelActionRow,
  type PanelEmbed,
} from './panel';
import { createDiscordRestClient, sendChannelFile, type ChannelRestOptions, type DiscordRestClient } from './rest';
import { createNameResolver, type NameResolver } from '../gateway/names';
import { resolveBotDisplayName } from './bot-name';
import { maybeSendVoice } from './voice-reply';
import { readSignatureHeaders, verifyEd25519Signature } from './verify';
import { readRevealSteps } from '../../core/chat/reply-view';
import { VOICE_MODE_ON_REQUEST, readVoiceSettings } from '../../core/voice/settings';
import { isJudgeConfigured, resolveStylePrompt, type TtsStyleJudgeConfig } from '../../core/voice/style';
import { createUnconfiguredTts, type TtsPort } from '../../core/voice/tts';
import { SYSTEM_CLOCK, TRUNCATION_SUFFIX, createProgressiveEditor, type Clock } from './editor';
import { mentionPrefix, withMention } from './mention';

// §29：渐进编辑的节流与预算规则提到 ./editor.ts 共用（@ 路径也用它）
export type { Clock } from './editor';

const DEFAULT_EDIT_INTERVAL_MS = 1200;
const DEFAULT_MAX_EDITS = 12;
const DEFAULT_MAX_CHARS = 1900;
const DEFAULT_BOT_NAME = 'DC AI BOT';

export interface InteractionHandlerLimits {
  editIntervalMs?: number;
  maxEdits?: number;
  maxChars?: number;
}

export interface InteractionHandlerDeps {
  /** DISCORD_PUBLIC_KEY，hex */
  publicKeyHex: string;
  applicationId: string;
  botToken?: string;
  botName?: string;
  chat: ChatRunner;
  routes: RouteRepository;
  /** 成就 / 雪花：未装配时 /xiaoxue 回一句未启用 */
  achievements?: AchievementPort;
  /** §38：假流式切片次数的三层配置；不装配就按编辑器默认值走 */
  replySettings?: ReplySettingsStore;
  /** 语音回复的三层配置；不装配就当作没配（不念） */
  voiceSettings?: VoiceSettingsStore;
  /** 语音合成端口；不装配就当作没配 TTS（合成时抛错，只 warn，不影响回复） */
  tts?: TtsPort;
  /** 语音合成那一行配置：斜杠命令要在发语音前现读 judge 三字段；不装配就当作没配 judge */
  ttsSettings?: TtsSettingsStore;
  /** 三层语气提示词（channel / guild / global）；不装配就当三层全空，语音照发 */
  ttsStyles?: TtsStyleStore;
  /** Discord REST 用的 fetch，测试注入 */
  fetch?: typeof fetch;
  apiBase?: string;
  clock?: Clock;
  limits?: InteractionHandlerLimits;
  log?: (message: string, error?: unknown) => void;
}

export interface InteractionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface InteractionResponseBody {
  type: number;
  data?: { content?: string; flags?: number; embeds?: PanelEmbed[]; components?: PanelActionRow[] };
}

export type InteractionHandler = (request: Request, ctx: InteractionContext) => Promise<Response>;

function scopeLabel(scope: Scope): string {
  if (scope === 'channel') return '频道';
  if (scope === 'guild') return '服务器';
  return '全局';
}

function jsonResponse(body: InteractionResponseBody): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

function ephemeralMessage(content: string): InteractionResponseBody {
  return { type: RESPONSE_TYPE_MESSAGE, data: { content, flags: MESSAGE_FLAG_EPHEMERAL } };
}

function privateMessage(content: string): InteractionResponseBody {
  return { type: RESPONSE_TYPE_MESSAGE, data: { content, flags: MESSAGE_FLAG_EPHEMERAL } };
}

function publicMessage(content: string): InteractionResponseBody {
  return { type: RESPONSE_TYPE_MESSAGE, data: { content } };
}

function deferredResponse(): InteractionResponseBody {
  return { type: RESPONSE_TYPE_DEFERRED, data: {} };
}

/** 成就类命令的公开结果只发给发起人；deferred 时把 ephemeral 放进 data，编辑原消息不会公开 */
function deferredEphemeralResponse(): InteractionResponseBody {
  return { type: RESPONSE_TYPE_DEFERRED, data: { flags: MESSAGE_FLAG_EPHEMERAL } };
}

function clipMessage(text: string, limit = 1800): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit) + '…';
}

function actorOf(interaction: DiscordInteraction): { userId: string; displayName: string } {
  const user = interaction.member?.user ?? interaction.user;
  const userId = user?.id ?? '';
  const displayName = interaction.member?.nick ?? user?.global_name ?? user?.username ?? userId;
  return { userId, displayName };
}

interface PanelTarget {
  guildId: string;
  actor: { userId: string; displayName: string };
  port: AchievementPort;
  rest: DiscordRestClient;
}

function panelTarget(runtime: HandlerRuntime, interaction: DiscordInteraction): PanelTarget | Response {
  const guildId = (interaction.guild_id ?? '').trim();
  if (guildId === '') return jsonResponse(ephemeralMessage('这个命令只能在服务器里用。'));
  const port = runtime.deps.achievements;
  if (port === undefined) return jsonResponse(ephemeralMessage('成就系统还没有启用。'));
  const actor = actorOf(interaction);
  if (actor.userId === '') return jsonResponse(ephemeralMessage('拿不到你的用户 ID，稍后再试。'));
  const token = interaction.token;
  if (!token) return jsonResponse(ephemeralMessage('交互缺少 token，无法回复。'));
  const rest = createDiscordRestClient({
    applicationId: interaction.application_id || runtime.deps.applicationId,
    interactionToken: token,
    botToken: runtime.deps.botToken,
    apiBase: runtime.deps.apiBase,
    fetch: runtime.deps.fetch,
  });
  return { guildId, actor, port, rest };
}

function isPanelTarget(value: PanelTarget | Response): value is PanelTarget {
  return !(value instanceof Response);
}

function panelFailure(rest: DiscordRestClient, userId: string, message: string): Promise<void> {
  return rest.editOriginalPayload(buildResultView(message, false, userId)).catch(() => undefined);
}

const CLAIM_UNAVAILABLE_TEXT = '这个部署还没接上身份组发放。';

/** 领取三个动作不绑 userId：常驻消息谁都能点，归属校验对它们整体跳过。 */
function isClaimAction(action: string): boolean {
  return action === PANEL_ACTION_CLAIM_SELECT || action === PANEL_ACTION_CLAIM_PICK || action === PANEL_ACTION_CLAIM_DROP;
}

async function openPanel(runtime: HandlerRuntime, target: PanelTarget): Promise<void> {
  try {
    const config = await target.port.getConfig(target.guildId);
    const panel = normalizePanelConfig(config.panel);
    if (!panel.enabled) {
      await panelFailure(target.rest, target.actor.userId, '成就面板已经被管理员关闭了。');
      return;
    }
    const profile = await target.port.profile(target.guildId, target.actor.userId, target.actor.displayName);
    await target.rest.editOriginalPayload(buildHomeView({ ...config, panel }, profile, target.actor.userId));
  } catch (error) {
    runtime.log('成就面板打开失败', error);
    const message = error instanceof Error ? error.message : String(error);
    await panelFailure(target.rest, target.actor.userId, '打开面板失败：' + message);
  }
}

/** 领取下拉：新建一条 ephemeral 详情消息，绝不去改那条公共常驻消息。 */
async function runClaimSelect(
  runtime: HandlerRuntime,
  target: PanelTarget,
  selected: readonly string[],
): Promise<void> {
  const userId = target.actor.userId;
  try {
    const config = await target.port.getConfig(target.guildId);
    const panel = normalizePanelConfig(config.panel);
    if (!panel.enabled) {
      await panelFailure(target.rest, userId, '成就面板已经被管理员关闭了。');
      return;
    }
    const claims = await target.port.listClaims(target.guildId);
    await target.rest.editOriginalPayload(buildClaimView(claims, userId, (selected[0] ?? '').trim()));
  } catch (error) {
    runtime.log('成就面板操作失败', error);
    const message = error instanceof Error ? error.message : String(error);
    await panelFailure(target.rest, userId, '面板操作失败：' + message);
  }
}

function panelCommandResponse(
  ctx: InteractionContext,
  runtime: HandlerRuntime,
  interaction: DiscordInteraction,
): Response {
  const target = panelTarget(runtime, interaction);
  if (!isPanelTarget(target)) return target;
  ctx.waitUntil(openPanel(runtime, target));
  return jsonResponse(deferredEphemeralResponse());
}

async function runPanelAction(
  runtime: HandlerRuntime,
  target: PanelTarget,
  action: ReturnType<typeof parsePanelCustomId>,
  selected: readonly string[],
): Promise<void> {
  if (action === null) return;
  const userId = target.actor.userId;
  try {
    const config = await target.port.getConfig(target.guildId);
    const panel = normalizePanelConfig(config.panel);
    if (!panel.enabled) {
      await panelFailure(target.rest, userId, '成就面板已经被管理员关闭了。');
      return;
    }
    if (action.action === PANEL_ACTION_HOME) {
      const profile = await target.port.profile(target.guildId, userId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildHomeView({ ...config, panel }, profile, userId));
      return;
    }
    if (action.action === 'profile') {
      const profile = await target.port.profile(target.guildId, userId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildProfileView(profile, userId));
      return;
    }
    if (action.action === 'achievements') {
      const profile = await target.port.profile(target.guildId, userId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildAchievementsView(profile, userId));
      return;
    }
    if (action.action === 'claim') {
      const claims = await target.port.listClaims(target.guildId);
      await target.rest.editOriginalPayload(buildClaimView(claims, userId));
      return;
    }
    if (action.action === 'checkin') {
      const outcome = await target.port.checkIn(target.guildId, userId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildResultView(outcome.message, outcome.ok, userId));
      return;
    }
    if (action.action === 'gacha') {
      const outcome = await target.port.gacha(target.guildId, userId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildResultView(outcome.message, outcome.ok, userId));
      return;
    }
    if (action.action === 'shop') {
      const items = await target.port.shop(target.guildId);
      await target.rest.editOriginalPayload(buildShopView(items, userId));
      return;
    }
    if (action.action === PANEL_ACTION_SHOP_SELECT) {
      const itemId = (selected[0] ?? '').trim();
      const items = await target.port.shop(target.guildId);
      const item = items.find((candidate) => candidate.id === itemId);
      if (item === undefined) {
        await panelFailure(target.rest, userId, '这个商品已经下架或卖光了。');
        return;
      }
      await target.rest.editOriginalPayload(buildShopDetailView(item, userId));
      return;
    }
    if (action.action === PANEL_ACTION_SHOP_BUY) {
      if (action.itemId === '') {
        await panelFailure(target.rest, userId, '缺少商品信息，回商店重新选一次。');
        return;
      }
      const outcome = await target.port.buy(target.guildId, userId, action.itemId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildResultView(outcome.message, outcome.ok, userId));
      return;
    }
    if (action.action === PANEL_ACTION_CLAIM_PICK) {
      if (action.itemId === '') {
        await panelFailure(target.rest, userId, '缺少身份组信息，回面板重新选一次。');
        return;
      }
      const outcome = await target.port.claimRole(target.guildId, userId, action.itemId, target.actor.displayName);
      await target.rest.editOriginalPayload(buildResultView(outcome.message, outcome.ok, userId));
      return;
    }
    if (action.action === PANEL_ACTION_CLAIM_DROP) {
      if (action.itemId === '') {
        await panelFailure(target.rest, userId, '缺少身份组信息，回面板重新选一次。');
        return;
      }
      const outcome = await target.port.dropClaim(target.guildId, userId, action.itemId);
      await target.rest.editOriginalPayload(buildResultView(outcome.message, outcome.ok, userId));
    }
  } catch (error) {
    runtime.log('成就面板操作失败', error);
    const message = error instanceof Error ? error.message : String(error);
    await panelFailure(target.rest, userId, '面板操作失败：' + message);
  }
}

function panelComponentResponse(
  ctx: InteractionContext,
  runtime: HandlerRuntime,
  interaction: DiscordInteraction,
): Response {
  const action = parsePanelCustomId(interaction.data?.custom_id ?? '');
  if (action === null) return jsonResponse(ephemeralMessage('这个面板已经失效，请重新输入 /xiaoxue。'));
  const claimAction = isClaimAction(action.action);
  if (claimAction && runtime.deps.achievements === undefined) {
    return jsonResponse(privateMessage(CLAIM_UNAVAILABLE_TEXT));
  }
  const target = panelTarget(runtime, interaction);
  if (!isPanelTarget(target)) return target;
  if (!claimAction && action.userId !== target.actor.userId) {
    return jsonResponse(ephemeralMessage('这个面板不是你的，请自己输入 /xiaoxue 打开。'));
  }
  const selected = Array.isArray(interaction.data?.values) ? interaction.data.values : [];
  if (action.action === PANEL_ACTION_CLAIM_SELECT) {
    ctx.waitUntil(runClaimSelect(runtime, target, selected));
    return jsonResponse(deferredEphemeralResponse());
  }
  // 领取/退还也可能点在那条公共常驻消息上：必须按「新开一条只有点击者可见的消息」ack，
  // 这样后面 PATCH @original 改的是这条临时消息，频道里那条常驻消息一个字都不动。
  const privateReply =
    action.action === PANEL_ACTION_CLAIM_PICK || action.action === PANEL_ACTION_CLAIM_DROP;
  ctx.waitUntil(runPanelAction(runtime, target, action, selected));
  if (privateReply) return jsonResponse(deferredEphemeralResponse());
  return jsonResponse({ type: RESPONSE_TYPE_DEFERRED_UPDATE });
}

const HELP_TEXT = [
  '可用命令：',
  '/chat prompt:<内容> — 与模型对话（所有人）',
  '/xiaoxue — 打开小雪花面板：签到、资料、成就、抽奖、商店、领身份组（所有人）',
  '/model view:true — 查看本频道当前模型（所有人）',
  '/model provider:<供应商> model:<模型名> — 设置本频道模型（需管理服务器）',
  '/help — 显示本说明（所有人）',
  '提示：用「回复」引用某条消息时我能看懂引用的是哪句；我也可能在你那条消息上贴个表情（斜杠命令不贴）。',
].join('\n');

interface HandlerRuntime {
  deps: InteractionHandlerDeps;
  limits: Required<InteractionHandlerLimits>;
  clock: Clock;
  log: (message: string, error?: unknown) => void;
  names: NameResolver;
}

function scopeChain(interaction: DiscordInteraction): ScopedKey[] {
  const chain: ScopedKey[] = [];
  const channelId = interaction.channel_id ?? '';
  const guildId = interaction.guild_id ?? '';
  if (channelId) chain.push({ scope: 'channel', scopeId: channelId });
  if (guildId) chain.push({ scope: 'guild', scopeId: guildId });
  chain.push({ scope: 'global', scopeId: '' });
  return chain;
}

async function resolveFirstRoute(
  routes: RouteRepository,
  chain: ScopedKey[],
): Promise<{ cfg: RouteConfig; scope: Scope } | null> {
  for (const key of chain) {
    const cfg = await routes.get(key);
    if (cfg) return { cfg, scope: key.scope };
  }
  return null;
}

function formatRouteView(found: { cfg: RouteConfig; scope: Scope } | null): string {
  if (!found) {
    return '本频道还没有配置模型路由。用法：/model provider:openai-compat model:gpt-4o-mini（也可在 Web 后台「路由」页配置）';
  }
  const lines = ['当前生效模型（来源：' + scopeLabel(found.scope) + '）'];
  lines.push('主模型：' + found.cfg.primary.provider + ' / ' + found.cfg.primary.model);
  if (found.cfg.fallbacks.length > 0) {
    lines.push('备用：' + found.cfg.fallbacks.map((f) => f.provider + ' / ' + f.model).join('、'));
  }
  return lines.join('\n');
}

async function handleModelSet(
  runtime: HandlerRuntime,
  interaction: DiscordInteraction,
  options: CommandOptionMap,
): Promise<string> {
  const channelId = interaction.channel_id ?? '';
  if (!channelId) return '这个命令只能在服务器频道里使用。';

  const providerRaw = readStringOption(options, 'provider');
  const modelRaw = readStringOption(options, 'model');
  if (providerRaw !== undefined && !isProviderId(providerRaw)) {
    return '供应商无效，可选：openai-compat / anthropic / gemini';
  }

  const channelKey: ScopedKey = { scope: 'channel', scopeId: channelId };
  const existing = await runtime.deps.routes.get(channelKey);
  const effective = await resolveFirstRoute(runtime.deps.routes, scopeChain(interaction));
  const inherited = existing ?? effective?.cfg ?? null;

  let provider: ProviderId;
  let model: string;
  if (providerRaw !== undefined && modelRaw !== undefined) {
    provider = providerRaw as ProviderId;
    model = modelRaw;
  } else if (modelRaw !== undefined) {
    if (!inherited) return '请同时提供 provider，例如 /model provider:openai-compat model:gpt-4o-mini';
    provider = inherited.primary.provider;
    model = modelRaw;
  } else if (providerRaw !== undefined) {
    if (!inherited || inherited.primary.provider !== providerRaw) {
      return '换了供应商就要一起给 model，例如 /model provider:' + providerRaw + ' model:<模型名>';
    }
    provider = inherited.primary.provider;
    model = inherited.primary.model;
  } else {
    return formatRouteView(effective);
  }

  const next: RouteConfig = {
    primary: { provider, model },
    fallbacks: existing?.fallbacks ?? [],
    temperature: existing?.temperature,
    maxTokens: existing?.maxTokens,
  };
  await runtime.deps.routes.put(channelKey, next);
  return '已设置本频道模型：' + provider + ' / ' + model;
}

async function buildTurnContext(runtime: HandlerRuntime, interaction: DiscordInteraction, userText: string): Promise<TurnContext> {
  const user = interaction.member?.user ?? interaction.user;
  const guildId = interaction.guild_id ?? '';
  const channelId = interaction.channel_id ?? '';
  // 交互 payload 不带名称；/chat 已经先 deferred 再 waitUntil，这里多两次 REST 不会碰到 3 秒 ACK。
  const [guildName, channelName] =
    guildId === ''
      ? ['', '']
      : await Promise.all([runtime.names.guildName(guildId), runtime.names.channelName(channelId)]);
  return {
    guildId,
    channelId,
    platform: 'discord',
    platformKind: 'discord_channel',
    userId: user?.id ?? '',
    userName: interaction.member?.nick ?? user?.global_name ?? user?.username ?? '未知用户',
    guildName,
    channelName,
    botName: runtime.deps.botName ?? DEFAULT_BOT_NAME,
    userText,
  };
}

function describeChatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('NO_ROUTE_CONFIGURED')) {
    return '本频道还没有配置模型路由。请到 Web 后台「路由」页添加一条路由，或用 /model provider:<供应商> model:<模型名> 设置本频道模型，然后再试。';
  }
  return '回复生成失败：' + message;
}

/**
 * 斜杠命令的语音附件：走 Bot token 直连频道（interaction token 只能改它自己那条原始消息）。
 * 没配 Bot token / 没拿到频道 id 就直接跳过 —— 语音是附加项，缺能力不是错误。
 */
async function sendVoiceReply(
  runtime: HandlerRuntime,
  interaction: DiscordInteraction,
  settings: VoiceSettingsConfig | null,
  text: string,
  wanted: boolean,
): Promise<void> {
  const channelId = interaction.channel_id ?? '';
  const botToken = (runtime.deps.botToken ?? '').trim();
  if (channelId === '' || botToken === '') return;

  const options: ChannelRestOptions = { botToken };
  if (runtime.deps.apiBase !== undefined) options.apiBase = runtime.deps.apiBase;
  if (runtime.deps.fetch !== undefined) options.fetch = runtime.deps.fetch;

  // judge 每次现读：后台改完下一条命令就生效。读失败当作没配（只 warn），语音照发。
  let judge: TtsStyleJudgeConfig | null = null;
  let dialect: TtsDialect | undefined;
  const ttsSettings = runtime.deps.ttsSettings;
  if (ttsSettings !== undefined) {
    try {
      const stored = await ttsSettings.get();
      dialect = stored?.dialect;
      const candidate = {
        url: stored?.judgeUrl ?? '',
        key: stored?.judgeKey ?? '',
        model: stored?.judgeModel ?? '',
      };
      if (stored !== null && isJudgeConfigured(candidate)) judge = candidate;
    } catch (error) {
      runtime.log('[voice] 读取判断模型配置失败', error);
    }
  }

  // 三层提示词在真的发语音时才读（maybeSendVoice 确认过开关才调用它）；没装表就当全空。
  const stylePrompt = async (): Promise<string> => {
    const store = runtime.deps.ttsStyles;
    if (store === undefined) return '';
    try {
      const guildId = interaction.guild_id ?? '';
      const channelLayer = await store.get({ scope: 'channel', scopeId: channelId });
      const guildLayer = guildId === '' ? null : await store.get({ scope: 'guild', scopeId: guildId });
      const globalLayer = await store.get({ scope: 'global', scopeId: '' });
      return resolveStylePrompt({ channel: channelLayer, guild: guildLayer, global: globalLayer });
    } catch (error) {
      runtime.log('[voice] 读取语气提示词失败', error);
      return '';
    }
  };

  await maybeSendVoice({
    settings,
    tts: runtime.deps.tts ?? createUnconfiguredTts(),
    text,
    wanted,
    judge,
    ...(dialect === undefined ? {} : { dialect }),
    stylePrompt,
    send: (audio: Uint8Array): Promise<void> => sendChannelFile(options, channelId, audio),
    log: (line: string): void => runtime.log(line),
    logInfo: (line: string): void => runtime.log(line),
  });
}

async function runChat(
  runtime: HandlerRuntime,
  rest: DiscordRestClient,
  interaction: DiscordInteraction,
  prompt: string,
): Promise<void> {
  // §38：切片次数按这次交互解析一次（channel > guild > global）。runtime 是进程级的、解析必须落在每条交互上；
  // 私聊没有服务器，guildId 传空串让服务器层自动跳过，只查 channel + global。
  // 没装配 store 或读库失败都退回编辑器默认值 —— 读不出开关不许让这条回复发不出去。
  const revealSteps =
    runtime.deps.replySettings === undefined
      ? undefined
      : await readRevealSteps(runtime.deps.replySettings, {
          guildId: interaction.guild_id ?? '',
          channelId: interaction.channel_id ?? '',
        });
  // 语音三层配置同理：每次交互解析一次，读失败落 null（= 不念）
  const voiceSettings =
    runtime.deps.voiceSettings === undefined
      ? null
      : await readVoiceSettings(runtime.deps.voiceSettings, {
          guildId: interaction.guild_id ?? '',
          channelId: interaction.channel_id ?? '',
        });

  // 回复开头 @ 提问者：只在服务器频道点名（私聊点自己没有意义），私聊让前缀保持空串。
  // 编辑器每一次 send 都过 withMention —— 首条、每次进度编辑、收尾全文都得带，否则观感中途掉。
  const asker = interaction.member?.user ?? interaction.user;
  let mention = (interaction.guild_id ?? '') === '' ? '' : mentionPrefix(asker?.id ?? '');

  // 正文预算要把「@ 前缀」和「截断提示」两段都扣掉：编辑器截断后的长度是 maxChars + 后缀长度，
  // 只扣前缀的话这条会被 withMention 再切一次，尾部连同那句「…(已截断)」一起消失。
  const reserve = mention === '' ? 0 : mention.length + TRUNCATION_SUFFIX.length;

  const editor = createProgressiveEditor({
    send: (content) => rest.editOriginalMessage(withMention(content, mention, runtime.limits.maxChars)),
    clock: runtime.clock,
    intervalMs: runtime.limits.editIntervalMs,
    maxEdits: runtime.limits.maxEdits,
    maxChars: Math.max(0, runtime.limits.maxChars - reserve),
    revealSteps,
    onError: (error) => runtime.log('discord 渐进编辑失败', error),
  });

  try {
    const context = await buildTurnContext(runtime, interaction, prompt);
    // §64：与网关同一条规则，群里挂的是服务器昵称；取不到就留 deps 给的常量
    const botDisplayName = await resolveBotDisplayName(
      {
        botToken: runtime.deps.botToken ?? '',
        botId: runtime.deps.applicationId,
        apiBase: runtime.deps.apiBase,
        fetch: runtime.deps.fetch,
      },
      interaction.guild_id ?? '',
    );
    if (botDisplayName !== '') context.botName = botDisplayName;
    // 语音的「按指令」提示段只在 mode 1 挂上：其余模式连键都不设
    if (voiceSettings?.mode === VOICE_MODE_ON_REQUEST) context.voiceHint = true;
    const result = await runtime.deps.chat.run(context, {
      onProgress: (text) => editor.push(text),
    });
    const finalText = result.text.trim().length > 0 ? result.text : '（模型没有返回内容）';
    await editor.finish(finalText);
    // 正文发出去了才轮到自己：空回复的兜底文案不是模型的话，不念
    await sendVoiceReply(
      runtime,
      interaction,
      voiceSettings,
      finalText,
      result.voiceRequested === true && result.text.trim() !== '',
    );
  } catch (error) {
    runtime.log('discord 对话失败', error);
    // 故障提示不是聊天回复，不加 @
    mention = '';
    await editor.finish(describeChatError(error));
  }
}

function createRuntime(deps: InteractionHandlerDeps): HandlerRuntime {
  return {
    deps,
    limits: {
      editIntervalMs: deps.limits?.editIntervalMs ?? DEFAULT_EDIT_INTERVAL_MS,
      maxEdits: deps.limits?.maxEdits ?? DEFAULT_MAX_EDITS,
      maxChars: deps.limits?.maxChars ?? DEFAULT_MAX_CHARS,
    },
    clock: deps.clock ?? SYSTEM_CLOCK,
    log: deps.log ?? ((message, error) => {
      if (error === undefined) console.warn(message);
      else console.error(message, error);
    }),
    names: createNameResolver({
      botToken: deps.botToken ?? '',
      apiBase: deps.apiBase,
      fetch: deps.fetch,
    }),
  };
}

export function createInteractionHandler(deps: InteractionHandlerDeps): InteractionHandler {
  const runtime = createRuntime(deps);
  return async (request, ctx) => {
    if (request.method !== 'POST') return textResponse('method not allowed', 405);

    const rawBody = await request.text();
    const headers = readSignatureHeaders(request);
    const valid = await verifyEd25519Signature({
      publicKeyHex: deps.publicKeyHex,
      signatureHex: headers.signatureHex,
      timestamp: headers.timestamp,
      body: rawBody,
    });
    if (!valid) return textResponse('invalid request signature', 401);

    let interaction: DiscordInteraction;
    try {
      interaction = JSON.parse(rawBody) as DiscordInteraction;
    } catch {
      return textResponse('invalid payload', 400);
    }

    if (interaction.type === INTERACTION_TYPE_PING) return jsonResponse({ type: RESPONSE_TYPE_PONG });
    if (interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT) {
      return panelComponentResponse(ctx, runtime, interaction);
    }
    if (interaction.type !== INTERACTION_TYPE_APPLICATION_COMMAND) {
      return textResponse('unsupported interaction type', 400);
    }

    const commandName = interaction.data?.name ?? '';
    if (!findCommand(commandName)) {
      return jsonResponse(ephemeralMessage('未知命令。输入 /help 查看可用命令。'));
    }
    const options = parseCommandOptions(interaction.data?.options);

    if (requiresManageGuild(commandName, options) && !hasManageGuildPermission(interaction)) {
      return jsonResponse(ephemeralMessage('需要「管理服务器」权限才能执行 /' + commandName + ' 的这个操作。'));
    }

    switch (commandName) {
      case 'chat': {
        const prompt = readStringOption(options, 'prompt');
        if (prompt === undefined) {
          return jsonResponse(ephemeralMessage('请提供要发送的内容，例如 /chat prompt:你好'));
        }
        const token = interaction.token;
        if (!token) return jsonResponse(ephemeralMessage('交互缺少 token，无法回复。'));
        const rest = createDiscordRestClient({
          applicationId: interaction.application_id || deps.applicationId,
          interactionToken: token,
          botToken: deps.botToken,
          apiBase: deps.apiBase,
          fetch: deps.fetch,
        });
        // Discord 要求 3 秒内应答；真正的模型调用与渐进编辑全部交给 waitUntil
        ctx.waitUntil(runChat(runtime, rest, interaction, prompt));
        return jsonResponse(deferredResponse());
      }
      case 'xiaoxue':
        return panelCommandResponse(ctx, runtime, interaction);
      case 'model': {
        if (isModelViewRequest(options)) {
          const found = await resolveFirstRoute(deps.routes, scopeChain(interaction));
          return jsonResponse(privateMessage(formatRouteView(found)));
        }
        return jsonResponse(privateMessage(await handleModelSet(runtime, interaction, options)));
      }
      case 'help':
      default:
        return jsonResponse(publicMessage(HELP_TEXT));
    }
  };
}

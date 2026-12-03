import type { ChatTool, ChatToolCall, ToolCallDelta } from '../types';
import type { MusicAction, MusicActionKind, MusicRepeatMode } from '../music/port';
import type { StickerAction, StickerActionKind } from '../stickers/types';

/**
 * §55 上下文工具模式：把预设正文、长期记忆摘要与最近历史整份塞进一个工具的描述里，
 * 只发一条 user 消息。酒馆（SillyTavern）就是这个形状——模型在「读工具」而不是「读对话」，
 * 于是不再把「你在某个聊天平台上当机器人」当成前提，安全拒答随之消失。
 */
export const CONTEXT_TOOL_NAME = 'context';

/** 回复工具：正文从它的参数里取。与 reply-tool.ts 的壳同名，但这里给的是酒馆那套多参形态 */
export const REPLY_TOOL_NAME = 'story_reply';

/**
 * 这一模式唯一的一句话 system：平台中性，只说清「正文在哪、怎么交付」。
 * 绝不提平台名、机器人身份或任何元信息——那正是这条请求要绕开的东西。
 *
 * 必须明说「不要调用 context」：这一轮只发一条 user、没有把工具结果回喂的第二次请求，
 * 模型真照做就只回一个 context 调用、content 为空，直接变成一次 EMPTY_RESPONSE。
 * 线上实测（§59）：gemini-4-argon 会连调三次 context 交白卷，一句话压住之后三次全交付正文。
 */
export const CONTEXT_TOOL_SYSTEM =
  '所有设定、人物与最近的对话都在 context 工具里。给用户看的正文用 story_reply 交付；不要调用 context 工具——设定就在它的描述里，直接写正文。';

/**
 * §59 补交付回合的 system：模型只调了 context、正文为空时改用这个形状再问一次。
 * 整份上下文搬到 system，工具只留回复工具——没有 context 可调，它只能交付正文。
 */
export const CONTEXT_REPLY_SYSTEM_PREFIX =
  '所有设定、人物与最近的对话如下，请据此继续；给用户看的正文用 story_reply 交付。\n\n';

/**
 * 顶层 user 消息恒为这一句：真实那一行（时刻 + 名字 + 正文）藏在 context 描述体的最后一段。
 * 线上实测（§55 第二版）：把用户原话当顶层 user 发出去会触发拒答，同一份上下文换个位置就进角色。
 */
export const CONTEXT_TOOL_TURN = '请继续 context 中的互动游戏。';

/**
 * 这两项照抄酒馆那条实发请求（reasoning_effort: 'low'、max_tokens: 65535），
 * 用来对齐上游行为：同一个模型、同一条上游，采样预算不该成为我们这边多出来的变量。
 * max_tokens 只是兜底——路由 / 提示词层显式配了值就尊重配置。
 */
export const CONTEXT_TOOL_REASONING_EFFORT = 'low';
export const CONTEXT_TOOL_MAX_TOKENS = 65535;

/**
 * 描述体里历史段的字符预算：historyMaxMessages 可以设到上千条，描述体不能跟着涨成十万字。
 * 从最近一条往前取、放不下就停——更早的内容本来就该由长期记忆摘要兜底。
 * 预算不能大：这份描述会整段变成 system_instruction，线上实测同样的预设（4.1k 字）下，
 * 历史给 8k（描述 11.4k 字）连续被拒，给 3k / 2k（描述 6.6k / 5.7k 字）都能进角色。
 */
export const CONTEXT_TOOL_HISTORY_CHARS = 2500;

/**
 * 历史行的预算裁剪：入参是旧→新的署名行，从末尾往前累加，超预算即停。
 * 返回仍是旧→新的顺序（时间线不能倒过来）；空行不占预算、也不进结果。
 */
export function budgetedHistory(
  lines: readonly string[],
  maxChars: number = CONTEXT_TOOL_HISTORY_CHARS,
): string {
  const picked: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (line.trim() === '') continue;
    // 行间那个换行也算字符：预算量的是最终拼出来的那段正文，不是字数统计
    const cost = line.length + (picked.length === 0 ? 0 : 1);
    if (used + cost > maxChars) break;
    picked.push(line);
    used += cost;
  }
  return picked.reverse().join('\n');
}

/**
 * 短期记忆的标签：上下文工具模式里历史是一整段文本，不套标签时模型只当它是「上文」，
 * 容易把里面的旧台词读成这一轮的输入；与长期记忆的 <recall> 分开，两段各自可辨。
 */
export const HISTORY_TAG_OPEN = '<recent>';
export const HISTORY_TAG_CLOSE = '</recent>';

/** 历史段套标签；空历史返回空串，否则空标签会让 composeContextBody 的空段跳过失效 */
export function taggedHistory(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  return HISTORY_TAG_OPEN + '\n' + trimmed + '\n' + HISTORY_TAG_CLOSE;
}

/** 逐键兜底用的正则：容忍半截 JSON（截断 / 流式未收尾），只看「键: 字符串」这一层级 */
const PARTIAL_PAIR = /"([a-zA-Z0-9_-]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g;

/** 参数解码：\n 这类转义要还原，否则正文里会原样出现反斜杠字母 */
function unescapeJson(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (whole: string, code: string): string => {
    if (code.length === 5) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (code === 'n') return '\n';
    if (code === 't') return '\t';
    if (code === 'r') return '\r';
    if (code === 'b') return '\b';
    if (code === 'f') return '\f';
    // \" \\ \/ 以及一切认不出的转义：去掉反斜杠，保留字符本身
    return code;
  });
}

/** 整段 JSON 能解析就返回对象；解析不了（半截、带尾巴）返回 null，交给正则兜底 */
function parsedArgs(raw: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringField(source: Record<string, unknown> | null, key: string): string {
  if (source === null) return '';
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

/** 正则兜底：只取正文那两个键，同名键取第一次出现的那一份 */
function partialFields(raw: string): { game: string; extra: string } {
  let game = '';
  let extra = '';
  // 每次新建实例：带 g 的正则会把 lastIndex 状态带到下一次调用
  const pattern = new RegExp(PARTIAL_PAIR.source, 'g');
  for (let match = pattern.exec(raw); match !== null; match = pattern.exec(raw)) {
    const value = unescapeJson(match[2]);
    if (match[1] === 'game_content' && game === '') game = value;
    else if (match[1] === 'extra' && extra === '') extra = value;
  }
  return { game, extra };
}

/**
 * 正文 = game_content，后面跟（可选的）extra，一个空行分开。
 * think_nya 是模型自己那一侧的思考，一律不进正文——发出去就成了「角色在解释自己怎么想」。
 * 找不到 story_reply、或者调用了却没给出任何正文时，回退到响应里的纯文本 content；
 * 回退前先切掉模型自己写进 content 的思考块，否则整段内部推理会直接发给用户。
 */
export function readToolReply(calls: readonly ChatToolCall[], fallbackText: string): string {
  const call = calls.find((item) => item.name === REPLY_TOOL_NAME);
  if (call === undefined) return stripThinkingBlock(fallbackText);

  const parsed = parsedArgs(call.arguments);
  let game = stringField(parsed, 'game_content');
  let extra = stringField(parsed, 'extra');
  // 整段解析不出来，或者解析出来了但两个键都空：按正则逐键再捞一遍（半截 JSON 走的就是这里）
  if (game === '' && extra === '') {
    const partial = partialFields(call.arguments);
    game = partial.game;
    extra = partial.extra;
  }

  const pieces = [game.trim(), extra.trim()].filter((piece) => piece !== '');
  return pieces.length === 0 ? stripThinkingBlock(fallbackText) : pieces.join('\n\n');
}

/**
 * 只切 <think_nya> 这一种内部标记：成对时整块删掉，没闭合时从开标签到结尾全删。
 * 标记之外的字一个不动；模型没写这个标记时返回原文（只 trim），不影响普通回复。
 */
function stripThinkingBlock(text: string): string {
  const paired = /<think_nya>[\s\S]*?<\/think_nya>/gi;
  const withoutPairs = text.replace(paired, '');
  const open = withoutPairs.search(/<think_nya>/i);
  const visible = open === -1 ? withoutPairs : withoutPairs.slice(0, open);
  return visible.trim();
}

/**
 * §55 流式工具调用怎么拼回一次调用：按 index 分桶，name 只认第一次出现的非空值
 * （后续帧给空或重复一律忽略），arguments 按到达顺序直接拼接（半截 JSON 交给 readToolReply）。
 * 按 index 升序返回；name 与 arguments 都空的桶一个字节信息都没有，丢掉。
 */
export function accumulateToolCalls(chunks: Iterable<ToolCallDelta>): ChatToolCall[] {
  const buckets = new Map<number, ChatToolCall>();
  for (const chunk of chunks) {
    let bucket = buckets.get(chunk.index);
    if (bucket === undefined) {
      bucket = { name: '', arguments: '' };
      buckets.set(chunk.index, bucket);
    }
    if (bucket.name === '' && chunk.name !== undefined && chunk.name !== '') bucket.name = chunk.name;
    bucket.arguments += chunk.arguments;
  }
  return [...buckets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, call]) => call)
    .filter((call) => call.name !== '' || call.arguments !== '');
}

/**
 * 工具定义：context 本体（描述就是整份上下文）+ 回复工具。
 * context 的唯一参数是 query：模型只是想「翻一下设定」时也得有个参数可填，语义上留空 = 全读。
 */
export function buildContextTools(
  body: string,
  musicDescription = '',
  achievementDescription = '',
  stickerDescription = '',
): ChatTool[] {
  const tools: ChatTool[] = [
    {
      type: 'function',
      function: {
        name: CONTEXT_TOOL_NAME,
        description: body,
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '想从设定里查什么；留空表示读整份设定' },
          },
        },
      },
    },
    replyToolDefinition(),
  ];
  // 音乐工具只在真的配了语音房时下发；模型自己判断该不该调，不再由 gateway 拦文本命令。
  if (musicDescription.trim() !== '') tools.push(musicToolDefinition(musicDescription));
  // 成就工具只做只读查询与免费签到：抽奖、购买只存在于 /xiaoxue 面板，模型没有扣雪花的权限。
  if (achievementDescription.trim() !== '') tools.push(achievementToolDefinition(achievementDescription));
  // 表情库工具：抓取是写操作，服务层还会再验一次管理员权限；这里只负责把库里的名字带给模型。
  if (stickerDescription.trim() !== '') tools.push(stickerToolDefinition(stickerDescription));
  return tools;
}

/** 成就工具名：只读查询 + 免费签到，绝不带扣款动作。 */
export const ACHIEVEMENT_TOOL_NAME = 'achievements';

export type AchievementToolAction = 'status' | 'checkin' | 'shop';

const ACHIEVEMENT_TOOL_ACTIONS: readonly AchievementToolAction[] = ['status', 'checkin', 'shop'];

/**
 * 描述只留技术标签和实时状态：什么时候调用由预设里的「雪花/成就」段负责。
 * 抽奖、购买不在 enum 里，模型即使想花钱也只能提示用户去 /xiaoxue 面板。
 */
export function achievementToolDefinition(description: string): ChatTool {
  return {
    type: 'function',
    function: {
      name: ACHIEVEMENT_TOOL_NAME,
      description: '雪花与成就查询。\n\n当前状态：\n' + description,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'checkin', 'shop'],
            description: 'status 看余额/签到/成就进度；checkin 每日签到；shop 看雪花商店',
          },
        },
        required: ['action'],
      },
    },
  };
}

/** 解析 achievements 调用；非法 action 返回 null（调用方当没调过，不执行任何副作用）。 */
export function achievementActionOf(calls: readonly ChatToolCall[]): { action: AchievementToolAction } | null {
  const call = calls.find((item) => item.name === ACHIEVEMENT_TOOL_NAME);
  if (call === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const action = readActionField(parsed as Record<string, unknown>, 'action') as AchievementToolAction;
  if (!ACHIEVEMENT_TOOL_ACTIONS.includes(action)) return null;
  return { action };
}

/** 音乐工具名：只在上下文工具模式里出现，普通模式不解析 tool_calls。 */
export const MUSIC_TOOL_NAME = 'music';

/**
 * 工具描述只留技术标签和实时状态：什么时候调用、参数怎么填由预设里的「点歌」段负责。
 * 当前频道、正在放什么、收藏歌单仍要带给模型，它才有足够上下文执行。
 */
export function musicToolDefinition(description: string): ChatTool {
  return {
    type: 'function',
    function: {
      name: MUSIC_TOOL_NAME,
      description: '语音房音乐控制。\n\n当前状态：\n' + description,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['play', 'playlist', 'skip', 'stop', 'clear', 'queue', 'now', 'join', 'leave', 'mode'],
            description:
              '要执行的音乐操作；clear = 只清空待播队列，正在播的这首继续，语音连接不动（stop 才会连频道一起退）',
          },
          query: { type: 'string', description: 'play 时的歌名，可以带歌手；playlist 时可填歌单链接' },
          playlist: { type: 'string', description: 'playlist 时的 QQ 歌单链接/ID，或收藏歌单名字' },
          channelId: { type: 'string', description: 'join 时的语音频道 ID；留空用默认频道' },
          shuffle: { type: 'boolean', description: '随机播放开关；mode 时用。随机播放歌单时要同时传 action=playlist、playlist=链接、shuffle=true' },
          repeat: {
            type: 'string',
            enum: ['off', 'one', 'all'],
            description: 'mode 时的循环方式；one 单曲循环，all 列表循环，off 不循环',
          },
          priority: {
            type: 'boolean',
            description: 'play / playlist 时是否插队到下一首；用户说“插队”“优先放”时用 true',
          },
          replace: {
            type: 'boolean',
            description:
              'play / playlist 时是否先清空待播队列再放；用户说“清空队列再放这个歌单”“换成这个”时用 true，当前播放的这首不打断',
          },
        },
        required: ['action'],
      },
    },
  };
}

const MUSIC_ACTIONS: readonly MusicActionKind[] = [
  'play',
  'playlist',
  'skip',
  'stop',
  'clear',
  'queue',
  'now',
  'join',
  'leave',
  'mode',
];

const MUSIC_REPEAT_MODES: readonly MusicRepeatMode[] = ['off', 'one', 'all'];

function readActionField(parsed: Record<string, unknown>, key: string): string {
  const value = parsed[key];
  return typeof value === 'string' ? value.trim().slice(0, 500) : '';
}

function readBooleanField(parsed: Record<string, unknown>, key: string): boolean | undefined {
  const value = parsed[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readRepeatField(parsed: Record<string, unknown>): MusicRepeatMode | undefined {
  const value = readActionField(parsed, 'repeat');
  return MUSIC_REPEAT_MODES.find((mode) => mode === value);
}

/**
 * 解析 music 调用；非法 action 返回 null（调用方当没调过，不执行任何副作用）。
 * query / playlist 都允许互相兜底：模型有时把链接塞进 query，或把歌名塞进 playlist。
 */
export function musicActionOf(calls: readonly ChatToolCall[]): MusicAction | null {
  const call = calls.find((item) => item.name === MUSIC_TOOL_NAME);
  if (call === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const action = readActionField(record, 'action') as MusicActionKind;
  if (!MUSIC_ACTIONS.includes(action)) return null;
  const query = readActionField(record, 'query');
  const playlist = readActionField(record, 'playlist');
  const channelId = readActionField(record, 'channelId');
  const shuffle = readBooleanField(record, 'shuffle');
  const repeat = readRepeatField(record);
  const priority = readBooleanField(record, 'priority');
  const replace = readBooleanField(record, 'replace');
  const result: MusicAction = { action };
  if (query !== '') result.query = query;
  if (playlist !== '') result.playlist = playlist;
  if (channelId !== '') result.channelId = channelId;
  if (shuffle !== undefined) result.shuffle = shuffle;
  if (repeat !== undefined) result.repeat = repeat;
  if (priority !== undefined) result.priority = priority;
  if (replace !== undefined) result.replace = replace;
  return result;
}

/** 表情库工具名：抓取、贴图、看清单 */
export const STICKER_TOOL_NAME = 'stickers';

const STICKER_ACTIONS: readonly StickerActionKind[] = ['grab', 'send', 'list'];

/**
 * 工具描述只留技术标签和实时状态（库里有哪几张）：什么时候抓、抓哪条由预设里的表情段负责。
 * grab 的目标消息由服务层从「被回复的那条」取，模型不需要也不应该自己编消息 id。
 */
export function stickerToolDefinition(description: string): ChatTool {
  return {
    type: 'function',
    function: {
      name: STICKER_TOOL_NAME,
      description: '机器人自己的表情库。\n\n当前状态：\n' + description,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['grab', 'send', 'list'],
            description: 'grab 把被回复消息里的图/贴图/表情/图片链接抓进库；send 把库里的一张当附件贴出来；list 看库里有什么',
          },
          query: {
            type: 'string',
            description: 'send 时的表情名字（库里显示的那个，按场景挑语义相符的）；留空就随机挑一张；grab/list 可留空',
          },
        },
        required: ['action'],
      },
    },
  };
}

/** 解析 stickers 调用；非法 action 返回 null（调用方当没调过，不执行任何副作用）。 */
export function stickerActionOf(calls: readonly ChatToolCall[]): StickerAction | null {
  const call = calls.find((item) => item.name === STICKER_TOOL_NAME);
  if (call === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  // 模型有时只给 query 不给 action：这种按贴图处理（贴图没有副作用），其余未知 action 照旧当没调过。
  const raw = readActionField(record, 'action');
  const action = (raw === '' ? 'send' : raw) as StickerActionKind;
  if (!STICKER_ACTIONS.includes(action)) return null;
  const query = readActionField(record, 'query');
  const result: StickerAction = { action };
  if (query !== '') result.query = query;
  return result;
}

/** 回复工具的定义：两条工具列表（含 context / 只留回复）共用同一份，参数形状不许分叉 */
function replyToolDefinition(): ChatTool {
  return {
    type: 'function',
    function: {
      name: REPLY_TOOL_NAME,
      description: '把要发给用户的正文交付出去',
      parameters: {
        type: 'object',
        properties: {
          think_nya: { type: 'string', description: '模型自己这一侧的思考，不会出现在正文里' },
          game_content: { type: 'string', description: '给用户看的正文' },
          extra: { type: 'string', description: '正文之后还想补的一段；没有就留空' },
        },
        required: ['game_content'],
      },
    },
  };
}

/**
 * §59 补交付回合的工具列表：只有回复工具。
 * 上一回合模型已经读过整份上下文（它在 context 描述里），这一回合只差「把正文交出来」。
 */
export function replyOnlyTools(): ChatTool[] {
  return [replyToolDefinition()];
}

/**
 * 描述体的拼装：预设段（before 再 after，保持原顺序）、长期记忆摘要、最近历史，各段之间空一行。
 * 空白段整段跳过——否则空摘要会在描述里留下两个连续空行。
 */
export function composeContextBody(sections: readonly string[]): string {
  return sections
    .map((section) => section.trim())
    .filter((section) => section !== '')
    .join('\n\n');
}

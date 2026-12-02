/**
 * §105 表情库：把频道里看到的图、贴图、自定义表情、图片链接抓进机器人自己的库，
 * 需要时再当附件贴回频道。只进库，不上传成服务器表情（机器人可能没有那个权限）。
 *
 * 素材与入口的边界（访谈定稿）：
 *   1. 抓哪些：图片附件、Discord 贴图、消息里的自定义表情、指向图片文件的链接；
 *   2. 存到哪：只有机器人自己的库，后台「表情」页可见，成员看不到；
 *   3. 怎么触发：回复那条消息并 @机器人 说「抓表情」，由 stickers 工具执行；
 *   4. 权限：服务器管理员（ADMINISTRATOR 或 MANAGE_GUILD）才能往库里加。
 */

/** 一张图的来源：附件、贴图、自定义表情、链接 */
export type StickerSourceKind = 'attachment' | 'sticker' | 'emoji' | 'link';

export const STICKER_SOURCE_KINDS: readonly StickerSourceKind[] = ['attachment', 'sticker', 'emoji', 'link'];

/** 名字与备注的长度上限（后台也按这个填 maxLength） */
export const STICKER_NAME_MAX = 40;
export const STICKER_DESCRIPTION_MAX = 100;

/** 单张原图上限：库里是 base64，超过这个尺寸的行会顶到 D1 的单行上限 */
export const STICKER_MAX_BYTES = 512 * 1024;

/**
 * 单个服务器最多存多少张：抓取是随手操作，不设上限迟早把库撑爆。
 * 1000 是按「一次批量导入上百条」留的余量；图片在库里是 base64，平均 100KB 时整库约 100MB。
 */
export const STICKER_LIBRARY_MAX = 1000;

/** 认图命名最多一次看几张：与表情认图同一口径（多了会对错号） */
export const STICKER_NAMING_BATCH = 6;

/** 批量导入一次最多收多少条链接：后台按这个数字分组循环，服务端按同一数字截断 */
export const STICKER_IMPORT_MAX = 20;

/** 一次「导入本服自定义表情」最多搬多少张：留到库存上限，后台可以填更小的数 */
export const STICKER_EMOJI_IMPORT_MAX = 1000;

/** 后台数量框的默认值：一次搬两百个表情已经够快，也不会把整库塞满 */
export const STICKER_EMOJI_IMPORT_DEFAULT = 200;

/** 允许入库的媒体类型：动图只认 gif/apng，lottie 贴图不是图片，抓不了 */
export const STICKER_MEDIA_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/apng',
];

/** 库里的一条：不含字节，列表与工具描述都只用这个形状 */
export interface StickerEntry {
  id: string;
  /** 归属服务器：从哪台服抓的（全局表情也留着，额度按它算） */
  guildId: string;
  /** 所有服务器都能贴：§110 起每条表情自己带这个开关 */
  isGlobal: boolean;
  name: string;
  description: string;
  sourceKind: StickerSourceKind;
  /** 抓取来源地址；附件签名会过期，仅作记录 */
  sourceUrl: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  createdBy: string;
  createdAt: string;
  /** 被贴出去过几次：后台用来看出哪些图真的在用 */
  sentCount: number;
}

/** 后台改名字/备注的输入 */
export interface StickerInput {
  name: string;
  description?: string;
}

/** 抓取时先算出来的候选项：字段都来自 Discord 消息，不含字节 */
export interface StickerCandidate {
  sourceKind: StickerSourceKind;
  sourceUrl: string;
  /** 下载前的兜底名字：模型认不出来时用它 */
  label: string;
}

export type StickerActionKind = 'grab' | 'send' | 'list';

/** stickers 工具的一次调用 */
export interface StickerAction {
  action: StickerActionKind;
  /** send 时的名字或 id；grab 时可留空 */
  query?: string;
}

/** 要作为附件贴出去的那张图 */
export interface StickerImage {
  data: Uint8Array;
  mime: string;
  /** 日志与占位用 */
  prompt: string;
}

export interface StickerOutcome {
  ok: boolean;
  message: string;
  image?: StickerImage;
}

/** 触发这一轮的现场：grab 需要知道抓哪条消息，send 需要知道是谁要的 */
export interface StickerSource {
  userId: string;
  userName: string;
  channelId: string;
  /** 被回复消息 id；不是回复时为空串 */
  replyMessageId: string;
  /** 触发这一轮的消息 id */
  messageId: string;
}

/** 聊天侧端口：与音乐/成就工具同一层，装配层注入；Workers 侧不接线（没有持久化库） */
export interface StickerPort {
  /** 这个服务器能不能用表情库 */
  available(guildId: string): boolean;
  /** 工具描述里的实时状态：库里有哪几张、叫什么 */
  describe(guildId: string): Promise<string>;
  execute(guildId: string, action: StickerAction, source: StickerSource): Promise<StickerOutcome>;
}

/** 批量导入一次的结果：导进去的、被跳过的、库满没试的都分开报 */
export interface StickerImportResult {
  imported: Array<{ id: string; name: string }>;
  skipped: Array<{ url: string; reason: string }>;
  /** 库里满了（到 STICKER_LIBRARY_MAX），后面的链接没再试 */
  full: boolean;
  /** 因为库满而没尝试的链接条数 */
  remaining: number;
  /** 导入后这个服务器的总数 */
  total: number;
}

/**
 * 重新识图一次请求处理几张：整库一次跑完会顶到反代/Cloudflare 的超时（100 秒就 524），
 * 所以界面按游标一小批一小批地调，每批都在几秒内返回。
 */
export const STICKER_RENAME_LIMIT = 6;
export const STICKER_RENAME_LIMIT_MAX = 24;

/** 给库里已有表情重新认一遍名字：一次调用的结果 + 下次从哪继续 */
export interface StickerRenameResult {
  /** 库里一共多少张（每次调用都回，界面用来显示进度） */
  total: number;
  /** 这次处理了几张 */
  processed: number;
  /** 名字换成了模型给的名字 */
  renamed: number;
  /** 模型没给名字（或给的名字跟现在一样），原样不动 */
  kept: number;
  /** 表情模型这次真的给了名字；为 false 时通常是没配模型或调用失败 */
  usedModel: boolean;
  /** 下次从哪张之后继续；空串表示这轮已经到底 */
  nextCursor: string;
}

/** 批量改范围或批量删除的一次结果：逐张做，坏的单独计数，不整批回滚 */
export interface StickerBulkResult {
  /** 真的改掉 / 删掉的张数 */
  done: number;
  /** 已经不在库里（或不在可见范围）的张数 */
  missing: number;
  /** 写库失败的张数（例如同一张图已经有全局副本） */
  failed: number;
}

/** 后台管理端口：列表、改名、删除、取原图、批量导入 */
export interface StickerAdminPort {
  list(guildId: string): Promise<StickerEntry[]>;
  rename(guildId: string, id: string, input: StickerInput): Promise<StickerEntry>;
  remove(guildId: string, id: string): Promise<void>;
  read(guildId: string, id: string): Promise<{ entry: StickerEntry; data: Uint8Array } | null>;
  /**
   * 粘贴一批图片链接直接入库；按 STICKER_IMPORT_MAX 截断，命名同抓取（识图，失败回落文件名）。
   * global 为 true 时这批都标成所有服务器可用（不传 = 仅本服）。
   */
  importUrls(
    guildId: string,
    urls: readonly string[],
    createdBy: string,
    global?: boolean,
  ): Promise<StickerImportResult>;
  /**
   * 把本服自定义表情一次搬进库；limit 夹在 1..STICKER_EMOJI_IMPORT_MAX，命名同抓取（识图，失败回落表情名）。
   * global 为 true 时这批都标成所有服务器可用（不传 = 仅本服）。
   */
  importEmojis(
    guildId: string,
    limit: number,
    createdBy: string,
    global?: boolean,
  ): Promise<StickerImportResult>;
  /** 改共享范围：true = 所有服务器都能贴，false = 收回本服 */
  setGlobal(guildId: string, id: string, isGlobal: boolean): Promise<StickerEntry>;
  /** 批量改共享范围：逐张写，缺的算 missing、写失败的算 failed，一张出错不影响其余 */
  setGlobalMany(guildId: string, ids: readonly string[], isGlobal: boolean): Promise<StickerBulkResult>;
  /** 批量删除：逐张删，缺的算 missing */
  removeMany(guildId: string, ids: readonly string[]): Promise<StickerBulkResult>;
  /** 库里已有的表情重新识图命名：按 id 游标分批，cursor 空串从最早开始，只改名字 */
  recognize(guildId: string, cursor: string, limit: number): Promise<StickerRenameResult>;
}

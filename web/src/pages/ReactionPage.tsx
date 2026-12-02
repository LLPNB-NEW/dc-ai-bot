import { useEffect, useState } from 'react';
import {
  ApiError,
  BODY_EMOJI_GUIDE_MAX_CHARS,
  PROVIDER_IDS,
  REACTION_GUIDE_MAX_CHARS,
  REACTION_MODEL_DEFAULTS,
  REACTION_TEMPLATE_MAX_CHARS,
  REACTION_TEMPLATE_VARS,
  STICKER_IMPORT_BATCH,
  bulkDeleteStickers,
  bulkSetStickerScope,
  deleteBodyEmojiGuide,
  deleteEmojiAlias,
  deleteReactionGuide,
  deleteReactionTemplate,
  deleteSticker,
  describeBodyEmojiRejection,
  describeEmojis,
  describeError,
  describeGuideRejection,
  describeScopeTarget,
  describeTemplateRejection,
  describeTemplateVar,
  fetchBodyEmojiGuides,
  fetchEmojiAliases,
  fetchEmojiDescriptions,
  fetchLiveEmojis,
  fetchReactionGuides,
  fetchReactionModel,
  fetchReactionTemplates,
  fetchStickers,
  importServerEmojis,
  importStickers,
  listTemplateVars,
  normalizeScopeId,
  parseStickerUrlText,
  recognizeStickers,
  renameSticker,
  saveBodyEmojiGuide,
  saveEmojiAlias,
  saveReactionGuide,
  saveReactionModel,
  saveReactionTemplate,
  setStickerScope,
  stickerFileUrl,
  type BodyEmojiGuideItem,
  type EmojiAlias,
  type EmojiDescription,
  type LiveEmoji,
  type ProviderId,
  type ReactionGuideItem,
  type ReactionModelConfig,
  type ReactionTemplateItem,
  type Scope,
  type StickerBulkResult,
  type StickerEntry,
  type StickerSourceKind,
} from '../api';
import ScopeField from '../components/ScopeField';

// 下拉框给中文说明，值仍是后端枚举（§21.5）。
const PROVIDER_LABELS: Record<ProviderId, string> = {
  'openai-compat': 'openai-compat（OpenAI 兼容接口 / 中转站）',
  anthropic: 'anthropic（Claude）',
  gemini: 'gemini（Google Gemini）',
};

// §23.6 已认描述一次只渲染前 50 条，避免上千个表情把页面拉成无限长。
const EMOJI_PREVIEW_LIMIT = 50;

// §24.8 服务器 ID 是边打边生效的输入框，停下 400ms 再拉表情与别名，免得每敲一位就打两次接口。
const ALIAS_LOAD_DELAY = 400;

// 切 Tab 会卸载本组件，上次填的服务器 ID 存在模块作用域里（不落 localStorage，刷新页面即清空）。
let rememberedGuildId = '';

// 后端这两条只回错误码（§23.6），翻成中文再显示，不把码直接甩给用户。
function describeEmojiError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'BAD_GUILD_ID') return '服务器 ID 不合法：请填纯数字的服务器 ID';
    if (error.code === 'DESCRIBE_UNAVAILABLE') return '服务端没有可用的表情描述能力（没有配置视觉模型）';
    // 401 的 message 本身就是中文（登录已失效），不再加前缀。
    if (error.status === 401) return describeError(error);
  }
  return '认表情失败：' + describeError(error);
}

// §24.6 别名四条路由的错误码同样只回码，翻成中文再显示。
function describeAliasError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'BAD_GUILD_ID') return '服务器 ID 不合法：请填纯数字的服务器 ID';
    if (error.code === 'BAD_ALIAS') return '别名不合法：1–24 个字符，不能含冒号、空白、尖括号';
    if (error.code === 'BAD_EMOJI') return '目标表情不合法：请从下拉里选该服务器的真实表情';
    if (error.code === 'EMOJI_LIST_UNAVAILABLE') return '服务端没有接上 Discord 表情清单，暂时无法选目标表情';
    if (error.code === 'EMOJI_LIST_FAILED') return '拉取该服务器表情失败：确认机器人仍在该服务器里';
    // 401 的 message 本身就是中文（登录已失效），不再加前缀。
    if (error.status === 401) return describeError(error);
  }
  return '表情别名失败：' + describeError(error);
}

// 表情库路由只回错误码，翻成中文再显示；501 只让这个分区出提示，不把整页打成错误态。
function describeStickerError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'STICKERS_UNAVAILABLE') return '服务端没有表情库能力（需要 Node 运行时）';
    if (error.code === 'STICKER_NOT_FOUND') return '这条表情已经不在了，刷新一下';
    // 401 的 message 本身就是中文（登录已失效），不再加前缀。
    if (error.status === 401) return describeError(error);
  }
  return '表情库失败：' + describeError(error);
}

// 批量导入的 501 与列表不同：整组路由在 Workers 上根本没装配，文案要说清是「这个运行时不能导入」。
function describeStickerImportError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'STICKERS_UNAVAILABLE') return '当前运行时不能导入表情（需要 Node 运行时）。';
    // 500 STICKERS_FAILED 的 payload.message 才是真正原因（拉不到表情清单 / 下载失败），错误码本身没人看得懂。
    const message = typeof error.payload.message === 'string' ? error.payload.message.trim() : '';
    if (message !== '') return message;
  }
  return describeStickerError(error);
}

// 批量改范围 / 删除的回执：成功的张数写清楚，缺的与没改成的再补一句。
function buildStickerBulkMessage(action: 'global' | 'guild' | 'delete', result: StickerBulkResult): string {
  const done = String(result.done);
  const head =
    action === 'delete'
      ? '已删除 ' + done + ' 张'
      : action === 'global'
        ? '已把 ' + done + ' 张设为全服可用'
        : '已把 ' + done + ' 张设为仅本服';
  if (result.missing === 0 && result.failed === 0) return head;
  return head + '；' + String(result.missing) + ' 张已不在库里，' + String(result.failed) + ' 张没改成';
}

// 批量勾选只认当前列表里的 id：换服 / 单条删除后不会留下看不见的选中项。
function pickSelectedStickerIds(items: StickerEntry[], selected: string[]): string[] {
  const keys = new Set(selected);
  return items.filter((item) => keys.has(item.id)).map((item) => item.id);
}

// 门牌 reaction-guide-1 / reaction-template-1：一层的 key 就是 scope + scopeId（global 的 scopeId 固定空串）。
function scopeKey(scope: Scope, scopeId: string): string {
  return scope + ':' + normalizeScopeId(scope, scopeId);
}

// 换层时按同一个 key 找回这一层已保存的文案，找不到就是这一层没有配置。
function findGuide(items: ReactionGuideItem[], scope: Scope, scopeId: string): ReactionGuideItem | undefined {
  const target = normalizeScopeId(scope, scopeId);
  return items.find((item) => item.scope === scope && item.scopeId === target);
}

function findTemplate(
  items: ReactionTemplateItem[],
  scope: Scope,
  scopeId: string,
): ReactionTemplateItem | undefined {
  const target = normalizeScopeId(scope, scopeId);
  return items.find((item) => item.scope === scope && item.scopeId === target);
}

function findBodyEmoji(
  items: BodyEmojiGuideItem[],
  scope: Scope,
  scopeId: string,
): BodyEmojiGuideItem | undefined {
  const target = normalizeScopeId(scope, scopeId);
  return items.find((item) => item.scope === scope && item.scopeId === target);
}

// 6 个占位符各自展开成什么（键是不带花括号的变量名，跟服务端 vars 同一套写法）；
// 服务端哪天多回一个没见过的，就如实说是新占位符，别硬猜它的内容。
const TEMPLATE_VAR_HINTS: Record<string, string> = {
  最近对话: '＝ 最近 20 条聊天记录（带发言人名字，按时间正序）',
  对方的消息: '＝ 这次要回复的那条消息原文',
  我的回复: '＝ 我准备发出去的那句回复',
  自定义表情: '＝ 本服务器所有自定义表情的名字与 ID',
  可贴表情的消息: '＝ 最近 20 条里能贴表情的消息（带可用的消息 ID）',
  表情规则: '＝ 上面「贴表情提示词」正文的一份拷贝（默认不写，写了就是重复一份）',
};

function templateVarHint(name: string): string {
  return TEMPLATE_VAR_HINTS[name] ?? '＝ 服务端新增的占位符，页面还没有它的说明';
}

// 只到秒：库里是 ISO，毫秒对排查没意义，还会把列表行撑宽。
function formatUpdatedAt(updatedAt: string): string {
  if (updatedAt === '') return '未知时间';
  const value = new Date(updatedAt);
  if (Number.isNaN(value.getTime())) return updatedAt;
  return value.toLocaleString('zh-CN', { hour12: false });
}

// 重新识图一次请求认几张：小到每批都在几秒内返回，才不会被反代的 100 秒上限掐成 524。
const RECOGNIZE_BATCH = 6;

// 抓取来源只有四种，标签固定翻中文。
const STICKER_SOURCE_LABELS: Record<StickerSourceKind, string> = {
  attachment: '附件',
  sticker: '贴图',
  emoji: '表情',
  link: '链接',
};

// 列表里只看量级，统一用 KB 保留一位小数。
function formatStickerBytes(bytes: number): string {
  if (bytes <= 0) return '大小未知';
  return (bytes / 1024).toFixed(1) + ' KB';
}

// 摘要口径固定：先报成功 / 跳过，库满时补一句；跳过的原因先去重，最多列 5 条、每条截到 120 字。
// remaining / total 只有「导入本服表情」传：前者是库满后没试的条数，后者是导入后库里的总数。
function buildStickerImportSummary(
  imported: number,
  skipped: number,
  reasons: string[],
  full: boolean,
  remaining?: number,
  total?: number,
): string {
  const unique: string[] = [];
  for (const reason of reasons) {
    const text = reason.trim();
    if (text === '' || unique.includes(text)) continue;
    unique.push(text);
  }
  const parts = ['成功 ' + String(imported) + ' 张，跳过 ' + String(skipped) + ' 张'];
  if (full) {
    parts.push(
      typeof remaining === 'number' && remaining > 0
        ? '库里满了（上限 1000 张），剩下的 ' + String(remaining) + ' 条没导'
        : '库里满了（上限 1000 张），剩下的没导',
    );
  }
  if (typeof total === 'number' && total > 0) parts.push('库里现在共 ' + String(total) + ' 张');
  if (unique.length > 0) {
    const shown = unique.slice(0, 5).map((text) => (text.length > 120 ? text.slice(0, 120) + '…' : text));
    parts.push('跳过的原因：' + shown.join('；'));
  }
  return parts.join('。') + '。';
}

// 每行一份草稿：改哪个字只动哪一行，不把整份列表拷进受控值。
interface StickerDraft {
  name: string;
  description: string;
}

export default function ReactionPage() {
  const [enabled, setEnabled] = useState(REACTION_MODEL_DEFAULTS.enabled);
  const [provider, setProvider] = useState<ProviderId>(REACTION_MODEL_DEFAULTS.provider);
  const [model, setModel] = useState(REACTION_MODEL_DEFAULTS.model);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [guildId, setGuildId] = useState(rememberedGuildId);
  const [emojiItems, setEmojiItems] = useState<EmojiDescription[]>([]);
  const [emojiBusy, setEmojiBusy] = useState<'' | 'new' | 'all'>('');
  const [emojiMessage, setEmojiMessage] = useState('');
  const [emojiError, setEmojiError] = useState('');
  const [aliasItems, setAliasItems] = useState<EmojiAlias[]>([]);
  const [liveEmojis, setLiveEmojis] = useState<LiveEmoji[]>([]);
  const [aliasDraft, setAliasDraft] = useState('');
  const [targetEmojiId, setTargetEmojiId] = useState('');
  const [aliasBusy, setAliasBusy] = useState<'' | 'add' | 'remove'>('');
  const [aliasMessage, setAliasMessage] = useState('');
  const [aliasError, setAliasError] = useState('');
  const [guideScope, setGuideScope] = useState<Scope>('global');
  const [guideScopeId, setGuideScopeId] = useState('');
  const [guidePrompt, setGuidePrompt] = useState('');
  const [guideItems, setGuideItems] = useState<ReactionGuideItem[]>([]);
  const [guideDefault, setGuideDefault] = useState('');
  const [guideBusy, setGuideBusy] = useState<'' | 'save' | 'delete'>('');
  const [guideMessage, setGuideMessage] = useState('');
  const [guideError, setGuideError] = useState('');
  const [bodyScope, setBodyScope] = useState<Scope>('global');
  const [bodyScopeId, setBodyScopeId] = useState('');
  const [bodyPrompt, setBodyPrompt] = useState('');
  const [bodyItems, setBodyItems] = useState<BodyEmojiGuideItem[]>([]);
  const [bodySuggestion, setBodySuggestion] = useState('');
  const [bodyBusy, setBodyBusy] = useState<'' | 'save' | 'delete'>('');
  const [bodyMessage, setBodyMessage] = useState('');
  const [bodyError, setBodyError] = useState('');
  const [templateScope, setTemplateScope] = useState<Scope>('global');
  const [templateScopeId, setTemplateScopeId] = useState('');
  const [templateDraft, setTemplateDraft] = useState('');
  const [templateItems, setTemplateItems] = useState<ReactionTemplateItem[]>([]);
  const [templateDefault, setTemplateDefault] = useState('');
  const [templateVars, setTemplateVars] = useState<string[]>(REACTION_TEMPLATE_VARS);
  const [templateBusy, setTemplateBusy] = useState<'' | 'save' | 'delete'>('');
  const [templateMessage, setTemplateMessage] = useState('');
  const [templateError, setTemplateError] = useState('');
  const [stickerItems, setStickerItems] = useState<StickerEntry[]>([]);
  const [stickerEdits, setStickerEdits] = useState<Record<string, StickerDraft>>({});
  const [stickerBusy, setStickerBusy] = useState<{
    id: string;
    action: 'save' | 'delete' | 'scope' | 'bulk-scope' | 'bulk-delete';
  } | null>(null);
  // 批量操作的选中集合：只存 id，渲染时再按当前列表筛。
  const [stickerSelectedIds, setStickerSelectedIds] = useState<string[]>([]);
  const [stickerMessage, setStickerMessage] = useState('');
  const [stickerError, setStickerError] = useState('');
  const [stickerImportText, setStickerImportText] = useState('');
  // 两张导入卡各有一个「所有服务器可用」开关，默认不勾：不勾就还是只进本服。
  const [stickerImportGlobal, setStickerImportGlobal] = useState(false);
  const [stickerImporting, setStickerImporting] = useState(false);
  const [stickerImportProgress, setStickerImportProgress] = useState('');
  const [stickerImportSummary, setStickerImportSummary] = useState('');
  const [stickerImportError, setStickerImportError] = useState('');
  const [stickerEmojiLimit, setStickerEmojiLimit] = useState('200');
  const [stickerEmojiGlobal, setStickerEmojiGlobal] = useState(false);
  const [stickerEmojiImporting, setStickerEmojiImporting] = useState(false);
  const [stickerEmojiSummary, setStickerEmojiSummary] = useState('');
  const [stickerEmojiError, setStickerEmojiError] = useState('');
  const [stickerRecognizing, setStickerRecognizing] = useState(false);
  const [stickerRecognizeSummary, setStickerRecognizeSummary] = useState('');
  const [stickerRecognizeError, setStickerRecognizeError] = useState('');

  useEffect(() => {
    void load();
    void loadGuides();
    void loadBodyEmojiGuides();
    void loadTemplates();
    const remembered = rememberedGuildId.trim();
    if (remembered !== '') {
      void refreshDescriptions(remembered).catch((err: unknown) => setEmojiError(describeEmojiError(err)));
    }
  }, []);

  useEffect(() => {
    const target = guildId.trim();
    // 换了服务器 ID 就不是同一批表情了，已选的目标与批量勾选都作废。
    setTargetEmojiId('');
    setStickerSelectedIds([]);
    if (target === '') {
      setAliasItems([]);
      setLiveEmojis([]);
      setStickerItems([]);
      setStickerEdits({});
      setStickerError('');
      setStickerMessage('');
      return;
    }
    const timer = window.setTimeout(() => {
      // 两块各自 try/catch：表情库 501 不影响别名与描述，反之亦然。
      void loadAliases(target);
      void loadStickers(target);
    }, ALIAS_LOAD_DELAY);
    return () => window.clearTimeout(timer);
  }, [guildId]);

  function apply(config: ReactionModelConfig): void {
    setEnabled(config.enabled);
    setProvider(config.provider);
    setModel(config.model);
  }

  async function load(): Promise<void> {
    try {
      apply(await fetchReactionModel());
    } catch (err) {
      setError(describeError(err));
    }
  }

  async function save(): Promise<void> {
    if (busy) return;
    setMessage('');
    setError('');
    const trimmed = model.trim();
    // 后端对 enabled:true + 空 model 一律 400，先在前端说清楚。
    if (enabled && trimmed === '') {
      setError('启用表情模型后必须填写模型名称');
      return;
    }
    setBusy(true);
    try {
      apply(await saveReactionModel({ enabled, provider, model: trimmed }));
      setMessage('已保存');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  function updateGuildId(next: string): void {
    rememberedGuildId = next;
    setGuildId(next);
  }

  async function refreshDescriptions(target: string): Promise<void> {
    setEmojiItems(await fetchEmojiDescriptions(target));
  }

  async function describe(force: boolean): Promise<void> {
    const target = guildId.trim();
    if (emojiBusy !== '' || target === '') return;
    // 全部重认会覆盖已有的中文描述，先要一次明确确认。
    if (force && !window.confirm('全部重认会覆盖已有的中文描述，确定继续？')) return;
    setEmojiBusy(force ? 'all' : 'new');
    setEmojiMessage('');
    setEmojiError('');
    try {
      const result = await describeEmojis(target, force);
      setEmojiMessage('已认 ' + String(result.described) + ' 个，失败 ' + String(result.failed) + ' 个');
      try {
        await refreshDescriptions(target);
      } catch (err) {
        setEmojiError('描述已生成，但刷新列表失败：' + describeError(err));
      }
    } catch (err) {
      setEmojiError(describeEmojiError(err));
    } finally {
      setEmojiBusy('');
    }
  }

  async function loadAliases(target: string): Promise<void> {
    setAliasError('');
    try {
      // 先别名再表情：后端没注入表情清单（501）时别名列表照样显示出来。
      setAliasItems(await fetchEmojiAliases(target));
      setLiveEmojis(await fetchLiveEmojis(target));
    } catch (err) {
      setAliasError(describeAliasError(err));
    }
  }

  async function addAlias(): Promise<void> {
    const target = guildId.trim();
    const alias = aliasDraft.trim();
    const picked = liveEmojis.find((item) => item.id === targetEmojiId);
    if (aliasBusy !== '' || target === '' || alias === '' || picked === undefined) return;
    setAliasBusy('add');
    setAliasMessage('');
    setAliasError('');
    try {
      const saved = await saveEmojiAlias({ guildId: target, alias, emojiId: picked.id, emojiName: picked.name });
      setAliasDraft('');
      setAliasMessage('已添加：' + saved.alias + ' → ' + saved.emojiName + '(' + saved.emojiId + ')');
      await loadAliases(target);
    } catch (err) {
      setAliasError(describeAliasError(err));
    } finally {
      setAliasBusy('');
    }
  }

  async function removeAlias(alias: string): Promise<void> {
    const target = guildId.trim();
    if (aliasBusy !== '' || target === '') return;
    setAliasBusy('remove');
    setAliasMessage('');
    setAliasError('');
    try {
      await deleteEmojiAlias(target, alias);
      setAliasMessage('已删除别名：' + alias);
      await loadAliases(target);
    } catch (err) {
      setAliasError(describeAliasError(err));
    } finally {
      setAliasBusy('');
    }
  }

  // 表情库跟别名同一个服务器 ID、同一套防抖，但这里单独 try/catch：501 只让这一块显示提示。
  async function loadStickers(target: string): Promise<void> {
    setStickerError('');
    setStickerEdits({});
    try {
      setStickerItems(await fetchStickers(target));
    } catch (err) {
      setStickerItems([]);
      setStickerError(describeStickerError(err));
    }
  }

  // 没改过的行回落到服务端值；改过的行只更新自己那一份草稿。
  function stickerDraft(item: StickerEntry): StickerDraft {
    return stickerEdits[item.id] ?? { name: item.name, description: item.description };
  }

  function updateStickerDraft(item: StickerEntry, patch: Partial<StickerDraft>): void {
    setStickerEdits((previous) => {
      const current = previous[item.id] ?? { name: item.name, description: item.description };
      return { ...previous, [item.id]: { ...current, ...patch } };
    });
  }

  async function saveSticker(item: StickerEntry): Promise<void> {
    if (stickerBusy !== null) return;
    const target = item.guildId === '' ? guildId.trim() : item.guildId;
    if (target === '') return;
    const name = stickerDraft(item).name.trim();
    setStickerMessage('');
    setStickerError('');
    // 后端名字必填，先在前端说清楚，别让它变成一次 400。
    if (name === '') {
      setStickerError('名字不能为空');
      return;
    }
    setStickerBusy({ id: item.id, action: 'save' });
    try {
      const saved = await renameSticker(target, item.id, name, stickerDraft(item).description.trim());
      setStickerItems((previous) => previous.map((entry) => (entry.id === saved.id ? saved : entry)));
      setStickerEdits((previous) => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      setStickerMessage('已保存：' + (saved.name === '' ? saved.id : saved.name));
    } catch (err) {
      setStickerError(describeStickerError(err));
    } finally {
      setStickerBusy(null);
    }
  }

  // 共享范围逐条切换：按钮给出目标状态，成功后用回包整条替换，不整表重拉。
  async function toggleStickerScope(item: StickerEntry): Promise<void> {
    if (stickerBusy !== null) return;
    const target = item.guildId === '' ? guildId.trim() : item.guildId;
    if (target === '') return;
    setStickerMessage('');
    setStickerError('');
    setStickerBusy({ id: item.id, action: 'scope' });
    try {
      const saved = await setStickerScope(target, item.id, !item.isGlobal);
      setStickerItems((previous) => previous.map((entry) => (entry.id === saved.id ? saved : entry)));
      setStickerMessage(
        '已改为' + (saved.isGlobal ? '所有服务器可用' : '仅本服可用') + '：' +
          (saved.name === '' ? saved.id : saved.name),
      );
    } catch (err) {
      setStickerError(describeStickerError(err));
    } finally {
      setStickerBusy(null);
    }
  }

  async function removeSticker(item: StickerEntry): Promise<void> {
    if (stickerBusy !== null) return;
    const target = item.guildId === '' ? guildId.trim() : item.guildId;
    if (target === '') return;
    const label = item.name === '' ? '这条表情' : '「' + item.name + '」';
    // 全局表情删掉会连累别的服务器，确认文案必须把这层说清。
    const warning = item.isGlobal
      ? '这条是所有服务器共用的，删掉后其它服务器也用不了了'
      : '删除后不能再恢复';
    if (!window.confirm('确定删除' + label + '？' + warning)) return;
    setStickerMessage('');
    setStickerError('');
    setStickerBusy({ id: item.id, action: 'delete' });
    try {
      await deleteSticker(target, item.id);
      setStickerItems((previous) => previous.filter((entry) => entry.id !== item.id));
      setStickerEdits((previous) => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      setStickerMessage('已删除' + label);
    } catch (err) {
      setStickerError(describeStickerError(err));
    } finally {
      setStickerBusy(null);
    }
  }

  function toggleStickerSelected(id: string): void {
    if (stickerBusy !== null) return;
    setStickerSelectedIds((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : previous.concat([id]),
    );
  }

  // 全选 = 选中当前列表里的所有表情；已经全选时再点一下清空。
  function toggleSelectAllStickers(): void {
    if (stickerBusy !== null) return;
    const selected = pickSelectedStickerIds(stickerItems, stickerSelectedIds);
    setStickerSelectedIds(selected.length === stickerItems.length ? [] : stickerItems.map((item) => item.id));
  }

  async function applyBulkStickerScope(isGlobal: boolean): Promise<void> {
    if (stickerBusy !== null) return;
    const target = guildId.trim();
    const ids = pickSelectedStickerIds(stickerItems, stickerSelectedIds);
    if (target === '' || ids.length === 0) return;
    setStickerMessage('');
    setStickerError('');
    setStickerBusy({ id: '', action: 'bulk-scope' });
    try {
      const result = await bulkSetStickerScope(target, ids, isGlobal);
      setStickerMessage(buildStickerBulkMessage(isGlobal ? 'global' : 'guild', result));
      setStickerSelectedIds([]);
      await loadStickers(target);
    } catch (err) {
      setStickerError(describeStickerError(err));
    } finally {
      setStickerBusy(null);
    }
  }

  async function removeSelectedStickers(): Promise<void> {
    if (stickerBusy !== null) return;
    const target = guildId.trim();
    const ids = pickSelectedStickerIds(stickerItems, stickerSelectedIds);
    if (target === '' || ids.length === 0) return;
    const keys = new Set(ids);
    const globalCount = stickerItems.filter((item) => keys.has(item.id) && item.isGlobal).length;
    // 全局表情是跨服务器共用的：选中里有它就必须先把这层后果说清。
    const warning =
      globalCount === 0
        ? '确定删除选中的 ' + String(ids.length) + ' 张表情？删除后不能再恢复'
        : '确定删除选中的 ' + String(ids.length) + ' 张表情？其中 ' + String(globalCount) +
          ' 张是全服可用，删掉后其它服务器也会失去它们';
    if (!window.confirm(warning)) return;
    setStickerMessage('');
    setStickerError('');
    setStickerBusy({ id: '', action: 'bulk-delete' });
    try {
      const result = await bulkDeleteStickers(target, ids);
      setStickerMessage(buildStickerBulkMessage('delete', result));
      setStickerSelectedIds([]);
      await loadStickers(target);
    } catch (err) {
      setStickerError(describeStickerError(err));
    } finally {
      setStickerBusy(null);
    }
  }

  function clearStickerImport(): void {
    setStickerImportText('');
    setStickerImportProgress('');
    setStickerImportSummary('');
    setStickerImportError('');
  }

  // 批量导入：前端自己按 STICKER_IMPORT_BATCH 分批，服务端一次只收 20 条、超出的直接丢。
  async function importStickerLinks(): Promise<void> {
    if (stickerImporting) return;
    const target = guildId.trim();
    if (target === '') return;
    setStickerImportProgress('');
    setStickerImportSummary('');
    setStickerImportError('');
    const urls = parseStickerUrlText(stickerImportText);
    if (urls.length === 0) {
      setStickerImportError('没识别到图片链接');
      return;
    }
    setStickerImporting(true);
    let sent = 0;
    let imported = 0;
    let skipped = 0;
    const reasons: string[] = [];
    let full = false;
    setStickerImportProgress('导入中：0 / ' + String(urls.length));
    try {
      for (let start = 0; start < urls.length; start += STICKER_IMPORT_BATCH) {
        const batch = urls.slice(start, start + STICKER_IMPORT_BATCH);
        const result = await importStickers(target, batch, stickerImportGlobal);
        imported += result.imported.length;
        skipped += result.skipped.length;
        for (const item of result.skipped) reasons.push(item.reason);
        sent += batch.length;
        setStickerImportProgress('导入中：' + String(sent) + ' / ' + String(urls.length));
        // 库满后服务端已经不再往下试，继续发只会白跑请求。
        if (result.full) {
          full = true;
          break;
        }
      }
    } catch (err) {
      // 失败即停：剩下的批次不再发，已成功的那部分照实进摘要。
      setStickerImportError(describeStickerImportError(err));
    } finally {
      setStickerImporting(false);
      setStickerImportProgress('');
      if (imported > 0 || skipped > 0 || full) {
        setStickerImportSummary(buildStickerImportSummary(imported, skipped, reasons, full));
      }
    }
    // 只有真的进了库才刷新列表：501 之类的失败不必再把列表打一次。
    if (imported > 0) await loadStickers(target);
  }

  // 本服表情一键入库：数量空着 / 非数字就当 200，越界由服务端夹到 1..1000。
  async function importGuildEmojis(): Promise<void> {
    if (stickerEmojiImporting) return;
    const target = guildId.trim();
    if (target === '') return;
    const raw = stickerEmojiLimit.trim();
    const parsed = raw === '' ? Number.NaN : Number(raw);
    const limit = Number.isFinite(parsed) ? Math.trunc(parsed) : 200;
    setStickerEmojiSummary('');
    setStickerEmojiError('');
    setStickerEmojiImporting(true);
    try {
      const result = await importServerEmojis(target, limit, stickerEmojiGlobal);
      setStickerEmojiSummary(
        buildStickerImportSummary(
          result.imported.length,
          result.skipped.length,
          result.skipped.map((item) => item.reason),
          result.full,
          result.remaining,
          result.total,
        ),
      );
      // 和批量导入同一口径：真的进了库才刷新，重复导入 / 501 不必再把列表打一次。
      if (result.imported.length > 0) await loadStickers(target);
    } catch (err) {
      setStickerEmojiError(describeStickerImportError(err));
    } finally {
      setStickerEmojiImporting(false);
    }
  }

  // 已有表情重新识图：早期用表情原名入库的那批，点一下让模型重新起名。
  // 一次只认 RECOGNIZE_BATCH 张，按 id 游标循环到底：整库一次跑完会顶到反代 100 秒上限（HTTP 524）。
  async function recognizeStickerNames(): Promise<void> {
    if (stickerRecognizing) return;
    const target = guildId.trim();
    if (target === '') return;
    setStickerRecognizeSummary('');
    setStickerRecognizeError('');
    setStickerRecognizing(true);
    let total = 0;
    let processed = 0;
    let renamed = 0;
    let kept = 0;
    let usedModel = false;
    try {
      let cursor = '';
      for (;;) {
        const result = await recognizeStickers(target, cursor, RECOGNIZE_BATCH);
        total = result.total;
        processed = Math.min(processed + result.processed, total);
        renamed += result.renamed;
        kept += result.kept;
        usedModel = usedModel || result.usedModel;
        if (total === 0) break;
        setStickerRecognizeSummary(
          '已处理 ' + String(processed) + '/' + String(total) + ' 张：' + String(renamed) +
            ' 张换了新名字，' + String(kept) + ' 张没动…',
        );
        // 服务端说没有下一批、游标没往前走、或被删剩下零张，都收工，别死循环。
        if (result.nextCursor === '' || result.nextCursor === cursor || result.processed === 0) break;
        cursor = result.nextCursor;
      }
      if (total === 0) {
        setStickerRecognizeSummary('库里还没有表情。');
      } else if (!usedModel) {
        setStickerRecognizeSummary(
          '没能从表情模型拿到名字（没配模型或这次调用失败），' + String(total) + ' 张都没动。',
        );
      } else {
        setStickerRecognizeSummary(
          '看了 ' + String(total) + ' 张：' + String(renamed) + ' 张换了新名字，' +
            String(kept) + ' 张没动。',
        );
      }
      // 只有真的改了名字才刷新列表。
      if (renamed > 0) await loadStickers(target);
    } catch (err) {
      // 半途断了也把已经改好的报出来，列表按实际改名情况刷新。
      setStickerRecognizeSummary(
        processed === 0
          ? ''
          : '已处理 ' + String(processed) + '/' + String(total) + ' 张，其中 ' + String(renamed) +
              ' 张换了新名字；剩下的可以再点一次重新识图。',
      );
      setStickerRecognizeError(describeStickerImportError(err));
      if (renamed > 0) await loadStickers(target);
    } finally {
      setStickerRecognizing(false);
    }
  }

  function currentGuideTarget(): { scope: Scope; scopeId: string } {
    return { scope: guideScope, scopeId: normalizeScopeId(guideScope, guideScopeId) };
  }

  async function loadGuides(): Promise<void> {
    try {
      const payload = await fetchReactionGuides();
      setGuideItems(payload.items);
      setGuideDefault(payload.default);
    } catch (err) {
      setGuideError(describeError(err));
    }
  }

  // 换层时把这一层已有的文案填回编辑框（没有配置就清空），免得上层的正文被误存到这一层。
  function fillGuideDraft(scope: Scope, scopeId: string): void {
    const existing = findGuide(guideItems, scope, scopeId);
    setGuidePrompt(existing === undefined ? '' : existing.prompt);
  }

  function selectGuideScope(next: Scope): void {
    setGuideScope(next);
    setGuideMessage('');
    setGuideError('');
    fillGuideDraft(next, guideScopeId);
  }

  function loadGuideItem(item: ReactionGuideItem): void {
    setGuideScope(item.scope);
    setGuideScopeId(item.scope === 'global' ? '' : item.scopeId);
    setGuidePrompt(item.prompt);
    setGuideMessage('已载入 ' + describeScopeTarget(item.scope, item.scopeId));
    setGuideError('');
  }

  // 只填进编辑框，不落库：默认文案要不要用由用户自己决定。
  function restoreGuideDefault(): void {
    setGuidePrompt(guideDefault);
    setGuideMessage('已填入内置默认文案，改完点「保存」才会生效');
    setGuideError('');
  }

  async function saveGuide(): Promise<void> {
    if (guideBusy !== '') return;
    setGuideMessage('');
    setGuideError('');
    const target = currentGuideTarget();
    // 本地先拦一遍（对齐后端 BAD_REQUEST / BAD_REACTION_GUIDE），提示能具体到原因。
    if (target.scope !== 'global' && target.scopeId === '') {
      setGuideError('guild / channel 层要填服务器或频道 ID');
      return;
    }
    // 后端 PUT 空串一律 400：留空回上层是「删除这一层」的语义。
    if (guidePrompt.trim() === '') {
      setGuideError('提示词不能为空：留空等于这一层没有配置，请点「删除这一层」落回上一层');
      return;
    }
    if (guidePrompt.length > REACTION_GUIDE_MAX_CHARS) {
      setGuideError('提示词不能超过 ' + String(REACTION_GUIDE_MAX_CHARS) + ' 字符');
      return;
    }
    setGuideBusy('save');
    try {
      const saved = await saveReactionGuide({ scope: target.scope, scopeId: target.scopeId, prompt: guidePrompt });
      setGuideMessage('已保存 ' + describeScopeTarget(saved.scope, saved.scopeId));
      await loadGuides();
    } catch (err) {
      setGuideError(describeGuideRejection(err));
    } finally {
      setGuideBusy('');
    }
  }

  async function removeGuide(target: { scope: Scope; scopeId: string }): Promise<void> {
    if (guideBusy !== '') return;
    const label = describeScopeTarget(target.scope, target.scopeId);
    if (!window.confirm('确定删除 ' + label + ' 的贴表情提示词？删除后这一层落回上一层')) return;
    setGuideMessage('');
    setGuideError('');
    setGuideBusy('delete');
    try {
      await deleteReactionGuide(target);
      setGuideMessage('已删除 ' + label + '（这一层落回上一层）');
      await loadGuides();
    } catch (err) {
      setGuideError(describeGuideRejection(err));
    } finally {
      setGuideBusy('');
    }
  }

  function currentBodyEmojiTarget(): { scope: Scope; scopeId: string } {
    return { scope: bodyScope, scopeId: normalizeScopeId(bodyScope, bodyScopeId) };
  }

  async function loadBodyEmojiGuides(): Promise<void> {
    try {
      const payload = await fetchBodyEmojiGuides();
      setBodyItems(payload.items);
      setBodySuggestion(payload.suggestion);
    } catch (err) {
      setBodyError(describeError(err));
    }
  }

  // 换层时把这一层已有的文案填回编辑框（没有配置就清空），免得上层的正文被误存到这一层。
  function fillBodyDraft(scope: Scope, scopeId: string): void {
    const existing = findBodyEmoji(bodyItems, scope, scopeId);
    setBodyPrompt(existing === undefined ? '' : existing.prompt);
  }

  function selectBodyScope(next: Scope): void {
    setBodyScope(next);
    setBodyMessage('');
    setBodyError('');
    fillBodyDraft(next, bodyScopeId);
  }

  function loadBodyItem(item: BodyEmojiGuideItem): void {
    setBodyScope(item.scope);
    setBodyScopeId(item.scope === 'global' ? '' : item.scopeId);
    setBodyPrompt(item.prompt);
    setBodyMessage('已载入 ' + describeScopeTarget(item.scope, item.scopeId));
    setBodyError('');
  }

  // 只填进编辑框，不落库：推荐文案要不要用由用户自己决定，点「保存」才生效。
  function applyBodySuggestion(): void {
    setBodyPrompt(bodySuggestion);
    setBodyMessage('已写入推荐文案（还没保存，点「保存」才生效）');
    setBodyError('');
  }

  async function saveBodyEmoji(): Promise<void> {
    if (bodyBusy !== '') return;
    setBodyMessage('');
    setBodyError('');
    const target = currentBodyEmojiTarget();
    // 本地先拦一遍（对齐后端 BAD_REQUEST / BAD_BODY_EMOJI_GUIDE），提示能具体到原因。
    if (target.scope !== 'global' && target.scopeId === '') {
      setBodyError('guild / channel 层要填服务器或频道 ID');
      return;
    }
    // 后端 PUT 空串一律 400：留空回上层是「删除这一层」的语义。
    if (bodyPrompt.trim() === '') {
      setBodyError('提示词不能为空：留空等于这一层没有配置，请点「删除这一层」落回上一层');
      return;
    }
    if (bodyPrompt.length > BODY_EMOJI_GUIDE_MAX_CHARS) {
      setBodyError('提示词不能超过 ' + String(BODY_EMOJI_GUIDE_MAX_CHARS) + ' 字符');
      return;
    }
    setBodyBusy('save');
    try {
      const saved = await saveBodyEmojiGuide({ scope: target.scope, scopeId: target.scopeId, prompt: bodyPrompt });
      setBodyMessage('已保存 ' + describeScopeTarget(saved.scope, saved.scopeId));
      await loadBodyEmojiGuides();
    } catch (err) {
      setBodyError(describeBodyEmojiRejection(err));
    } finally {
      setBodyBusy('');
    }
  }

  async function removeBodyEmoji(target: { scope: Scope; scopeId: string }): Promise<void> {
    if (bodyBusy !== '') return;
    const label = describeScopeTarget(target.scope, target.scopeId);
    if (!window.confirm('确定删除 ' + label + ' 的正文表情提示词？删除后这一层落回上一层')) return;
    setBodyMessage('');
    setBodyError('');
    setBodyBusy('delete');
    try {
      await deleteBodyEmojiGuide(target);
      setBodyMessage('已删除 ' + label + '（这一层落回上一层）');
      await loadBodyEmojiGuides();
    } catch (err) {
      setBodyError(describeBodyEmojiRejection(err));
    } finally {
      setBodyBusy('');
    }
  }

  function currentTemplateTarget(): { scope: Scope; scopeId: string } {
    return { scope: templateScope, scopeId: normalizeScopeId(templateScope, templateScopeId) };
  }

  async function loadTemplates(): Promise<void> {
    try {
      const payload = await fetchReactionTemplates();
      setTemplateItems(payload.items);
      setTemplateDefault(payload.default);
      setTemplateVars(payload.vars);
    } catch (err) {
      setTemplateError(describeError(err));
    }
  }

  // 换层时把这一层已有的模板填回编辑框（没有配置就清空），免得上层的正文被误存到这一层。
  function fillTemplateDraft(scope: Scope, scopeId: string): void {
    const existing = findTemplate(templateItems, scope, scopeId);
    setTemplateDraft(existing === undefined ? '' : existing.template);
  }

  function selectTemplateScope(next: Scope): void {
    setTemplateScope(next);
    setTemplateMessage('');
    setTemplateError('');
    fillTemplateDraft(next, templateScopeId);
  }

  function loadTemplateItem(item: ReactionTemplateItem): void {
    setTemplateScope(item.scope);
    setTemplateScopeId(item.scope === 'global' ? '' : item.scopeId);
    setTemplateDraft(item.template);
    setTemplateMessage('已载入 ' + describeScopeTarget(item.scope, item.scopeId));
    setTemplateError('');
  }

  // 只填进编辑框，不落库：默认模板要不要用由用户自己决定，保存一次才生效。
  function restoreTemplateDefault(): void {
    setTemplateDraft(templateDefault);
    setTemplateMessage('已填入内置默认模板，改完点「保存这一层」才会生效');
    setTemplateError('');
  }

  async function saveTemplate(): Promise<void> {
    if (templateBusy !== '') return;
    setTemplateMessage('');
    setTemplateError('');
    const target = currentTemplateTarget();
    // 本地先拦一遍（对齐后端 BAD_REQUEST / BAD_REACTION_TEMPLATE / UNKNOWN_TEMPLATE_VAR），提示能具体到原因。
    if (target.scope !== 'global' && target.scopeId === '') {
      setTemplateError('guild / channel 层要填服务器或频道 ID');
      return;
    }
    // 后端 PUT 空串一律 400：留空回上层是「删除这一层」的语义。
    if (templateDraft.trim() === '') {
      setTemplateError('模板不能为空：留空等于这一层没有配置，请点「删除这一层」落回上一层');
      return;
    }
    if (templateDraft.length > REACTION_TEMPLATE_MAX_CHARS) {
      setTemplateError('模板不能超过 ' + String(REACTION_TEMPLATE_MAX_CHARS) + ' 字符');
      return;
    }
    const written = listTemplateVars(templateDraft);
    const unknown = written.filter((name) => !templateVars.includes(name));
    if (unknown.length > 0) {
      setTemplateError(
        '模板里有不支持的占位符：' +
          unknown.map(describeTemplateVar).join('、') +
          '。可用的占位符只有 ' +
          templateVars.map(describeTemplateVar).join(' '),
      );
      return;
    }
    // 后端还要求至少有一个已知占位符：一个都没有就没有素材可插，先在前端说清楚。
    if (written.length === 0) {
      setTemplateError(
        '模板里至少要留一个占位符，否则没有任何素材会插进来。可用的是 ' +
          templateVars.map(describeTemplateVar).join(' '),
      );
      return;
    }
    setTemplateBusy('save');
    try {
      const saved = await saveReactionTemplate({
        scope: target.scope,
        scopeId: target.scopeId,
        template: templateDraft,
      });
      setTemplateMessage('已保存 ' + describeScopeTarget(saved.scope, saved.scopeId));
      await loadTemplates();
    } catch (err) {
      setTemplateError(describeTemplateRejection(err));
    } finally {
      setTemplateBusy('');
    }
  }

  async function removeTemplate(target: { scope: Scope; scopeId: string }): Promise<void> {
    if (templateBusy !== '') return;
    const label = describeScopeTarget(target.scope, target.scopeId);
    if (!window.confirm('确定删除 ' + label + ' 的表情素材模板？删除后这一层落回上一层')) return;
    setTemplateMessage('');
    setTemplateError('');
    setTemplateBusy('delete');
    try {
      await deleteReactionTemplate(target);
      setTemplateMessage('已删除 ' + label + '（这一层落回上一层）');
      // 删掉的正是编辑中的那一层时，把编辑框也清掉，免得看起来还配着。
      if (target.scope === templateScope && target.scopeId === normalizeScopeId(templateScope, templateScopeId)) {
        setTemplateDraft('');
      }
      await loadTemplates();
    } catch (err) {
      setTemplateError(describeTemplateRejection(err));
    } finally {
      setTemplateBusy('');
    }
  }

  const emojiDisabled = emojiBusy !== '' || guildId.trim() === '';
  // 别名按钮多一条：没选目标表情时后端一定 400（§24.6 BAD_EMOJI），干脆先禁用。
  const aliasDisabled = aliasBusy !== '' || guildId.trim() === '' || aliasDraft.trim() === '' || targetEmojiId === '';
  // guild / channel 层没填 ID 时后端一定 400（BAD_REQUEST），干脆先禁用；保存另外要求正文非空。
  const guideTargetDisabled = guideBusy !== '' || (guideScope !== 'global' && guideScopeId.trim() === '');
  const guideSaveDisabled = guideTargetDisabled || guidePrompt.trim() === '';
  // 正文表情卡片同样：guild / channel 层没填 ID 后端一定 400，保存另外要求正文非空。
  const bodyTargetDisabled = bodyBusy !== '' || (bodyScope !== 'global' && bodyScopeId.trim() === '');
  const bodySaveDisabled = bodyTargetDisabled || bodyPrompt.trim() === '';
  // 模板卡片同理：guild / channel 层没填 ID 后端一定 400，保存另外要求正文非空。
  const templateTargetDisabled =
    templateBusy !== '' || (templateScope !== 'global' && templateScopeId.trim() === '');
  const templateSaveDisabled = templateTargetDisabled || templateDraft.trim() === '';
  // 批量工具条只认当前列表：选中集合渲染时按现有 id 筛一遍，换服 / 单条删除后计数不会虚高。
  const selectedStickerIds = pickSelectedStickerIds(stickerItems, stickerSelectedIds);
  const stickerSelectedSet = new Set(selectedStickerIds);
  const allStickersSelected = stickerItems.length > 0 && selectedStickerIds.length === stickerItems.length;
  const stickerBulkDisabled = stickerBusy !== null || selectedStickerIds.length === 0;

  return (
    <div className="page reaction">
      <form
        className="card"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>表情</h2>
        <p className="hint">
          每轮回复后会单独问一次这个模型要不要贴表情；不启用就只用主模型自己的表情指令
        </p>
        <label className="row checkbox">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>启用表情模型（每轮回复后多一次调用）</span>
        </label>
        <label className="field">
          <span>供应商</span>
          <select value={provider} onChange={(event) => setProvider(event.target.value as ProviderId)}>
            {PROVIDER_IDS.map((item) => (
              <option key={item} value={item}>
                {PROVIDER_LABELS[item]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>模型名（供应商原始名称，不做别名映射）</span>
          <input
            type="text"
            value={model}
            placeholder="例如 gpt-4o-mini"
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
        <p className="hint">该供应商下没有可用密钥时这轮不贴表情，也不会影响正文与摘要。</p>
        {message === '' ? null : <p className="ok">{message}</p>}
        {error === '' ? null : <p className="error">{error}</p>}
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </form>

      <section className="card">
        <h2>贴表情提示词</h2>
        <p className="hint">
          主模型的【表情】引导与兜底的表情模型共用这一份文案；优先级 channel &gt; guild &gt; global，命中哪层用哪层的整份文案。
        </p>
        <p className="hint">
          某一层留空或删除 = 这一层没有配置 → 用上一层 → 三层都没有就用内置默认。「给大家贴」写
          @all / @everyone / @大家 / @所有人 / @全员 / @*；一行一个 <code>{'[[react:…]]'}</code>，不贴表情就输出 NONE。
        </p>
        <ScopeField
          scope={guideScope}
          scopeId={guideScopeId}
          onScopeChange={selectGuideScope}
          onScopeIdChange={setGuideScopeId}
        />
        <label className="field">
          <span>
            提示词正文（{String(guidePrompt.length)} / {String(REACTION_GUIDE_MAX_CHARS)} 字符）
          </span>
          <textarea
            rows={14}
            value={guidePrompt}
            placeholder={guideDefault === '' ? '还没有取到内置默认文案' : guideDefault}
            onChange={(event) => setGuidePrompt(event.target.value)}
          />
        </label>
        {guideMessage === '' ? null : <p className="ok">{guideMessage}</p>}
        {guideError === '' ? null : <p className="error">{guideError}</p>}
        <div className="actions">
          <button type="button" className="primary" disabled={guideSaveDisabled} onClick={() => void saveGuide()}>
            {guideBusy === 'save' ? '保存中…' : '保存'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={guideTargetDisabled}
            onClick={() => void removeGuide(currentGuideTarget())}
          >
            {guideBusy === 'delete' ? '删除中…' : '删除这一层'}
          </button>
          <button type="button" className="ghost" disabled={guideDefault === ''} onClick={restoreGuideDefault}>
            恢复默认文案
          </button>
        </div>
        <h2>已配置的层</h2>
        {guideItems.length === 0 ? (
          <p className="hint">三层都还没有配置，现在用的是内置默认文案。</p>
        ) : (
          <ul className="emoji-list guide-list">
            {guideItems.map((item) => (
              <li key={scopeKey(item.scope, item.scopeId)}>
                <span className="guide-scope">{describeScopeTarget(item.scope, item.scopeId)}</span>
                <span className="guide-count">{String(item.prompt.length)} 字符</span>
                <div className="guide-actions">
                  <button
                    type="button"
                    className="ghost small"
                    disabled={guideBusy !== ''}
                    onClick={() => loadGuideItem(item)}
                  >
                    载入
                  </button>
                  <button
                    type="button"
                    className="danger small"
                    disabled={guideBusy !== ''}
                    onClick={() => void removeGuide({ scope: item.scope, scopeId: item.scopeId })}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>正文表情</h2>
        <p className="hint">
          这一段管正文里夹不夹 :名字:，清单由服务器的自定义表情自动带出；优先级 channel &gt; guild &gt; global，命中哪层用哪层的整份文案。
        </p>
        <p className="hint">
          某一层没配或已删除 = 这一层没有配置 → 用上一层 → 三层都没有 = 关：正文里不夹 :名字:，正文提示词与现在逐字相同。
        </p>
        <ScopeField
          scope={bodyScope}
          scopeId={bodyScopeId}
          onScopeChange={selectBodyScope}
          onScopeIdChange={setBodyScopeId}
        />
        <label className="field">
          <span>
            提示词正文（{String(bodyPrompt.length)} / {String(BODY_EMOJI_GUIDE_MAX_CHARS)} 字符）
          </span>
          <textarea
            rows={14}
            value={bodyPrompt}
            placeholder="三层都不配 = 关：正文里不夹 :名字:"
            onChange={(event) => setBodyPrompt(event.target.value)}
          />
        </label>
        {bodyMessage === '' ? null : <p className="ok">{bodyMessage}</p>}
        {bodyError === '' ? null : <p className="error">{bodyError}</p>}
        <div className="actions">
          <button type="button" className="primary" disabled={bodySaveDisabled} onClick={() => void saveBodyEmoji()}>
            {bodyBusy === 'save' ? '保存中…' : '保存'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={bodyTargetDisabled}
            onClick={() => void removeBodyEmoji(currentBodyEmojiTarget())}
          >
            {bodyBusy === 'delete' ? '删除中…' : '删除这一层'}
          </button>
          <button type="button" className="ghost" disabled={bodySuggestion === ''} onClick={applyBodySuggestion}>
            写入推荐文案
          </button>
        </div>
        <h2>已配置的层</h2>
        {bodyItems.length === 0 ? (
          <p className="hint">三层都还没有配置 = 现在是关：正文里不夹 :名字:。</p>
        ) : (
          <ul className="emoji-list guide-list">
            {bodyItems.map((item) => (
              <li key={scopeKey(item.scope, item.scopeId)}>
                <span className="guide-scope">{describeScopeTarget(item.scope, item.scopeId)}</span>
                <span className="guide-count">{String(item.prompt.length)} 字符</span>
                <div className="guide-actions">
                  <button
                    type="button"
                    className="ghost small"
                    disabled={bodyBusy !== ''}
                    onClick={() => loadBodyItem(item)}
                  >
                    载入
                  </button>
                  <button
                    type="button"
                    className="danger small"
                    disabled={bodyBusy !== ''}
                    onClick={() => void removeBodyEmoji({ scope: item.scope, scopeId: item.scopeId })}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>表情素材模板</h2>
        <p className="hint">
          贴表情时喂给模型的素材模板；优先级 channel &gt; guild &gt; global，命中哪层就用哪层的整份模板，三层都没有就用内置默认。
        </p>
        <p className="hint">
          模板里写哪些占位符就展开哪几段，删掉某个占位符 = 那一段整段不出现（哪一段都可以删）；
          这里留空 = 这一层没有配置，用「删除这一层」落回上一层。
        </p>
        <ScopeField
          scope={templateScope}
          scopeId={templateScopeId}
          onScopeChange={selectTemplateScope}
          onScopeIdChange={setTemplateScopeId}
        />
        <label className="field">
          <span>
            模板正文（{String(templateDraft.length)} / {String(REACTION_TEMPLATE_MAX_CHARS)} 字符）
          </span>
          <textarea
            rows={14}
            value={templateDraft}
            placeholder={templateDefault === '' ? '还没有取到内置默认模板' : templateDefault}
            onChange={(event) => setTemplateDraft(event.target.value)}
          />
        </label>
        <ul className="template-hint-list">
          {templateVars.map((name) => (
            <li key={name}>
              <code>{describeTemplateVar(name)}</code>
              {templateVarHint(name)}
            </li>
          ))}
        </ul>
        {templateMessage === '' ? null : <p className="ok">{templateMessage}</p>}
        {templateError === '' ? null : <p className="error">{templateError}</p>}
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={templateSaveDisabled}
            onClick={() => void saveTemplate()}
          >
            {templateBusy === 'save' ? '保存中…' : '保存这一层'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={templateTargetDisabled}
            onClick={() => void removeTemplate(currentTemplateTarget())}
          >
            {templateBusy === 'delete' ? '删除中…' : '删除这一层'}
          </button>
          <button type="button" className="ghost" disabled={templateDefault === ''} onClick={restoreTemplateDefault}>
            恢复默认
          </button>
        </div>
        <h2>已配置的层</h2>
        {templateItems.length === 0 ? (
          <p className="hint">三层都还没有配置，现在用的是内置默认模板。</p>
        ) : (
          <ul className="emoji-list template-list">
            {templateItems.map((item) => (
              <li key={scopeKey(item.scope, item.scopeId)}>
                <span className="template-scope">{describeScopeTarget(item.scope, item.scopeId)}</span>
                <span className="template-time">
                  {String(listTemplateVars(item.template).length)} 个占位符 · 更新于{' '}
                  {formatUpdatedAt(item.updatedAt)}
                </span>
                <div className="template-actions">
                  <button
                    type="button"
                    className="ghost small"
                    disabled={templateBusy !== ''}
                    onClick={() => loadTemplateItem(item)}
                  >
                    载入
                  </button>
                  <button
                    type="button"
                    className="danger small"
                    disabled={templateBusy !== ''}
                    onClick={() => void removeTemplate({ scope: item.scope, scopeId: item.scopeId })}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>认表情（让模型看表情图，生成中文描述）</h2>
        <p className="hint">
          填服务器 ID 后认新表情：只处理还没有描述的自定义表情；全部重认会覆盖已有描述
        </p>
        <label className="field">
          <span>服务器 ID</span>
          <input
            type="text"
            value={guildId}
            placeholder="例如 1234567890123456789"
            onChange={(event) => updateGuildId(event.target.value)}
          />
        </label>
        {emojiMessage === '' ? null : <p className="ok">{emojiMessage}</p>}
        {emojiError === '' ? null : <p className="error">{emojiError}</p>}
        <div className="actions">
          <button type="button" className="primary" disabled={emojiDisabled} onClick={() => void describe(false)}>
            {emojiBusy === 'new' ? '认图中…' : '认新表情'}
          </button>
          <button type="button" className="ghost" disabled={emojiDisabled} onClick={() => void describe(true)}>
            {emojiBusy === 'all' ? '重认中…' : '全部重认'}
          </button>
        </div>
        {emojiItems.length === 0 ? null : (
          <>
            <ul className="emoji-list">
              {emojiItems.slice(0, EMOJI_PREVIEW_LIMIT).map((item) => (
                <li key={item.emojiId}>
                  <span className="emoji-head">
                    {item.name}({item.emojiId}) →
                  </span>{' '}
                  {item.description}
                </li>
              ))}
            </ul>
            {emojiItems.length > EMOJI_PREVIEW_LIMIT ? (
              <p className="hint">还有 {String(emojiItems.length - EMOJI_PREVIEW_LIMIT)} 条</p>
            ) : null}
          </>
        )}
      </section>

      <section className="card">
        <h2>表情别名（管理员手工配）</h2>
        <p className="hint">
          配了别名之后，模型看到 <code>:laugh:</code> 也知道它叫「奶龙」，你直接让它贴奶龙就行。
        </p>
        <div className="row alias">
          <label className="field">
            <span>别名</span>
            <input
              type="text"
              value={aliasDraft}
              placeholder="例如：奶龙"
              onChange={(event) => setAliasDraft(event.target.value)}
            />
          </label>
          <label className="field">
            <span>目标表情</span>
            <select value={targetEmojiId} onChange={(event) => setTargetEmojiId(event.target.value)}>
              <option value="">
                {liveEmojis.length === 0
                  ? guildId.trim() === ''
                    ? '先填服务器 ID，再从这里选表情'
                    : '该服务器没有自定义表情'
                  : '选择表情'}
              </option>
              {liveEmojis.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.id})
                </option>
              ))}
            </select>
          </label>
          <div className="actions">
            <button type="button" className="primary" disabled={aliasDisabled} onClick={() => void addAlias()}>
              {aliasBusy === 'add' ? '添加中…' : '添加'}
            </button>
          </div>
        </div>
        {aliasMessage === '' ? null : <p className="ok">{aliasMessage}</p>}
        {aliasError === '' ? null : <p className="error">{aliasError}</p>}
        {aliasItems.length === 0 ? (
          <p className="hint">
            {guildId.trim() === '' ? '填上面的服务器 ID 后会列出已配的别名' : '这个服务器还没有配别名'}
          </p>
        ) : (
          <ul className="emoji-list alias-list">
            {aliasItems.map((item) => (
              <li key={item.alias}>
                <span className="alias-name">{item.alias} →</span>
                <span className="emoji-head">
                  {item.emojiName} ({item.emojiId})
                </span>
                <button
                  type="button"
                  className="danger small"
                  disabled={aliasBusy !== ''}
                  onClick={() => void removeAlias(item.alias)}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>表情库</h2>
        <p className="hint">
          机器人自己抓到的表情图（附件 / 贴图 / 表情 / 链接），按上面「认表情」里填的服务器 ID
          列出；名字和备注逐条改完点「保存」，图片本身不在这里换。
        </p>
        <div className="card">
          <h3>批量导入</h3>
          <label className="field">
            <span>图片链接</span>
            <textarea
              rows={6}
              value={stickerImportText}
              placeholder="一行一个图片链接，一次最多 20 条，前端会自动分批"
              onChange={(event) => setStickerImportText(event.target.value)}
            />
          </label>
          <label className="row checkbox">
            <input
              type="checkbox"
              checked={stickerImportGlobal}
              onChange={(event) => setStickerImportGlobal(event.target.checked)}
            />
            <span>所有服务器可用（勾选后这些表情在任何服务器都能贴）</span>
          </label>
          {stickerImportProgress === '' ? null : <p className="hint">{stickerImportProgress}</p>}
          {stickerImportSummary === '' ? null : <p className="ok">{stickerImportSummary}</p>}
          {stickerImportError === '' ? null : <p className="error">{stickerImportError}</p>}
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={stickerImporting || guildId.trim() === ''}
              onClick={() => void importStickerLinks()}
            >
              {stickerImporting ? '导入中…' : '批量导入'}
            </button>
            <button type="button" className="ghost" disabled={stickerImporting} onClick={clearStickerImport}>
              清空
            </button>
          </div>
        </div>
        <div className="card">
          <h3>导入本服表情</h3>
          <p className="hint">
            把机器人已在的服务器里的自定义表情一次搬进表情库：只能读 bot 已经在的服务器，名字交给识图模型起（没配模型或认不出来就用表情名），张数越多越慢。
          </p>
          <label className="field">
            <span>导入数量上限</span>
            <input
              type="number"
              min={1}
              max={1000}
              value={stickerEmojiLimit}
              onChange={(event) => setStickerEmojiLimit(event.target.value)}
            />
          </label>
          <label className="row checkbox">
            <input
              type="checkbox"
              checked={stickerEmojiGlobal}
              onChange={(event) => setStickerEmojiGlobal(event.target.checked)}
            />
            <span>所有服务器可用（勾选后这些表情在任何服务器都能贴）</span>
          </label>
          {stickerEmojiSummary === '' ? null : <p className="ok">{stickerEmojiSummary}</p>}
          {stickerEmojiError === '' ? null : <p className="error">{stickerEmojiError}</p>}
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={stickerEmojiImporting || guildId.trim() === ''}
              onClick={() => void importGuildEmojis()}
            >
              {stickerEmojiImporting ? '导入中…' : '导入'}
            </button>
          </div>
        </div>
        <div className="card">
          <h3>重新识图命名</h3>
          <p className="hint">
            给库里已有的表情重新认一遍名字：默认名字全是表情原名，多半是导入时没配表情模型。只改名字，备注和来源不动；一次认 6 张，页面会一批一批往下跑并显示进度，上百张要等一会儿。
          </p>
          {stickerRecognizeSummary === '' ? null : <p className="ok">{stickerRecognizeSummary}</p>}
          {stickerRecognizeError === '' ? null : <p className="error">{stickerRecognizeError}</p>}
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={stickerRecognizing || guildId.trim() === ''}
              onClick={() => void recognizeStickerNames()}
            >
              {stickerRecognizing ? '认图中…' : '重新识图'}
            </button>
          </div>
        </div>
        {stickerMessage === '' ? null : <p className="ok">{stickerMessage}</p>}
        {stickerError === '' ? null : <p className="error">{stickerError}</p>}
        {stickerItems.length === 0 ? null : (
          <div className="actions">
            <label className="row checkbox">
              <input
                type="checkbox"
                checked={allStickersSelected}
                disabled={stickerBusy !== null}
                onChange={toggleSelectAllStickers}
              />
              <span>全选</span>
            </label>
            <span className="hint">已选 {String(selectedStickerIds.length)} 张</span>
            <button
              type="button"
              className="primary small"
              disabled={stickerBulkDisabled}
              onClick={() => void applyBulkStickerScope(true)}
            >
              {stickerBusy !== null && stickerBusy.action === 'bulk-scope' ? '处理中…' : '设为全服可用'}
            </button>
            <button
              type="button"
              className="ghost small"
              disabled={stickerBulkDisabled}
              onClick={() => void applyBulkStickerScope(false)}
            >
              设为仅本服
            </button>
            <button
              type="button"
              className="danger small"
              disabled={stickerBulkDisabled}
              onClick={() => void removeSelectedStickers()}
            >
              {stickerBusy !== null && stickerBusy.action === 'bulk-delete' ? '删除中…' : '删除选中'}
            </button>
          </div>
        )}
        {stickerItems.length === 0 ? (
          stickerError === '' ? (
            <p className="hint">
              {guildId.trim() === ''
                ? '先在上面填服务器 ID，这里会列出这个服务器抓到的表情'
                : '库里还没有表情。回复一条带图/贴图/表情的消息，@我说「抓表情」就行。'}
            </p>
          ) : null
        ) : (
          <ul className="emoji-list">
            {stickerItems.map((item) => {
              const draft = stickerDraft(item);
              const pending = stickerBusy !== null && stickerBusy.id === item.id ? stickerBusy.action : '';
              return (
                <li key={item.id}>
                  <div className="row">
                    <label className="row checkbox">
                      <input
                        type="checkbox"
                        aria-label="选中这张表情"
                        checked={stickerSelectedSet.has(item.id)}
                        disabled={stickerBusy !== null}
                        onChange={() => toggleStickerSelected(item.id)}
                      />
                    </label>
                    <img
                      src={stickerFileUrl(item.guildId === '' ? guildId.trim() : item.guildId, item.id)}
                      alt=""
                      width={56}
                      height={56}
                    />
                    <label className="field">
                      <span>名字（最多 40 字）</span>
                      <input
                        type="text"
                        maxLength={40}
                        value={draft.name}
                        placeholder="未命名"
                        onChange={(event) => updateStickerDraft(item, { name: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>备注（最多 100 字）</span>
                      <input
                        type="text"
                        maxLength={100}
                        value={draft.description}
                        placeholder="例如：震惊的猫"
                        onChange={(event) => updateStickerDraft(item, { description: event.target.value })}
                      />
                    </label>
                    <div className="actions">
                      <button
                        type="button"
                        className="primary small"
                        disabled={stickerBusy !== null}
                        onClick={() => void saveSticker(item)}
                      >
                        {pending === 'save' ? '保存中…' : '保存'}
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={stickerBusy !== null}
                        onClick={() => void toggleStickerScope(item)}
                      >
                        {pending === 'scope'
                          ? '切换中…'
                          : item.isGlobal
                            ? '改为仅本服'
                            : '改为全服可用'}
                      </button>
                      <button
                        type="button"
                        className="danger small"
                        disabled={stickerBusy !== null}
                        onClick={() => void removeSticker(item)}
                      >
                        {pending === 'delete' ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </div>
                  <p className="hint">
                    <span className={item.isGlobal ? 'badge ok-badge' : 'badge'}>
                      {item.isGlobal ? '全局' : '仅本服'}
                    </span>{' '}
                    {STICKER_SOURCE_LABELS[item.sourceKind]} · {formatStickerBytes(item.bytes)} · 抓于{' '}
                    {formatUpdatedAt(item.createdAt)} · 被贴过 {String(item.sentCount)} 次 · 抓取人：
                    {item.createdBy === '' ? '未知' : item.createdBy}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

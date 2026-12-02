/**
 * §105 / §110 表情库的仓储：SQL 全在这里，业务编排在 src/node/stickers/service.ts。
 * 双运行时共用（Node 走 SQLite、Workers 走 D1），所以只依赖 SqlDatabase。
 *
 * 约束：
 *   1. 列表查询绝不带 data 列：一行几十 KB 的 base64 拉进后台列表会白花流量；
 *   2. 去重靠 sticker_library_digest_idx(guild_id, sha256) 的唯一索引，插之前先查一次，
 *      并发下撞索引当作「已经有了」处理；全局行另有一条 (sha256) WHERE is_global = 1 的局部索引；
 *   3. sent_count 只在真的贴出去之后 +1，后台改名/预览不算使用；
 *   4. 可见性统一是「guild_id = ? OR is_global = 1」：全局表情在每台服都能查、能贴、能改、能删
 *      （§110 的访谈结论），额度只按 guild_id 算。
 */
import type { SqlDatabase } from '../../core/db/sql';
import { STICKER_SOURCE_KINDS } from '../../core/stickers/types';
import type { StickerEntry, StickerInput, StickerSourceKind } from '../../core/stickers/types';

interface StickerRow {
  id: string;
  guild_id: string;
  is_global: number | null;
  name: string;
  description: string | null;
  source_kind: string;
  source_url: string | null;
  media_type: string;
  bytes: number;
  sha256: string;
  created_by: string | null;
  created_at: string;
  sent_count: number;
}

interface StickerDataRow extends StickerRow {
  data: string;
}

/** 列表与工具描述共用的列清单：不含 data */
const STICKER_COLUMNS =
  'id, guild_id, is_global, name, description, source_kind, source_url, media_type, bytes, sha256, created_by, created_at, sent_count';

/** 这个服务器能看见哪些行：自己的，加上所有人共用的 */
const VISIBLE = '(guild_id = ? OR is_global = 1)';

function sourceKindOf(value: string): StickerSourceKind {
  return STICKER_SOURCE_KINDS.find((kind) => kind === value) ?? 'attachment';
}

function toEntry(row: StickerRow): StickerEntry {
  return {
    id: row.id,
    guildId: row.guild_id,
    isGlobal: Number(row.is_global ?? 0) === 1,
    name: row.name,
    description: row.description ?? '',
    sourceKind: sourceKindOf(row.source_kind),
    sourceUrl: row.source_url ?? '',
    mediaType: row.media_type,
    bytes: Number(row.bytes ?? 0),
    sha256: row.sha256,
    createdBy: row.created_by ?? '',
    createdAt: row.created_at,
    sentCount: Number(row.sent_count ?? 0),
  };
}

export class StickerStore {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.#db = db;
  }

  /** 后台列表：自己的 + 所有服务器共用的，按入库时间倒序 */
  async list(guildId: string): Promise<StickerEntry[]> {
    const result = await this.#db
      .prepare(
        'SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE ' + VISIBLE + ' ORDER BY created_at DESC, name ASC',
      )
      .bind(guildId)
      .all<StickerRow>();
    return result.results.map(toEntry);
  }

  /**
   * 重新识图的游标分页：按 id 升序（改名不会改变顺序，界面一次只跑一小批）。
   * 只认这个服务器自己名下的行：全局面板上的图归原服务器管，别人在不该顺手改掉它的名字。
   */
  async listForRename(guildId: string, afterId: string, limit: number): Promise<StickerEntry[]> {
    const result = await this.#db
      .prepare(
        'SELECT ' +
          STICKER_COLUMNS +
          ' FROM sticker_library WHERE guild_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      )
      .bind(guildId, afterId, limit)
      .all<StickerRow>();
    return result.results.map(toEntry);
  }

  /** 额度：只算这个服务器自己名下的行（全局行依旧占用原服务器的名额） */
  async count(guildId: string): Promise<number> {
    const row = await this.#db
      .prepare('SELECT COUNT(*) AS total FROM sticker_library WHERE guild_id = ?')
      .bind(guildId)
      .first<{ total: number | string }>();
    return Number(row?.total ?? 0);
  }

  /** 判重也按可见性算：这台服已经能贴同一张图了，就不要再存一份本地的 */
  async findByDigest(guildId: string, sha256: string): Promise<StickerEntry | null> {
    const row = await this.#db
      .prepare(
        'SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE sha256 = ? AND ' + VISIBLE + ' ORDER BY is_global ASC',
      )
      .bind(sha256, guildId)
      .first<StickerRow>();
    return row === null ? null : toEntry(row);
  }

  /** 用来避重名：可见范围内同名就算撞，本服的排在前面（is_global 为 0 更小） */
  async findByName(guildId: string, name: string): Promise<StickerEntry | null> {
    const row = await this.#db
      .prepare(
        'SELECT ' +
          STICKER_COLUMNS +
          ' FROM sticker_library WHERE name = ? AND ' +
          VISIBLE +
          ' ORDER BY is_global ASC, created_at DESC',
      )
      .bind(name, guildId)
      .first<StickerRow>();
    return row === null ? null : toEntry(row);
  }

  /** 先精确名字，再名字包含，最后 id 前缀；模型给的名字常常多一个字少一个字 */
  async search(guildId: string, query: string): Promise<StickerEntry[]> {
    const exact = await this.findByName(guildId, query);
    if (exact !== null) return [exact];
    const like = '%' + query + '%';
    const result = await this.#db
      .prepare(
        'SELECT ' +
          STICKER_COLUMNS +
          ' FROM sticker_library WHERE name LIKE ? AND ' +
          VISIBLE +
          ' ORDER BY is_global ASC, created_at DESC',
      )
      .bind(like, guildId)
      .all<StickerRow>();
    if (result.results.length > 0) return result.results.map(toEntry);
    const byId = await this.#db
      .prepare(
        'SELECT ' +
          STICKER_COLUMNS +
          ' FROM sticker_library WHERE id LIKE ? AND ' +
          VISIBLE +
          ' ORDER BY is_global ASC, created_at DESC',
      )
      .bind(query + '%', guildId)
      .all<StickerRow>();
    return byId.results.map(toEntry);
  }

  /** 取原图：全局表情在别的服也要能贴出来 */
  async findData(guildId: string, id: string): Promise<{ entry: StickerEntry; data: string } | null> {
    const row = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ', data FROM sticker_library WHERE id = ? AND ' + VISIBLE)
      .bind(id, guildId)
      .first<StickerDataRow>();
    return row === null ? null : { entry: toEntry(row), data: row.data };
  }

  async insert(entry: StickerEntry, data: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO sticker_library
           (id, guild_id, is_global, name, description, source_kind, source_url, media_type, bytes, sha256, data, created_by, created_at, sent_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.id,
        entry.guildId,
        entry.isGlobal ? 1 : 0,
        entry.name,
        entry.description,
        entry.sourceKind,
        entry.sourceUrl,
        entry.mediaType,
        entry.bytes,
        entry.sha256,
        data,
        entry.createdBy,
        entry.createdAt,
        entry.sentCount,
      )
      .run();
  }

  async rename(guildId: string, id: string, input: StickerInput): Promise<StickerEntry | null> {
    const existing = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE id = ? AND ' + VISIBLE)
      .bind(id, guildId)
      .first<StickerRow>();
    if (existing === null) return null;
    await this.#db
      .prepare('UPDATE sticker_library SET name = ?, description = ? WHERE id = ?')
      .bind(input.name, input.description ?? '', id)
      .run();
    return toEntry({ ...existing, name: input.name, description: input.description ?? '' });
  }

  async remove(guildId: string, id: string): Promise<boolean> {
    const existing = await this.#db
      .prepare('SELECT id FROM sticker_library WHERE id = ? AND ' + VISIBLE)
      .bind(id, guildId)
      .first<{ id: string }>();
    if (existing === null) return false;
    await this.#db.prepare('DELETE FROM sticker_library WHERE id = ?').bind(id).run();
    return true;
  }

  /** 改共享范围：全局的可以收回本服，本服的可以放给所有服 */
  async setGlobal(guildId: string, id: string, isGlobal: boolean): Promise<StickerEntry | null> {
    const existing = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE id = ? AND ' + VISIBLE)
      .bind(id, guildId)
      .first<StickerRow>();
    if (existing === null) return null;
    await this.#db
      .prepare('UPDATE sticker_library SET is_global = ? WHERE id = ?')
      .bind(isGlobal ? 1 : 0, id)
      .run();
    return toEntry({ ...existing, is_global: isGlobal ? 1 : 0 });
  }

  async bumpSent(guildId: string, id: string): Promise<void> {
    await this.#db
      .prepare('UPDATE sticker_library SET sent_count = sent_count + 1 WHERE id = ? AND ' + VISIBLE)
      .bind(id, guildId)
      .run();
  }
}

/**
 * §105 表情库的仓储：SQL 全在这里，业务编排在 src/node/stickers/service.ts。
 * 双运行时共用（Node 走 SQLite、Workers 走 D1），所以只依赖 SqlDatabase。
 *
 * 约束：
 *   1. 列表查询绝不带 data 列：一行几十 KB 的 base64 拉进后台列表会白花流量；
 *   2. 去重靠 sticker_library_digest_idx(guild_id, sha256) 的唯一索引，插之前先查一次，
 *      并发下撞索引当「已经有了」处理；
 *   3. sent_count 只在真的贴出去之后 +1，后台改名/预览不算使用。
 */
import type { SqlDatabase } from '../../core/db/sql';
import { STICKER_SOURCE_KINDS } from '../../core/stickers/types';
import type { StickerEntry, StickerInput, StickerSourceKind } from '../../core/stickers/types';

interface StickerRow {
  id: string;
  guild_id: string;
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
  'id, guild_id, name, description, source_kind, source_url, media_type, bytes, sha256, created_by, created_at, sent_count';

function sourceKindOf(value: string): StickerSourceKind {
  return STICKER_SOURCE_KINDS.find((kind) => kind === value) ?? 'attachment';
}

function toEntry(row: StickerRow): StickerEntry {
  return {
    id: row.id,
    guildId: row.guild_id,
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

  async list(guildId: string): Promise<StickerEntry[]> {
    const result = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? ORDER BY created_at DESC, name ASC')
      .bind(guildId)
      .all<StickerRow>();
    return result.results.map(toEntry);
  }

  /** 重新识图的游标分页：按 id 升序（改名不会改变顺序，界面一次只跑一小批） */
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

  async count(guildId: string): Promise<number> {
    const row = await this.#db
      .prepare('SELECT COUNT(*) AS total FROM sticker_library WHERE guild_id = ?')
      .bind(guildId)
      .first<{ total: number | string }>();
    return Number(row?.total ?? 0);
  }

  async findByDigest(guildId: string, sha256: string): Promise<StickerEntry | null> {
    const row = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? AND sha256 = ?')
      .bind(guildId, sha256)
      .first<StickerRow>();
    return row === null ? null : toEntry(row);
  }

  async findByName(guildId: string, name: string): Promise<StickerEntry | null> {
    const row = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? AND name = ? ORDER BY created_at DESC')
      .bind(guildId, name)
      .first<StickerRow>();
    return row === null ? null : toEntry(row);
  }

  /** 先精确名字，再名字包含，最后 id 前缀；模型给的名字常常多一个字少一个字 */
  async search(guildId: string, query: string): Promise<StickerEntry[]> {
    const exact = await this.findByName(guildId, query);
    if (exact !== null) return [exact];
    const like = '%' + query + '%';
    const result = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? AND name LIKE ? ORDER BY created_at DESC')
      .bind(guildId, like)
      .all<StickerRow>();
    if (result.results.length > 0) return result.results.map(toEntry);
    const byId = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? AND id LIKE ? ORDER BY created_at DESC')
      .bind(guildId, query + '%')
      .all<StickerRow>();
    return byId.results.map(toEntry);
  }

  async findData(guildId: string, id: string): Promise<{ entry: StickerEntry; data: string } | null> {
    const row = await this.#db
      .prepare('SELECT ' + STICKER_COLUMNS + ', data FROM sticker_library WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<StickerDataRow>();
    return row === null ? null : { entry: toEntry(row), data: row.data };
  }

  async insert(entry: StickerEntry, data: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO sticker_library
           (id, guild_id, name, description, source_kind, source_url, media_type, bytes, sha256, data, created_by, created_at, sent_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.id,
        entry.guildId,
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
      .prepare('SELECT ' + STICKER_COLUMNS + ' FROM sticker_library WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<StickerRow>();
    if (existing === null) return null;
    await this.#db
      .prepare('UPDATE sticker_library SET name = ?, description = ? WHERE guild_id = ? AND id = ?')
      .bind(input.name, input.description ?? '', guildId, id)
      .run();
    return toEntry({ ...existing, name: input.name, description: input.description ?? '' });
  }

  async remove(guildId: string, id: string): Promise<boolean> {
    const existing = await this.#db
      .prepare('SELECT id FROM sticker_library WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<{ id: string }>();
    if (existing === null) return false;
    await this.#db.prepare('DELETE FROM sticker_library WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
    return true;
  }

  async bumpSent(guildId: string, id: string): Promise<void> {
    await this.#db
      .prepare('UPDATE sticker_library SET sent_count = sent_count + 1 WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .run();
  }
}

import { AppDatabase } from '../database';

export interface MonitoredBoardRecord {
  board_key: string;
  board_type: 'published_file';
  published_file_id: string;
  owner_steam_id: string;
  url: string;
  title?: string | null;
  enabled: number;
  last_seen_comment_id?: string | null;
  baseline_completed: number;
  last_polled_at?: string | null;
  total_comments_count: number;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
}

export class MonitoredBoardsRepository {
  constructor(private db: AppDatabase) {}

  public static makeBoardKey(publishedFileId: string): string {
    return `published_file:${publishedFileId}`;
  }

  public listAll(): MonitoredBoardRecord[] {
    try {
      return this.db
        .prepare('SELECT * FROM monitored_boards ORDER BY created_at DESC')
        .all() as MonitoredBoardRecord[];
    } catch {
      return [];
    }
  }

  public listEnabled(): MonitoredBoardRecord[] {
    try {
      return this.db
        .prepare('SELECT * FROM monitored_boards WHERE enabled = 1 ORDER BY created_at ASC')
        .all() as MonitoredBoardRecord[];
    } catch {
      return [];
    }
  }

  public findByFileId(publishedFileId: string): MonitoredBoardRecord | undefined {
    try {
      return this.db
        .prepare('SELECT * FROM monitored_boards WHERE published_file_id = ?')
        .get(publishedFileId) as MonitoredBoardRecord | undefined;
    } catch {
      return undefined;
    }
  }

  public findByKey(boardKey: string): MonitoredBoardRecord | undefined {
    try {
      return this.db
        .prepare('SELECT * FROM monitored_boards WHERE board_key = ?')
        .get(boardKey) as MonitoredBoardRecord | undefined;
    } catch {
      return undefined;
    }
  }

  public upsertBoard(data: {
    publishedFileId: string;
    ownerSteamId: string;
    url: string;
    title?: string;
    enabled?: boolean;
    totalCommentsCount?: number;
  }): MonitoredBoardRecord {
    const now = new Date().toISOString();
    const boardKey = MonitoredBoardsRepository.makeBoardKey(data.publishedFileId);
    const enabledInt = data.enabled === false ? 0 : 1;

    this.db
      .prepare(
        `INSERT INTO monitored_boards (
          board_key, board_type, published_file_id, owner_steam_id, url, title,
          enabled, last_seen_comment_id, baseline_completed, last_polled_at,
          total_comments_count, last_error, created_at, updated_at
        ) VALUES (?, 'published_file', ?, ?, ?, ?, ?, NULL, 0, NULL, ?, NULL, ?, ?)
        ON CONFLICT(board_key) DO UPDATE SET
          owner_steam_id = excluded.owner_steam_id,
          url = excluded.url,
          title = COALESCE(NULLIF(excluded.title, ''), monitored_boards.title),
          enabled = excluded.enabled,
          total_comments_count = CASE WHEN excluded.total_comments_count > 0 THEN excluded.total_comments_count ELSE monitored_boards.total_comments_count END,
          updated_at = excluded.updated_at`
      )
      .run(
        boardKey,
        data.publishedFileId,
        data.ownerSteamId,
        data.url,
        data.title || '',
        enabledInt,
        data.totalCommentsCount ?? 0,
        now,
        now
      );

    return this.findByKey(boardKey)!;
  }

  public setEnabled(boardKey: string, enabled: boolean): boolean {
    const res = this.db
      .prepare('UPDATE monitored_boards SET enabled = ?, updated_at = ? WHERE board_key = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), boardKey);
    return res.changes > 0;
  }

  public deleteBoard(boardKey: string): boolean {
    const res = this.db
      .prepare('DELETE FROM monitored_boards WHERE board_key = ? OR published_file_id = ?')
      .run(boardKey, boardKey);
    return res.changes > 0;
  }

  public markBaselineCompleted(boardKey: string, lastSeenCommentId: string | null, totalCommentsCount?: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE monitored_boards
         SET baseline_completed = 1,
             last_seen_comment_id = COALESCE(?, last_seen_comment_id),
             last_polled_at = ?,
             total_comments_count = COALESCE(?, total_comments_count),
             last_error = NULL,
             updated_at = ?
         WHERE board_key = ?`
      )
      .run(lastSeenCommentId, now, totalCommentsCount ?? null, now, boardKey);
  }

  public recordPollResult(
    boardKey: string,
    opts: {
      lastSeenCommentId?: string | null;
      totalCommentsCount?: number;
      title?: string;
      lastError?: string | null;
    }
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE monitored_boards
         SET last_seen_comment_id = CASE WHEN ? IS NOT NULL THEN ? ELSE last_seen_comment_id END,
             total_comments_count = COALESCE(?, total_comments_count),
             title = COALESCE(NULLIF(?, ''), title),
             last_polled_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE board_key = ?`
      )
      .run(
        opts.lastSeenCommentId ?? null,
        opts.lastSeenCommentId ?? null,
        opts.totalCommentsCount ?? null,
        opts.title || '',
        now,
        opts.lastError ?? null,
        now,
        boardKey
      );
  }
}

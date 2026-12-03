import { AppDatabase } from '../database';

export interface InteractionUserRecord {
  steam_id: string;
  profile_url: string;
  display_name?: string;
  first_seen_at: string;
  last_interaction_at: string;
  interaction_count: number;
  language?: string;
  spam_count: number;
  replied_count: number;
  blacklisted: number;
  favorite?: number;
  // Enriched nickname_memory fields from LEFT JOIN queries
  preferred_name?: string | null;
  nickname_source?: string | null;
  nickname_confidence?: number | null;
  inferred_name?: string | null;
  inferred_confidence?: number | null;
  inferred_evidence?: string | null;
  inferred_status?: string | null;
  inferred_at?: string | null;
}

export class InteractionUsersRepository {
  constructor(private db: AppDatabase) {}

  public findBySteamId(steamId: string): InteractionUserRecord | undefined {
    return this.db
      .prepare('SELECT * FROM interaction_users WHERE steam_id = ?')
      .get(steamId) as InteractionUserRecord | undefined;
  }

  /**
   * Atomically records an interaction or reply without read-modify-write races.
   * When `isReplied` is true on an existing user without `incrementInteraction`, only increments `replied_count`
   * so replies do not double-count incoming interactions.
   */
  public recordInteraction(data: {
    steamId: string;
    profileUrl: string;
    displayName?: string;
    language?: string;
    isSpam?: boolean;
    isReplied?: boolean;
    incrementInteraction?: boolean;
  }): void {
    const now = new Date().toISOString();
    const incInteraction = data.incrementInteraction !== undefined ? (data.incrementInteraction ? 1 : 0) : (data.isReplied ? 0 : 1);
    const incSpam = data.isSpam ? 1 : 0;
    const incReplied = data.isReplied ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO interaction_users (
          steam_id, profile_url, display_name, first_seen_at, last_interaction_at,
          interaction_count, language, spam_count, replied_count, blacklisted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(steam_id) DO UPDATE SET
          profile_url = COALESCE(NULLIF(excluded.profile_url, ''), interaction_users.profile_url),
          display_name = COALESCE(NULLIF(excluded.display_name, ''), interaction_users.display_name),
          last_interaction_at = excluded.last_interaction_at,
          interaction_count = interaction_users.interaction_count + ?,
          language = COALESCE(NULLIF(excluded.language, ''), interaction_users.language),
          spam_count = interaction_users.spam_count + ?,
          replied_count = interaction_users.replied_count + ?`
      )
      .run(
        data.steamId,
        data.profileUrl,
        data.displayName || '',
        now,
        now,
        Math.max(1, incInteraction),
        data.language || '',
        incSpam,
        incReplied,
        incInteraction,
        incSpam,
        incReplied
      );
  }

  public isBlacklisted(steamId: string): boolean {
    if (!steamId) return false;
    const row = this.db
      .prepare('SELECT blacklisted FROM interaction_users WHERE steam_id = ?')
      .get(steamId) as { blacklisted: number } | undefined;
    return Boolean(row && row.blacklisted === 1);
  }

  public setBlacklisted(steamId: string, blacklisted: boolean, profileUrl?: string, displayName?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO interaction_users (
          steam_id, profile_url, display_name, first_seen_at, last_interaction_at,
          interaction_count, language, spam_count, replied_count, blacklisted
        ) VALUES (?, ?, ?, ?, ?, 0, '', 0, 0, ?)
        ON CONFLICT(steam_id) DO UPDATE SET
          blacklisted = excluded.blacklisted,
          display_name = COALESCE(NULLIF(excluded.display_name, ''), interaction_users.display_name),
          profile_url = COALESCE(NULLIF(excluded.profile_url, ''), interaction_users.profile_url)`
      )
      .run(
        steamId,
        profileUrl || `https://steamcommunity.com/profiles/${steamId}`,
        displayName || '',
        now,
        now,
        blacklisted ? 1 : 0
      );
  }

  public setFavorite(steamId: string, favorite: boolean, profileUrl?: string, displayName?: string): void {
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO interaction_users (
            steam_id, profile_url, display_name, first_seen_at, last_interaction_at,
            interaction_count, language, spam_count, replied_count, blacklisted, favorite
          ) VALUES (?, ?, ?, ?, ?, 0, '', 0, 0, 0, ?)
          ON CONFLICT(steam_id) DO UPDATE SET
            favorite = excluded.favorite,
            display_name = COALESCE(NULLIF(excluded.display_name, ''), interaction_users.display_name),
            profile_url = COALESCE(NULLIF(excluded.profile_url, ''), interaction_users.profile_url)`
        )
        .run(
          steamId,
          profileUrl || `https://steamcommunity.com/profiles/${steamId}`,
          displayName || '',
          now,
          now,
          favorite ? 1 : 0
        );
    } catch {
      // Fallback for pre-v4 test schemas without favorite column
    }
  }

  private readonly ENRICHED_SELECT = `
    SELECT
      iu.*,
      nm.preferred_name AS preferred_name,
      nm.source AS nickname_source,
      nm.confidence AS nickname_confidence,
      nm.inferred_name AS inferred_name,
      nm.inferred_confidence AS inferred_confidence,
      nm.inferred_evidence AS inferred_evidence,
      nm.inferred_status AS inferred_status,
      nm.inferred_at AS inferred_at
    FROM interaction_users iu
    LEFT JOIN nickname_memory nm ON nm.steam_id = iu.steam_id
  `;

  public listBlacklisted(): InteractionUserRecord[] {
    try {
      return this.db
        .prepare(`${this.ENRICHED_SELECT} WHERE iu.blacklisted = 1 ORDER BY iu.last_interaction_at DESC`)
        .all() as InteractionUserRecord[];
    } catch {
      return this.db
        .prepare('SELECT * FROM interaction_users WHERE blacklisted = 1 ORDER BY last_interaction_at DESC')
        .all() as InteractionUserRecord[];
    }
  }

  public listFavorites(): InteractionUserRecord[] {
    try {
      return this.db
        .prepare(`${this.ENRICHED_SELECT} WHERE iu.favorite = 1 ORDER BY iu.interaction_count DESC, iu.last_interaction_at DESC`)
        .all() as InteractionUserRecord[];
    } catch {
      return [];
    }
  }

  public listFrequent(minInteractions: number = 2, limit: number = 100): InteractionUserRecord[] {
    const safeMin = Math.max(1, Math.round(minInteractions));
    const safeLimit = Math.max(1, Math.min(200, limit));
    try {
      return this.db
        .prepare(
          `${this.ENRICHED_SELECT}
           WHERE iu.blacklisted = 0
             AND (iu.interaction_count >= ? OR iu.replied_count >= ? OR iu.favorite = 1)
           ORDER BY iu.favorite DESC, iu.interaction_count DESC, iu.last_interaction_at DESC
           LIMIT ?`
        )
        .all(safeMin, Math.max(1, safeMin - 1), safeLimit) as InteractionUserRecord[];
    } catch {
      return this.listRecent(safeLimit);
    }
  }

  public listWithSuggestedNicknames(limit: number = 100): InteractionUserRecord[] {
    const safeLimit = Math.max(1, Math.min(200, limit));
    try {
      return this.db
        .prepare(
          `${this.ENRICHED_SELECT}
           WHERE nm.inferred_name IS NOT NULL AND nm.inferred_name != ''
             AND nm.inferred_status IN ('suggested', 'accepted')
           ORDER BY CASE WHEN nm.inferred_status = 'suggested' THEN 0 ELSE 1 END,
                    nm.inferred_confidence DESC,
                    iu.interaction_count DESC
           LIMIT ?`
        )
        .all(safeLimit) as InteractionUserRecord[];
    } catch {
      return [];
    }
  }

  public listRecent(limit: number = 100): InteractionUserRecord[] {
    const safeLimit = Math.max(1, Math.min(200, limit));
    try {
      return this.db
        .prepare(`${this.ENRICHED_SELECT} ORDER BY iu.last_interaction_at DESC LIMIT ?`)
        .all(safeLimit) as InteractionUserRecord[];
    } catch {
      return this.db
        .prepare('SELECT * FROM interaction_users ORDER BY last_interaction_at DESC LIMIT ?')
        .all(safeLimit) as InteractionUserRecord[];
    }
  }

  public getEligibleHolidayUsers(sinceIso: string, limit: number): InteractionUserRecord[] {
    return this.db
      .prepare(`
        SELECT * FROM interaction_users
        WHERE last_interaction_at >= ?
          AND blacklisted = 0
          AND spam_count = 0
        ORDER BY last_interaction_at DESC
        LIMIT ?
      `)
      .all(sinceIso, limit) as InteractionUserRecord[];
  }
}

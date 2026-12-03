import { AppDatabase } from '../database';
import { getStartOfDayIso } from '../../utils/time';

export interface HolidayMessageRecord {
  id?: number;
  holiday_id: string;
  steam_id: string;
  profile_url: string;
  message: string;
  status: string; // 'scheduled' | 'sent' | 'skipped' | 'failed' | 'uncertain_send_state' | 'submitted_moderation_pending'
  scheduled_at: string;
  sent_at?: string;
  error_message?: string;
  created_at: string;
}

export class HolidayRepository {
  constructor(private db: AppDatabase) {}

  public findExisting(holidayId: string, steamId: string): HolidayMessageRecord | undefined {
    return this.db
      .prepare('SELECT * FROM holiday_messages WHERE holiday_id = ? AND steam_id = ?')
      .get(holidayId, steamId) as HolidayMessageRecord | undefined;
  }

  public insert(record: Omit<HolidayMessageRecord, 'id'>): number | bigint {
    const res = this.db.prepare(`
      INSERT INTO holiday_messages (
        holiday_id, steam_id, profile_url, message, status, scheduled_at, sent_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.holiday_id,
      record.steam_id,
      record.profile_url,
      record.message,
      record.status,
      record.scheduled_at,
      record.sent_at || null,
      record.created_at
    );
    return res.lastInsertRowid;
  }

  public getCountSentToday(todayPrefixOrTz: string, isTimezone: boolean = false): number {
    const startIso = isTimezone
      ? getStartOfDayIso(todayPrefixOrTz)
      : `${todayPrefixOrTz}T00:00:00.000Z`;
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM holiday_messages WHERE status = 'sent' AND sent_at >= ?")
      .get(startIso) as { count: number } | undefined;
    return row?.count || 0;
  }

  /**
   * Counts BOTH scheduled and sent holiday messages today to enforce daily holiday quota accurately
   * across poll cycles before future staggered messages fire.
   */
  public getCountReservedOrSentToday(timezone?: string): number {
    const startIso = getStartOfDayIso(timezone);
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as count FROM holiday_messages WHERE status IN ('scheduled', 'sent', 'submitted_moderation_pending', 'uncertain_send_state') AND COALESCE(sent_at, created_at) >= ?"
      )
      .get(startIso) as { count: number } | undefined;
    return row?.count || 0;
  }

  public getPendingScheduled(beforeIso: string): HolidayMessageRecord[] {
    return this.db
      .prepare(
        "SELECT * FROM holiday_messages WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at ASC"
      )
      .all(beforeIso) as HolidayMessageRecord[];
  }

  public markSent(id: number): void {
    this.db.prepare("UPDATE holiday_messages SET status = 'sent', sent_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      id
    );
  }

  public markStatus(id: number, status: string, errorMessage?: string): void {
    try {
      this.db
        .prepare('UPDATE holiday_messages SET status = ?, error_message = ? WHERE id = ?')
        .run(status, errorMessage || null, id);
    } catch {
      // Fallback for pre-v4 schemas without error_message column
      this.db.prepare('UPDATE holiday_messages SET status = ? WHERE id = ?').run(status, id);
    }
  }
}

import { AppDatabase } from '../database';
import { getStartOfDayIso } from '../../utils/time';

export interface ReplyTaskRecord {
  id?: number;
  task_id: string;
  steam_comment_id: string;
  target_steam_id: string;
  target_profile_url: string;
  reply_text: string;
  status: string;
  scheduled_at: string;
  started_at?: string;
  completed_at?: string;
  attempt_count: number;
  transport_retry_count?: number;
  uncertain_resend_count?: number;
  uncertain_verify_count?: number;
  moderation_not_found_count?: number;
  uncertain_last_checked_at?: string;
  reply_fingerprint?: string;
  resolved_target_url?: string;
  resolved_target_type?: string;
  resolved_target_title?: string;
  created_at: string;
}

export class ReplyTasksRepository {
  constructor(private db: AppDatabase) {}

  public findByCommentId(commentId: string): ReplyTaskRecord | undefined {
    return this.db
      .prepare('SELECT * FROM reply_tasks WHERE steam_comment_id = ?')
      .get(commentId) as ReplyTaskRecord | undefined;
  }

  public findByTaskId(taskId: string): ReplyTaskRecord | undefined {
    return this.db
      .prepare('SELECT * FROM reply_tasks WHERE task_id = ?')
      .get(taskId) as ReplyTaskRecord | undefined;
  }

  public insert(task: Omit<ReplyTaskRecord, 'id'>): number | bigint {
    const stmt = this.db.prepare(`
      INSERT INTO reply_tasks (
        task_id, steam_comment_id, target_steam_id, target_profile_url,
        reply_text, status, scheduled_at, started_at, completed_at,
        attempt_count, transport_retry_count, uncertain_resend_count,
        uncertain_verify_count, uncertain_last_checked_at, reply_fingerprint, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const res = stmt.run(
      task.task_id,
      task.steam_comment_id,
      task.target_steam_id,
      task.target_profile_url,
      task.reply_text,
      task.status,
      task.scheduled_at,
      task.started_at || null,
      task.completed_at || null,
      task.attempt_count ?? 0,
      task.transport_retry_count ?? 0,
      task.uncertain_resend_count ?? 0,
      task.uncertain_verify_count ?? 0,
      task.uncertain_last_checked_at || null,
      task.reply_fingerprint || null,
      task.created_at
    );

    return res.lastInsertRowid;
  }

  public updateStatus(
    taskId: string,
    status: string,
    extra?: {
      started_at?: string;
      completed_at?: string;
      attempt_count?: number;
      scheduled_at?: string;
      transport_retry_count?: number;
      uncertain_resend_count?: number;
      uncertain_verify_count?: number;
      moderation_not_found_count?: number;
      uncertain_last_checked_at?: string | null;
      reply_fingerprint?: string;
      reply_text?: string;
      resolved_target_url?: string;
      resolved_target_type?: string;
      resolved_target_title?: string;
    }
  ): void {
    let query = 'UPDATE reply_tasks SET status = ?';
    const params: any[] = [status];

    if (extra?.started_at !== undefined) {
      query += ', started_at = ?';
      params.push(extra.started_at);
    }
    if (extra?.completed_at !== undefined) {
      query += ', completed_at = ?';
      params.push(extra.completed_at);
    }
    if (extra?.attempt_count !== undefined) {
      query += ', attempt_count = ?';
      params.push(extra.attempt_count);
    }
    if (extra?.scheduled_at !== undefined) {
      query += ', scheduled_at = ?';
      params.push(extra.scheduled_at);
    }
    if (extra?.transport_retry_count !== undefined) {
      query += ', transport_retry_count = ?';
      params.push(extra.transport_retry_count);
    }
    if (extra?.uncertain_resend_count !== undefined) {
      query += ', uncertain_resend_count = ?';
      params.push(extra.uncertain_resend_count);
    }
    if (extra?.uncertain_verify_count !== undefined) {
      query += ', uncertain_verify_count = ?';
      params.push(extra.uncertain_verify_count);
    }
    if (extra?.moderation_not_found_count !== undefined) {
      query += ', moderation_not_found_count = ?';
      params.push(extra.moderation_not_found_count);
    }
    if (extra?.uncertain_last_checked_at !== undefined) {
      query += ', uncertain_last_checked_at = ?';
      params.push(extra.uncertain_last_checked_at);
    }
    if (extra?.reply_fingerprint !== undefined) {
      query += ', reply_fingerprint = ?';
      params.push(extra.reply_fingerprint);
    }
    if (extra?.reply_text !== undefined) {
      query += ', reply_text = ?';
      params.push(extra.reply_text);
    }
    if (extra?.resolved_target_url !== undefined) {
      query += ', resolved_target_url = ?';
      params.push(extra.resolved_target_url);
    }
    if (extra?.resolved_target_type !== undefined) {
      query += ', resolved_target_type = ?';
      params.push(extra.resolved_target_type);
    }
    if (extra?.resolved_target_title !== undefined) {
      query += ', resolved_target_title = ?';
      params.push(extra.resolved_target_title);
    }

    query += ' WHERE task_id = ?';
    params.push(taskId);

    this.db.prepare(query).run(...params);
  }

  /**
   * Atomically sweeps stale 'sending' tasks (e.g. left over from a crash or watchdog abort)
   * into 'uncertain_send_state' so the normal verification pipeline resolves them cleanly with zero duplicates.
   */
  public sweepStaleSendingTasksToUncertain(maxAgeMinutes: number = 0): number {
    return this.db.transaction(() => {
      const cutoffIso =
        maxAgeMinutes > 0
          ? new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString()
          : new Date(Date.now() + 60 * 1000).toISOString();

      const rows = this.db
        .prepare(
          "SELECT task_id, steam_comment_id FROM reply_tasks WHERE status = 'sending' AND COALESCE(started_at, created_at) <= ?"
        )
        .all(cutoffIso) as Array<{ task_id: string; steam_comment_id: string }>;

      if (rows.length === 0) return 0;

      const updateTask = this.db.prepare(
        "UPDATE reply_tasks SET status = 'uncertain_send_state', uncertain_verify_count = 0, uncertain_last_checked_at = NULL WHERE task_id = ?"
      );
      const updateComment = this.db.prepare(
        "UPDATE comments SET status = 'uncertain_send_state', error_message = ?, updated_at = ? WHERE steam_comment_id = ?"
      );
      const now = new Date().toISOString();
      for (const r of rows) {
        updateTask.run(r.task_id);
        try {
          updateComment.run('Recovered stale sending task into uncertain_send_state for profile verification', now, r.steam_comment_id);
        } catch {
          // Ignore if comments table absent in isolated unit test
        }
      }
      return rows.length;
    })();
  }

  public getPendingScheduledTasks(beforeIso: string): ReplyTaskRecord[] {
    return this.db
      .prepare(
        "SELECT * FROM reply_tasks WHERE status IN ('scheduled', 'waiting') AND scheduled_at <= ? ORDER BY attempt_count ASC, scheduled_at ASC"
      )
      .all(beforeIso) as ReplyTaskRecord[];
  }

  public getPendingScheduledTasksCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM reply_tasks WHERE status IN ('scheduled', 'waiting')")
      .get() as { count: number } | undefined;
    return row?.count || 0;
  }

  public getOldestPendingTask(): ReplyTaskRecord | undefined {
    return this.db
      .prepare(
        "SELECT * FROM reply_tasks WHERE status IN ('scheduled', 'waiting') ORDER BY scheduled_at ASC LIMIT 1"
      )
      .get() as ReplyTaskRecord | undefined;
  }

  public getUnfinishedSendingTasks(): ReplyTaskRecord[] {
    return this.db
      .prepare("SELECT * FROM reply_tasks WHERE status = 'sending'")
      .all() as ReplyTaskRecord[];
  }

  public getUncertainTasks(limit: number = 3, cutoffIso?: string): ReplyTaskRecord[] {
    if (cutoffIso) {
      return this.db
        .prepare(
          "SELECT * FROM reply_tasks WHERE status IN ('uncertain_send_state', 'UNCERTAIN_VERIFY_PENDING', 'UNCERTAIN_DELAYED_RECHECK') AND (uncertain_last_checked_at IS NULL OR uncertain_last_checked_at <= ?) ORDER BY uncertain_last_checked_at ASC, id ASC LIMIT ?"
        )
        .all(cutoffIso, limit) as ReplyTaskRecord[];
    }
    return this.db
      .prepare(
        "SELECT * FROM reply_tasks WHERE status IN ('uncertain_send_state', 'UNCERTAIN_VERIFY_PENDING', 'UNCERTAIN_DELAYED_RECHECK') ORDER BY uncertain_last_checked_at ASC, id ASC LIMIT ?"
      )
      .all(limit) as ReplyTaskRecord[];
  }

  public getUncertainTasksCount(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as count FROM reply_tasks WHERE status IN ('uncertain_send_state', 'UNCERTAIN_VERIFY_PENDING', 'UNCERTAIN_DELAYED_RECHECK')"
      )
      .get() as { count: number } | undefined;
    return row?.count || 0;
  }

  public getModerationPendingTasks(limit: number = 3, cutoffIso?: string): ReplyTaskRecord[] {
    if (cutoffIso) {
      return this.db
        .prepare(
          "SELECT * FROM reply_tasks WHERE status = 'submitted_moderation_pending' AND (uncertain_last_checked_at IS NULL OR uncertain_last_checked_at <= ?) ORDER BY uncertain_last_checked_at ASC, id ASC LIMIT ?"
        )
        .all(cutoffIso, limit) as ReplyTaskRecord[];
    }
    return this.db
      .prepare(
        "SELECT * FROM reply_tasks WHERE status = 'submitted_moderation_pending' ORDER BY uncertain_last_checked_at ASC, id ASC LIMIT ?"
      )
      .all(limit) as ReplyTaskRecord[];
  }

  public getModerationPendingTasksCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM reply_tasks WHERE status = 'submitted_moderation_pending'")
      .get() as { count: number } | undefined;
    return row?.count || 0;
  }

  public getFailedTasksTodayCount(timezone?: string): number {
    const startOfDayIso = timezone
      ? getStartOfDayIso(timezone)
      : new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).toISOString();
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM reply_tasks WHERE status = 'failed' AND created_at >= ?")
      .get(startOfDayIso) as { count: number } | undefined;
    return row?.count || 0;
  }

  public cancelAllPendingTasks(): number {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const pending = this.db
        .prepare("SELECT steam_comment_id FROM reply_tasks WHERE status IN ('scheduled', 'waiting')")
        .all() as Array<{ steam_comment_id: string }>;
      const res = this.db
        .prepare(
          "UPDATE reply_tasks SET status = 'skipped', completed_at = ? WHERE status IN ('scheduled', 'waiting')"
        )
        .run(now);
      if (pending.length > 0) {
        try {
          const upd = this.db.prepare(
            "UPDATE comments SET status = 'skipped', error_message = 'EMERGENCY_STOPPED', updated_at = ? WHERE steam_comment_id = ? AND status IN ('scheduled', 'waiting')"
          );
          for (const row of pending) {
            upd.run(now, row.steam_comment_id);
          }
        } catch {
          // Ignore if comments table is absent in isolated unit tests
        }
      }
      return res.changes;
    })();
  }

  public getWaitingForLoginTasks(): ReplyTaskRecord[] {
    return this.db
      .prepare("SELECT * FROM reply_tasks WHERE status = 'waiting_for_login'")
      .all() as ReplyTaskRecord[];
  }

  public getWaitingForLoginTasksCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM reply_tasks WHERE status = 'waiting_for_login'")
      .get() as { count: number } | undefined;
    return row?.count || 0;
  }

  public resumeWaitingForLoginTasks(): number {
    return this.db.transaction(() => {
      const res = this.db
        .prepare("UPDATE reply_tasks SET status = 'waiting' WHERE status = 'waiting_for_login'")
        .run();
      try {
        this.db
          .prepare("UPDATE comments SET status = 'waiting', error_message = NULL, updated_at = ? WHERE status = 'waiting_for_login'")
          .run(new Date().toISOString());
      } catch {
        // Ignore if comments table is absent in isolated unit tests
      }
      return res.changes;
    })();
  }

  /**
   * Counts replies dispatched/in-flight within the rate-limit window (including moderation_pending & uncertain_send_state)
   * so Steam POST rate limits cannot be bypassed when moderation triggers.
   */
  public getRepliesSentCount(sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as count FROM reply_tasks WHERE status IN ('replied', 'sending', 'submitted_moderation_pending', 'uncertain_send_state') AND COALESCE(completed_at, started_at, created_at) >= ?"
      )
      .get(sinceIso) as { count: number } | undefined;
    return row?.count || 0;
  }

  // Operator manual task controls (for Web UI V2.0)
  public retryTaskManually(taskId: string): boolean {
    return this.db.transaction(() => {
      const task = this.findByTaskId(taskId);
      if (!task) return false;
      if (!['failed', 'skipped', 'uncertain_send_state', 'waiting_for_login', 'waiting', 'scheduled'].includes(task.status)) {
        return false;
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE reply_tasks SET status = 'waiting', scheduled_at = ?, completed_at = NULL, attempt_count = 0, uncertain_verify_count = 0, uncertain_last_checked_at = NULL WHERE task_id = ?"
        )
        .run(now, taskId);
      try {
        this.db
          .prepare("UPDATE comments SET status = 'waiting', error_message = NULL, updated_at = ? WHERE steam_comment_id = ?")
          .run(now, task.steam_comment_id);
      } catch {}
      return true;
    })();
  }

  public cancelTaskManually(taskId: string, reason: string = 'MANUAL_SKIP'): boolean {
    return this.db.transaction(() => {
      const task = this.findByTaskId(taskId);
      if (!task) return false;
      if (task.status === 'replied') return false;
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE reply_tasks SET status = 'skipped', completed_at = ? WHERE task_id = ?")
        .run(now, taskId);
      try {
        this.db
          .prepare("UPDATE comments SET status = 'skipped', error_message = ?, updated_at = ? WHERE steam_comment_id = ?")
          .run(reason, now, task.steam_comment_id);
      } catch {}
      return true;
    })();
  }

  public markTaskManuallyReplied(taskId: string): boolean {
    return this.db.transaction(() => {
      const task = this.findByTaskId(taskId);
      if (!task) return false;
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE reply_tasks SET status = 'replied', completed_at = ? WHERE task_id = ?")
        .run(now, taskId);
      try {
        this.db
          .prepare("UPDATE comments SET status = 'replied', replied_at = ?, error_message = NULL, updated_at = ? WHERE steam_comment_id = ?")
          .run(now, now, task.steam_comment_id);
      } catch {}
      return true;
    })();
  }

  public updateTaskReplyText(taskId: string, newReplyText: string): boolean {
    return this.db.transaction(() => {
      const task = this.findByTaskId(taskId);
      if (!task) return false;
      if (!['scheduled', 'waiting', 'failed', 'waiting_for_login'].includes(task.status)) return false;
      const now = new Date().toISOString();
      this.db.prepare('UPDATE reply_tasks SET reply_text = ? WHERE task_id = ?').run(newReplyText, taskId);
      try {
        this.db
          .prepare('UPDATE comments SET reply = ?, updated_at = ? WHERE steam_comment_id = ?')
          .run(newReplyText, now, task.steam_comment_id);
      } catch {}
      return true;
    })();
  }

  public getRecentTasksDetailed(limit: number = 50, statusFilter?: string): any[] {
    let query = `
      SELECT 
        rt.id,
        rt.task_id,
        rt.steam_comment_id,
        rt.target_steam_id,
        rt.target_profile_url,
        rt.reply_text,
        rt.status as task_status,
        rt.scheduled_at,
        rt.started_at,
        rt.completed_at,
        rt.attempt_count,
        rt.resolved_target_url,
        rt.resolved_target_type,
        rt.resolved_target_title,
        rt.created_at,
        c.commenter_name,
        c.content as comment_content,
        c.classification,
        c.reply_source,
        c.error_message,
        c.source_board_key,
        c.source_board_title
      FROM reply_tasks rt
      LEFT JOIN comments c ON rt.steam_comment_id = c.steam_comment_id
    `;
    const params: any[] = [];
    if (statusFilter && statusFilter !== 'all') {
      query += ` WHERE rt.status = ?`;
      params.push(statusFilter);
    }
    query += ` ORDER BY rt.created_at DESC LIMIT ?`;
    params.push(limit);

    try {
      return this.db.prepare(query).all(...params);
    } catch {
      // Fallback for pre-v6 isolated unit test schemas
      let fallbackQuery = `
        SELECT rt.id, rt.task_id, rt.steam_comment_id, rt.target_steam_id, rt.target_profile_url,
               rt.reply_text, rt.status as task_status, rt.scheduled_at, rt.started_at, rt.completed_at,
               rt.attempt_count, rt.created_at, c.commenter_name, c.content as comment_content,
               c.classification, c.reply_source, c.error_message
        FROM reply_tasks rt
        LEFT JOIN comments c ON rt.steam_comment_id = c.steam_comment_id
      `;
      if (statusFilter && statusFilter !== 'all') fallbackQuery += ` WHERE rt.status = ?`;
      fallbackQuery += ` ORDER BY rt.created_at DESC LIMIT ?`;
      return this.db.prepare(fallbackQuery).all(...params);
    }
  }

  public getTotalCount(): number {
    try {
      const row = this.db.prepare('SELECT count(*) as c FROM reply_tasks').get() as any;
      return row ? row.c : 0;
    } catch {
      return 0;
    }
  }
}

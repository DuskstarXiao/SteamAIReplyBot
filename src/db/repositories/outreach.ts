import { AppDatabase } from '../database';

export interface OutreachCampaignRecord {
  campaign_id: string;
  name: string;
  templates_json: string;
  use_ai_variation: number;
  min_delay_sec: number;
  max_delay_sec: number;
  total_count: number;
  status: 'running' | 'paused' | 'completed' | 'cancelled';
  created_at: string;
  updated_at: string;
}

export interface OutreachTaskRecord {
  task_id: string;
  campaign_id: string;
  steam_id: string;
  profile_url: string;
  display_name?: string | null;
  nickname_used?: string | null;
  message_text: string;
  resolved_target_url?: string | null;
  resolved_target_type?: string | null;
  resolved_target_title?: string | null;
  status:
    | 'scheduled'
    | 'sending'
    | 'sent'
    | 'submitted_moderation_pending'
    | 'uncertain_send_state'
    | 'failed'
    | 'cancelled';
  scheduled_at: string;
  sent_at?: string | null;
  error_message?: string | null;
  created_at: string;
}

export interface OutreachCampaignWithStats extends OutreachCampaignRecord {
  sent_count: number;
  pending_count: number;
  failed_count: number;
  cancelled_count: number;
  moderation_count: number;
}

export class OutreachRepository {
  constructor(private db: AppDatabase) {}

  public createCampaignWithTasks(
    campaign: OutreachCampaignRecord,
    tasks: OutreachTaskRecord[]
  ): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO outreach_campaigns (
            campaign_id, name, templates_json, use_ai_variation,
            min_delay_sec, max_delay_sec, total_count, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          campaign.campaign_id,
          campaign.name,
          campaign.templates_json,
          campaign.use_ai_variation ? 1 : 0,
          campaign.min_delay_sec,
          campaign.max_delay_sec,
          tasks.length,
          campaign.status,
          campaign.created_at,
          campaign.updated_at
        );

      const insertTask = this.db.prepare(
        `INSERT INTO outreach_tasks (
          task_id, campaign_id, steam_id, profile_url, display_name, nickname_used,
          message_text, status, scheduled_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const t of tasks) {
        insertTask.run(
          t.task_id,
          t.campaign_id,
          t.steam_id,
          t.profile_url,
          t.display_name || '',
          t.nickname_used || null,
          t.message_text,
          t.status,
          t.scheduled_at,
          t.created_at
        );
      }
    })();
  }

  public listCampaigns(limit: number = 20): OutreachCampaignWithStats[] {
    try {
      const safeLimit = Math.max(1, Math.min(50, limit));
      return this.db
        .prepare(
          `SELECT
             c.*,
             SUM(CASE WHEN t.status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
             SUM(CASE WHEN t.status IN ('scheduled', 'sending') THEN 1 ELSE 0 END) AS pending_count,
             SUM(CASE WHEN t.status IN ('failed', 'uncertain_send_state') THEN 1 ELSE 0 END) AS failed_count,
             SUM(CASE WHEN t.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
             SUM(CASE WHEN t.status = 'submitted_moderation_pending' THEN 1 ELSE 0 END) AS moderation_count
           FROM outreach_campaigns c
           LEFT JOIN outreach_tasks t ON t.campaign_id = c.campaign_id
           GROUP BY c.campaign_id
           ORDER BY c.created_at DESC
           LIMIT ?`
        )
        .all(safeLimit) as OutreachCampaignWithStats[];
    } catch {
      return [];
    }
  }

  public getCampaignById(campaignId: string): OutreachCampaignRecord | undefined {
    try {
      return this.db
        .prepare('SELECT * FROM outreach_campaigns WHERE campaign_id = ?')
        .get(campaignId) as OutreachCampaignRecord | undefined;
    } catch {
      return undefined;
    }
  }

  public listTasksByCampaign(campaignId: string): OutreachTaskRecord[] {
    try {
      return this.db
        .prepare('SELECT * FROM outreach_tasks WHERE campaign_id = ? ORDER BY scheduled_at ASC, rowid ASC')
        .all(campaignId) as OutreachTaskRecord[];
    } catch {
      return [];
    }
  }

  public getNextDueTask(nowIso: string): OutreachTaskRecord | undefined {
    try {
      return this.db
        .prepare(
          `SELECT t.*
           FROM outreach_tasks t
           INNER JOIN outreach_campaigns c ON c.campaign_id = t.campaign_id
           WHERE c.status = 'running'
             AND t.status = 'scheduled'
             AND t.scheduled_at <= ?
           ORDER BY t.scheduled_at ASC, t.rowid ASC
           LIMIT 1`
        )
        .get(nowIso) as OutreachTaskRecord | undefined;
    } catch {
      return undefined;
    }
  }

  public updateTaskStatus(
    taskId: string,
    status: OutreachTaskRecord['status'],
    extra?: {
      sentAt?: string;
      scheduledAt?: string;
      errorMessage?: string | null;
      resolvedTargetUrl?: string;
      resolvedTargetType?: string;
      resolvedTargetTitle?: string;
    }
  ): void {
    let query = 'UPDATE outreach_tasks SET status = ?';
    const params: any[] = [status];

    if (extra?.sentAt !== undefined) {
      query += ', sent_at = ?';
      params.push(extra.sentAt);
    }
    if (extra?.scheduledAt !== undefined) {
      query += ', scheduled_at = ?';
      params.push(extra.scheduledAt);
    }
    if (extra?.errorMessage !== undefined) {
      query += ', error_message = ?';
      params.push(extra.errorMessage);
    }
    if (extra?.resolvedTargetUrl !== undefined) {
      query += ', resolved_target_url = ?';
      params.push(extra.resolvedTargetUrl);
    }
    if (extra?.resolvedTargetType !== undefined) {
      query += ', resolved_target_type = ?';
      params.push(extra.resolvedTargetType);
    }
    if (extra?.resolvedTargetTitle !== undefined) {
      query += ', resolved_target_title = ?';
      params.push(extra.resolvedTargetTitle);
    }

    query += ' WHERE task_id = ?';
    params.push(taskId);
    this.db.prepare(query).run(...params);
  }

  public setCampaignStatus(campaignId: string, status: OutreachCampaignRecord['status']): boolean {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const res = this.db
        .prepare('UPDATE outreach_campaigns SET status = ?, updated_at = ? WHERE campaign_id = ?')
        .run(status, now, campaignId);
      if (res.changes === 0) return false;

      if (status === 'cancelled') {
        this.db
          .prepare(
            "UPDATE outreach_tasks SET status = 'cancelled', error_message = 'CANCELLED_BY_USER' WHERE campaign_id = ? AND status = 'scheduled'"
          )
          .run(campaignId);
      }
      return true;
    })();
  }

  public syncCampaignCompletion(campaignId: string): void {
    const campaign = this.getCampaignById(campaignId);
    if (!campaign || campaign.status !== 'running') return;
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS remaining FROM outreach_tasks WHERE campaign_id = ? AND status IN ('scheduled', 'sending')"
      )
      .get(campaignId) as { remaining: number } | undefined;
    if (!row || row.remaining === 0) {
      this.db
        .prepare("UPDATE outreach_campaigns SET status = 'completed', updated_at = ? WHERE campaign_id = ?")
        .run(new Date().toISOString(), campaignId);
    }
  }

  public cancelAllPendingOutreachTasks(reason: string = 'EMERGENCY_STOPPED'): number {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const res = this.db
        .prepare("UPDATE outreach_tasks SET status = 'cancelled', error_message = ? WHERE status = 'scheduled'")
        .run(reason);
      this.db
        .prepare("UPDATE outreach_campaigns SET status = 'cancelled', updated_at = ? WHERE status IN ('running', 'paused')")
        .run(now);
      return res.changes;
    })();
  }

  public getPendingCount(): number {
    try {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM outreach_tasks t
           INNER JOIN outreach_campaigns c ON c.campaign_id = t.campaign_id
           WHERE c.status IN ('running', 'paused') AND t.status = 'scheduled'`
        )
        .get() as { cnt: number } | undefined;
      return row?.cnt || 0;
    } catch {
      return 0;
    }
  }

  public getSentCountSince(sinceIso: string): number {
    try {
      const row = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM outreach_tasks WHERE status IN ('sent', 'sending', 'submitted_moderation_pending', 'uncertain_send_state') AND COALESCE(sent_at, created_at) >= ?"
        )
        .get(sinceIso) as { cnt: number } | undefined;
      return row?.cnt || 0;
    } catch {
      return 0;
    }
  }
}

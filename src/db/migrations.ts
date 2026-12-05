import { AppDatabase } from './database';

export function runMigrations(db: AppDatabase): void {
  // Ensure schema_version table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const getCurrentVersion = (): number => {
    const row = db.prepare('SELECT MAX(version) as ver FROM schema_version').get() as { ver: number | null } | undefined;
    return row?.ver || 0;
  };

  let currentVersion = getCurrentVersion();

  if (currentVersion < 1) {
    db.transaction(() => {
      // 1. comments table
      db.exec(`
        CREATE TABLE IF NOT EXISTS comments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          steam_comment_id TEXT NOT NULL UNIQUE,
          commenter_steam_id TEXT NOT NULL,
          commenter_name TEXT,
          commenter_profile_url TEXT NOT NULL,
          content TEXT NOT NULL,
          content_hash TEXT,
          language TEXT,
          classification TEXT,
          classification_confidence REAL,
          reply_source TEXT,
          reply TEXT,
          status TEXT NOT NULL DEFAULT 'detected',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          replied_at TEXT,
          error_message TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(status);
        CREATE INDEX IF NOT EXISTS idx_comments_commenter ON comments(commenter_steam_id);
      `);

      // 2. reply_tasks table
      db.exec(`
        CREATE TABLE IF NOT EXISTS reply_tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL UNIQUE,
          steam_comment_id TEXT NOT NULL UNIQUE,
          target_steam_id TEXT NOT NULL,
          target_profile_url TEXT NOT NULL,
          reply_text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'scheduled',
          scheduled_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reply_tasks_status ON reply_tasks(status);
        CREATE INDEX IF NOT EXISTS idx_reply_tasks_sched ON reply_tasks(scheduled_at);
      `);

      // 3. holiday_messages table
      db.exec(`
        CREATE TABLE IF NOT EXISTS holiday_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          holiday_id TEXT NOT NULL,
          steam_id TEXT NOT NULL,
          profile_url TEXT NOT NULL,
          message TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'scheduled',
          scheduled_at TEXT NOT NULL,
          sent_at TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(holiday_id, steam_id)
        );
        CREATE INDEX IF NOT EXISTS idx_holiday_sched ON holiday_messages(scheduled_at, status);
      `);

      // 4. interaction_users table
      db.exec(`
        CREATE TABLE IF NOT EXISTS interaction_users (
          steam_id TEXT PRIMARY KEY,
          profile_url TEXT NOT NULL,
          display_name TEXT,
          first_seen_at TEXT NOT NULL,
          last_interaction_at TEXT NOT NULL,
          interaction_count INTEGER NOT NULL DEFAULT 1,
          language TEXT,
          spam_count INTEGER NOT NULL DEFAULT 0,
          replied_count INTEGER NOT NULL DEFAULT 0,
          blacklisted INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_interaction_last ON interaction_users(last_interaction_at);
      `);

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        1,
        new Date().toISOString()
      );
    })();
    currentVersion = getCurrentVersion();
  }

  if (currentVersion < 2) {
    db.transaction(() => {
      // 5. nickname_memory table
      db.exec(`
        CREATE TABLE IF NOT EXISTS nickname_memory (
          steam_id TEXT PRIMARY KEY,
          original_name TEXT NOT NULL,
          preferred_name TEXT NOT NULL,
          source TEXT NOT NULL,
          confidence REAL NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_nickname_memory_updated ON nickname_memory(updated_at);
      `);

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        2,
        new Date().toISOString()
      );
    })();
    currentVersion = getCurrentVersion();
  }

  if (currentVersion < 3) {
    db.transaction(() => {
      // 6. comment_monitor_state table for incremental catch-up cursor persistence
      db.exec(`
        CREATE TABLE IF NOT EXISTS comment_monitor_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_seen_comment_id TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT OR IGNORE INTO comment_monitor_state (id, last_seen_comment_id, updated_at) VALUES (1, NULL, CURRENT_TIMESTAMP);
      `);

      // Add network retry and UNCERTAIN verification tracking columns safely
      const tableInfo = db.prepare("PRAGMA table_info(reply_tasks)").all() as Array<{ name: string }>;
      const existingCols = new Set(tableInfo.map(c => c.name));

      if (!existingCols.has('transport_retry_count')) {
        db.exec("ALTER TABLE reply_tasks ADD COLUMN transport_retry_count INTEGER NOT NULL DEFAULT 0;");
      }
      if (!existingCols.has('uncertain_resend_count')) {
        db.exec("ALTER TABLE reply_tasks ADD COLUMN uncertain_resend_count INTEGER NOT NULL DEFAULT 0;");
      }
      if (!existingCols.has('uncertain_verify_count')) {
        db.exec("ALTER TABLE reply_tasks ADD COLUMN uncertain_verify_count INTEGER NOT NULL DEFAULT 0;");
      }
      if (!existingCols.has('uncertain_last_checked_at')) {
        db.exec("ALTER TABLE reply_tasks ADD COLUMN uncertain_last_checked_at TEXT;");
      }
      if (!existingCols.has('reply_fingerprint')) {
        db.exec("ALTER TABLE reply_tasks ADD COLUMN reply_fingerprint TEXT;");
      }

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        3,
        new Date().toISOString()
      );
    })();
    currentVersion = getCurrentVersion();
  }

  if (currentVersion < 4) {
    db.transaction(() => {
      // Missing query-critical indexes for O(log N) stats, rate limiting, and recovery scans
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_comments_replied_at ON comments(replied_at);
        CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments(created_at);
        CREATE INDEX IF NOT EXISTS idx_comments_status_error ON comments(status, error_message);
        CREATE INDEX IF NOT EXISTS idx_reply_tasks_completed_at ON reply_tasks(completed_at);
        CREATE INDEX IF NOT EXISTS idx_reply_tasks_status_checked ON reply_tasks(status, uncertain_last_checked_at);
      `);

      // Separate moderation NOT_FOUND counter from uncertain_verify_count
      const taskCols = new Set(
        (db.prepare('PRAGMA table_info(reply_tasks)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!taskCols.has('moderation_not_found_count')) {
        db.exec('ALTER TABLE reply_tasks ADD COLUMN moderation_not_found_count INTEGER NOT NULL DEFAULT 0;');
      }

      // Explicit baseline_completed flag on comment_monitor_state to prevent crash-induced mass historical replies
      const monCols = new Set(
        (db.prepare('PRAGMA table_info(comment_monitor_state)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!monCols.has('baseline_completed')) {
        db.exec('ALTER TABLE comment_monitor_state ADD COLUMN baseline_completed INTEGER NOT NULL DEFAULT 0;');
      }
      const existingCountRow = db.prepare('SELECT COUNT(*) as cnt FROM comments').get() as { cnt: number } | undefined;
      if ((existingCountRow?.cnt || 0) > 0) {
        db.prepare('UPDATE comment_monitor_state SET baseline_completed = 1, updated_at = ? WHERE id = 1').run(
          new Date().toISOString()
        );
      }

      // Add error_message to holiday_messages so failed/uncertain holiday messages never infinite-loop
      const holCols = new Set(
        (db.prepare('PRAGMA table_info(holiday_messages)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!holCols.has('error_message')) {
        db.exec('ALTER TABLE holiday_messages ADD COLUMN error_message TEXT;');
      }

      // Add favorite flag to interaction_users for real blacklist/favorites management
      const userCols = new Set(
        (db.prepare('PRAGMA table_info(interaction_users)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!userCols.has('favorite')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;');
      }

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        4,
        new Date().toISOString()
      );
    })();
    currentVersion = getCurrentVersion();
  }

  if (currentVersion < 5) {
    db.transaction(() => {
      // Extend nickname_memory for profile-wall nickname inference metadata
      const nmCols = new Set(
        (db.prepare('PRAGMA table_info(nickname_memory)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!nmCols.has('inferred_name')) {
        db.exec('ALTER TABLE nickname_memory ADD COLUMN inferred_name TEXT;');
      }
      if (!nmCols.has('inferred_confidence')) {
        db.exec('ALTER TABLE nickname_memory ADD COLUMN inferred_confidence REAL NOT NULL DEFAULT 0;');
      }
      if (!nmCols.has('inferred_evidence')) {
        db.exec('ALTER TABLE nickname_memory ADD COLUMN inferred_evidence TEXT;');
      }
      if (!nmCols.has('inferred_status')) {
        db.exec("ALTER TABLE nickname_memory ADD COLUMN inferred_status TEXT NOT NULL DEFAULT 'none';");
      }
      if (!nmCols.has('inferred_at')) {
        db.exec('ALTER TABLE nickname_memory ADD COLUMN inferred_at TEXT;');
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_nickname_memory_inferred_status ON nickname_memory(inferred_status);
        CREATE INDEX IF NOT EXISTS idx_interaction_count ON interaction_users(interaction_count);
      `);

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        5,
        new Date().toISOString()
      );
    })();
    currentVersion = getCurrentVersion();
  }

  if (currentVersion < 6) {
    db.transaction(() => {
      // 1. Monitored own Artwork / Screenshot / PublishedFile comment boards
      db.exec(`
        CREATE TABLE IF NOT EXISTS monitored_boards (
          board_key TEXT PRIMARY KEY,
          board_type TEXT NOT NULL DEFAULT 'published_file',
          published_file_id TEXT NOT NULL UNIQUE,
          owner_steam_id TEXT NOT NULL,
          url TEXT NOT NULL,
          title TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_seen_comment_id TEXT,
          baseline_completed INTEGER NOT NULL DEFAULT 0,
          last_polled_at TEXT,
          total_comments_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_monitored_boards_enabled ON monitored_boards(enabled);
      `);

      // 2. Dormant frequent-friends batch outreach campaigns & staggered tasks
      db.exec(`
        CREATE TABLE IF NOT EXISTS outreach_campaigns (
          campaign_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          templates_json TEXT NOT NULL,
          use_ai_variation INTEGER NOT NULL DEFAULT 0,
          min_delay_sec INTEGER NOT NULL DEFAULT 90,
          max_delay_sec INTEGER NOT NULL DEFAULT 240,
          total_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'running',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS outreach_tasks (
          task_id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          steam_id TEXT NOT NULL,
          profile_url TEXT NOT NULL,
          display_name TEXT,
          nickname_used TEXT,
          message_text TEXT NOT NULL,
          resolved_target_url TEXT,
          resolved_target_type TEXT,
          resolved_target_title TEXT,
          status TEXT NOT NULL DEFAULT 'scheduled',
          scheduled_at TEXT NOT NULL,
          sent_at TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outreach_tasks_status_sched ON outreach_tasks(status, scheduled_at);
        CREATE INDEX IF NOT EXISTS idx_outreach_tasks_campaign ON outreach_tasks(campaign_id);
        CREATE INDEX IF NOT EXISTS idx_outreach_tasks_steam ON outreach_tasks(steam_id, created_at);
      `);

      // 3. Extend comments with source board attribution
      const commentCols = new Set(
        (db.prepare('PRAGMA table_info(comments)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!commentCols.has('source_board_key')) {
        db.exec("ALTER TABLE comments ADD COLUMN source_board_key TEXT NOT NULL DEFAULT 'profile';");
      }
      if (!commentCols.has('source_board_title')) {
        db.exec('ALTER TABLE comments ADD COLUMN source_board_title TEXT;');
      }

      // 4. Extend reply_tasks with resolved delivery target (profile vs redirected PublishedFile)
      const taskCols = new Set(
        (db.prepare('PRAGMA table_info(reply_tasks)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!taskCols.has('resolved_target_url')) {
        db.exec('ALTER TABLE reply_tasks ADD COLUMN resolved_target_url TEXT;');
      }
      if (!taskCols.has('resolved_target_type')) {
        db.exec('ALTER TABLE reply_tasks ADD COLUMN resolved_target_type TEXT;');
      }
      if (!taskCols.has('resolved_target_title')) {
        db.exec('ALTER TABLE reply_tasks ADD COLUMN resolved_target_title TEXT;');
      }

      // 5. Extend interaction_users with cached redirect board & last outreach timestamp
      const userCols = new Set(
        (db.prepare('PRAGMA table_info(interaction_users)').all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!userCols.has('redirect_board_url')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN redirect_board_url TEXT;');
      }
      if (!userCols.has('redirect_board_owner')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN redirect_board_owner TEXT;');
      }
      if (!userCols.has('redirect_board_file_id')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN redirect_board_file_id TEXT;');
      }
      if (!userCols.has('redirect_board_title')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN redirect_board_title TEXT;');
      }
      if (!userCols.has('redirect_board_checked_at')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN redirect_board_checked_at TEXT;');
      }
      if (!userCols.has('last_outreach_at')) {
        db.exec('ALTER TABLE interaction_users ADD COLUMN last_outreach_at TEXT;');
      }

      db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
        6,
        new Date().toISOString()
      );
    })();
  }
}


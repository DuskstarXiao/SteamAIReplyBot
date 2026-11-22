import * as fs from 'fs';
import * as path from 'path';
import { TaskScheduler } from '../scheduler/taskScheduler';
import { AppDatabase } from '../db/database';
import { ReplyTasksRepository } from '../db/repositories/replyTasks';
import { CommentsRepository } from '../db/repositories/comments';
import { RuntimeControl } from '../config/runtimeControl';
import { BotConfig } from '../config/schema';
import { getConfigPath } from '../utils/paths';
import { VisualReplyLibrary, VisualReplyItem, VisualItemType } from '../reply/visualLibrary';
import { KnowledgeStore } from '../profile/knowledgeStore';
import { WindowsServiceHelper } from '../utils/service';

import { HolidayRepository } from '../db/repositories/holiday';
import { createZipArchive, ZipEntry } from '../utils/zip';
import { sanitizeDiagnosticText, sanitizeDiagnosticObject } from '../utils/sanitizer';
import { getLogsDir, getAppRoot } from '../utils/paths';
import { SteamNetworkDiagnostics } from '../steam/networkDiagnostics';

export interface ApiContext {
  scheduler?: TaskScheduler;
  db: AppDatabase;
  config: BotConfig;
  logger: any;
  onShutdown?: () => Promise<void>;
}

export class ApiRouter {
  private replyTasksRepo: ReplyTasksRepository;
  private commentsRepo: CommentsRepository;
  private holidayRepo: HolidayRepository;
  private isLoginInProgress: boolean = false;
  private fallbackVisualLibrary: VisualReplyLibrary | null = null;

  constructor(private ctx: ApiContext) {
    this.replyTasksRepo = new ReplyTasksRepository(this.ctx.db);
    this.commentsRepo = new CommentsRepository(this.ctx.db);
    this.holidayRepo = new HolidayRepository(this.ctx.db);
  }

  public async handleRequest(reqUrl: URL, method: string, body?: any): Promise<{ status: number; data: any; headers?: Record<string, string>; rawBody?: Buffer }> {
    const pathname = reqUrl.pathname;

    try {
      // 1. GET /api/status
      if (pathname === '/api/status' && method === 'GET') {
        const rc = RuntimeControl.load();
        const todayStr = new Date().toISOString().substring(0, 10);
        const holidayReplies = this.holidayRepo.getCountSentToday(todayStr);
        const todayStats = this.commentsRepo.getStatsToday(holidayReplies);
        const summary = this.ctx.scheduler
          ? this.ctx.scheduler.getStatusSummary()
          : {
              isRunning: false,
              botMode: rc.mode,
              lifecycleState: rc.lifecycleState,
              browserState: 'RELEASED',
              lastError: rc.lastError || null,
              botEnabled: rc.botEnabled,
              emergencyStop: rc.emergencyStop,
              sessionState: 'unknown',
              accountName: null,
              lastPolledAt: null,
              nextPolledAt: null,
              lastSendResult: null,
              uptimeSeconds: 0,
              memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
              stats: {
                ...todayStats,
                holidayReplies: holidayReplies
              }
            };
        return { status: 200, data: { success: true, loginInProgress: this.isLoginInProgress, ...summary } };
      }

      // 2. GET /api/session
      if (pathname === '/api/session' && method === 'GET') {
        if (!this.ctx.scheduler?.sessionManager) {
          return {
            status: 200,
            data: {
              success: true,
              loginInProgress: this.isLoginInProgress,
              health: {
                valid: false,
                status: 'SESSION_INVALID',
                reason: 'SESSION_MANAGER_UNAVAILABLE'
              }
            }
          };
        }
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        const sm: any = this.ctx.scheduler.sessionManager;
        const loginActive = Boolean(this.isLoginInProgress || this.ctx.scheduler.isInteractiveLoginActive);
        let health = (!forceRefresh && typeof sm.getCachedHealthSnapshot === 'function')
          ? sm.getCachedHealthSnapshot()
          : null;
        if (!health && loginActive) {
          health = typeof sm.getCachedHealthSnapshot === 'function'
            ? sm.getCachedHealthSnapshot()
            : null;
          if (!health) {
            health = {
              valid: false,
              status: 'HEALTH_CHECK_UNAVAILABLE',
              steamId64: null,
              accountName: null,
              profileUrl: null,
              hasSessionIdCookie: false,
              hasSteamLoginSecure: false,
              redirectedToLogin: false,
              reason: 'INTERACTIVE_LOGIN_IN_PROGRESS',
              checkedAt: new Date().toISOString()
            };
          }
        } else if (!health) {
          health = await this.ctx.scheduler.sessionManager.checkSessionHealth();
          if (typeof (this.ctx.scheduler as any).syncSessionStateFromHealth === 'function') {
            (this.ctx.scheduler as any).syncSessionStateFromHealth(health);
          }
        } else if (typeof (this.ctx.scheduler as any).syncSessionStateFromHealth === 'function') {
          (this.ctx.scheduler as any).syncSessionStateFromHealth(health);
        }
        return { status: 200, data: { success: true, loginInProgress: loginActive, health } };
      }

      // 3. GET /api/stats
      if (pathname === '/api/stats' && method === 'GET') {
        const todayStr = new Date().toISOString().substring(0, 10);
        const holidayReplies = this.holidayRepo.getCountSentToday(todayStr);
        const todayStats = this.commentsRepo.getStatsToday(holidayReplies);
        const farFutureIso = new Date(Date.now() + 86400000 * 365).toISOString();
        const pendingCount = typeof (this.replyTasksRepo as any).getPendingScheduledTasksCount === 'function'
          ? (this.replyTasksRepo as any).getPendingScheduledTasksCount()
          : this.replyTasksRepo.getPendingScheduledTasks(farFutureIso).length;
        const uncertainCount = typeof this.replyTasksRepo.getUncertainTasksCount === 'function'
          ? this.replyTasksRepo.getUncertainTasksCount()
          : this.replyTasksRepo.getUncertainTasks().length;
        const waitingForLoginCount = this.replyTasksRepo.getWaitingForLoginTasksCount();

        return {
          status: 200,
          data: {
            success: true,
            todayStats: {
              ...todayStats,
              holidayReplies
            },
            pendingCount,
            uncertainCount,
            waitingForLoginCount
          }
        };
      }

      // 4. GET /api/tasks
      if (pathname === '/api/tasks' && method === 'GET') {
        const statusFilter = reqUrl.searchParams.get('status') || 'all';
        const limitParam = parseInt(reqUrl.searchParams.get('limit') || '50', 10);
        const limit = isNaN(limitParam) ? 50 : Math.min(Math.max(limitParam, 1), 200);

        let totalCommentsCount = 0;
        let recentComments: any[] = [];
        try {
          totalCommentsCount = this.commentsRepo.getTotalCount();
          if (totalCommentsCount > 0 && (statusFilter === 'all' || statusFilter === 'recent_comments')) {
            recentComments = this.ctx.db
              .prepare(
                'SELECT steam_comment_id, commenter_steam_id, commenter_name, commenter_profile_url, content, classification, reply_source, reply, status, created_at, error_message FROM comments ORDER BY id DESC LIMIT ?'
              )
              .all(statusFilter === 'recent_comments' ? limit : 20);
          }
        } catch {}

        const tasks = statusFilter === 'recent_comments'
          ? recentComments.map((c: any) => ({
              task_id: c.steam_comment_id,
              steam_comment_id: c.steam_comment_id,
              target_steam_id: c.commenter_steam_id,
              target_profile_url: c.commenter_profile_url,
              commenter_name: c.commenter_name,
              comment_content: c.content,
              classification: c.classification || 'comment',
              reply_source: c.reply_source || 'MONITOR',
              reply_text: c.reply || (c.error_message ? `[${c.error_message}]` : ''),
              task_status: c.status || 'detected',
              created_at: c.created_at,
              error_message: c.error_message || null,
              is_comment_only: true
            }))
          : this.replyTasksRepo.getRecentTasksDetailed(limit, statusFilter);

        const statusSummary =
          this.ctx.scheduler && typeof this.ctx.scheduler.getStatusSummary === 'function'
            ? this.ctx.scheduler.getStatusSummary()
            : null;
        return {
          status: 200,
          data: {
            success: true,
            count: tasks.length,
            tasks,
            totalCommentsCount,
            recentComments,
            botEnabled: statusSummary?.botEnabled ?? Boolean(this.ctx.config.BOT_ENABLED),
            botMode: statusSummary?.botMode || null,
            sessionState: statusSummary?.sessionState || null,
            lastPolledAt: statusSummary?.lastPolledAt || null,
            lastError: statusSummary?.lastError || null
          }
        };
      }

      // 5. GET /api/logs
      if (pathname === '/api/logs' && method === 'GET') {
        const limitParam = parseInt(reqUrl.searchParams.get('limit') || '100', 10);
        const limit = isNaN(limitParam) ? 100 : Math.min(Math.max(limitParam, 1), 500);

        const logs = this.ctx.logger.getRecentLogs
          ? this.ctx.logger.getRecentLogs(limit)
          : [];

        return { status: 200, data: { success: true, count: logs.length, logs } };
      }

      // 6. GET /api/config (DeepSeek API Key & Proxy Password strictly masked)
      if (pathname === '/api/config' && method === 'GET') {
        const safeConfig = { ...this.ctx.config };
        if (safeConfig.DEEPSEEK_API_KEY) {
          const raw = safeConfig.DEEPSEEK_API_KEY.trim();
          if (raw.length > 8) {
            safeConfig.DEEPSEEK_API_KEY = `${raw.substring(0, 3)}****${raw.substring(raw.length - 4)}`;
          } else if (raw.length > 0) {
            safeConfig.DEEPSEEK_API_KEY = '****';
          }
        }
        if (safeConfig.PROXY_PASSWORD) {
          safeConfig.PROXY_PASSWORD = '****';
        }
        return { status: 200, data: { success: true, config: safeConfig } };
      }

      // 7. POST /api/config
      if (pathname === '/api/config' && method === 'POST') {
        if (!body || typeof body !== 'object') {
          return { status: 400, data: { success: false, error: 'Invalid configuration payload' } };
        }

        // Mask Protection: never overwrite real secret with masked placeholder
        if (body.DEEPSEEK_API_KEY !== undefined) {
          const keyStr = String(body.DEEPSEEK_API_KEY).trim();
          if (!keyStr || keyStr.includes('****') || keyStr.includes('***')) {
            delete body.DEEPSEEK_API_KEY;
          }
        }
        if (body.PROXY_PASSWORD !== undefined) {
          const passStr = String(body.PROXY_PASSWORD).trim();
          if (passStr.includes('****') || passStr.includes('***')) {
            delete body.PROXY_PASSWORD;
          }
        }

        const allowedKeys = [
          'STEAM_PROFILE_URL',
          'DEEPSEEK_API_KEY',
          'DEEPSEEK_MODEL',
          'DEEPSEEK_BASE_URL',
          'CHECK_INTERVAL_MIN_SECONDS',
          'CHECK_INTERVAL_MAX_SECONDS',
          'MIN_REPLY_DELAY_SECONDS',
          'MAX_REPLY_DELAY_SECONDS',
          'MAX_REPLIES_PER_HOUR',
          'MAX_REPLIES_PER_DAY',
          'MAX_HOLIDAY_MESSAGES_PER_DAY',
          'HOLIDAY_ACTIVE_DAYS',
          'HOLIDAY_SEND_START',
          'HOLIDAY_SEND_END',
          'DEFAULT_LANGUAGE',
          'HEADLESS',
          'DRY_RUN',
          'PROXY_SERVER',
          'PROXY_BYPASS',
          'PROXY_USERNAME',
          'PROXY_PASSWORD',
          'BROWSER_HOST_RESOLVER_RULES',
          'STEAM_TIMEOUT_MS'
        ];

        if (body.PROXY_SERVER !== undefined) {
          const rawProxy = String(body.PROXY_SERVER).trim();
          body.PROXY_SERVER = rawProxy ? (rawProxy.includes('://') ? rawProxy : `http://${rawProxy}`) : '';
        }

        const updated: any = {};
        for (const key of allowedKeys) {
          if (body[key] !== undefined) {
            updated[key] = body[key];
            (this.ctx.config as any)[key] = body[key];
          }
        }

        const networkKeysTouched =
          updated.PROXY_SERVER !== undefined ||
          updated.PROXY_BYPASS !== undefined ||
          updated.PROXY_USERNAME !== undefined ||
          updated.PROXY_PASSWORD !== undefined ||
          updated.BROWSER_HOST_RESOLVER_RULES !== undefined;
        let browserRestarted = false;

        if (
          this.ctx.scheduler?.browserManager &&
          typeof this.ctx.scheduler.browserManager.updateNetworkOptions === 'function' &&
          networkKeysTouched
        ) {
          const optionsChanged = this.ctx.scheduler.browserManager.updateNetworkOptions({
            proxyServer: this.ctx.config.PROXY_SERVER,
            proxyBypass: this.ctx.config.PROXY_BYPASS,
            proxyUsername: this.ctx.config.PROXY_USERNAME,
            proxyPassword: this.ctx.config.PROXY_PASSWORD,
            hostResolverRules: this.ctx.config.BROWSER_HOST_RESOLVER_RULES
          });
          const shouldRestart = optionsChanged !== false;
          if (
            shouldRestart &&
            typeof this.ctx.scheduler.browserManager.isContextActive === 'function' &&
            this.ctx.scheduler.browserManager.isContextActive() &&
            typeof this.ctx.scheduler.browserManager.resetContext === 'function'
          ) {
            try {
              await this.ctx.scheduler.browserManager.resetContext();
              browserRestarted = true;
              this.ctx.logger.info('BROWSER_RESTARTED_FOR_NETWORK_CONFIG', {
                proxyServer: this.ctx.config.PROXY_SERVER ? '(configured)' : '(direct)'
              });
            } catch (restartErr: any) {
              this.ctx.logger.warn('BROWSER_RESTART_FOR_NETWORK_FAILED', {
                error: restartErr?.message || String(restartErr)
              });
            }
          }
        }

        // Save to config.json
        const configJsonPath = getConfigPath();
        try {
          let existing: any = {};
          if (fs.existsSync(configJsonPath)) {
            existing = JSON.parse(fs.readFileSync(configJsonPath, 'utf8'));
          }
          const merged = { ...existing, ...updated };
          const configDir = path.dirname(configJsonPath);
          if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
          fs.writeFileSync(configJsonPath, JSON.stringify(merged, null, 2), 'utf8');
        } catch (e: any) {
          return { status: 500, data: { success: false, error: `Failed to save config.json: ${e.message}` } };
        }

        this.ctx.logger.info('CONFIG_UPDATED_VIA_API', { keys: Object.keys(updated), browserRestarted });
        return { status: 200, data: { success: true, browserRestarted, updatedConfig: this.ctx.config } };
      }

      // 8. Control Actions: /api/bot/*
      if (pathname === '/api/bot/start' && method === 'POST') {
        RuntimeControl.update({ botEnabled: true, emergencyStop: false });
        this.ctx.logger.info('BOT_STARTED_VIA_API');
        if (this.ctx.scheduler && typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
          this.ctx.scheduler.requestImmediatePoll();
        }
        return { status: 200, data: { success: true, botEnabled: true, emergencyStop: false } };
      }

      if (pathname === '/api/bot/pause' && method === 'POST') {
        RuntimeControl.update({ botEnabled: false });
        this.ctx.logger.info('BOT_PAUSED_VIA_API');
        return { status: 200, data: { success: true, botEnabled: false, emergencyStop: false } };
      }

      if (pathname === '/api/bot/emergency-stop' && method === 'POST') {
        RuntimeControl.update({ emergencyStop: true });
        this.ctx.logger.warn('EMERGENCY_STOP_TRIGGERED_VIA_API');
        return { status: 200, data: { success: true, emergencyStop: true } };
      }

      if (pathname === '/api/bot/mode' && method === 'POST') {
        const targetMode = body?.mode;
        if (!targetMode || !['LOCAL_ONLY', 'AI_ENHANCED', 'DISABLED'].includes(targetMode)) {
          return { status: 400, data: { success: false, error: `Invalid mode: ${targetMode}. Must be LOCAL_ONLY, AI_ENHANCED, or DISABLED.` } };
        }
        if (this.ctx.scheduler) {
          this.ctx.scheduler.setBotMode(targetMode);
        } else {
          RuntimeControl.update({ mode: targetMode });
        }
        this.ctx.logger.info('BOT_MODE_UPDATED_VIA_API', { mode: targetMode });
        return { status: 200, data: { success: true, mode: targetMode, botEnabled: targetMode !== 'DISABLED' } };
      }

      if (pathname === '/api/bot/stop' && method === 'POST') {
        if (!this.ctx.scheduler) {
          return { status: 503, data: { success: false, error: 'TaskScheduler not available' } };
        }
        const result = await this.ctx.scheduler.stopBot();
        this.ctx.logger.info('BOT_STOPPED_VIA_API', { result });
        return {
          status: 200,
          data: {
            success: result.success,
            message: result.message,
            lifecycleState: this.ctx.scheduler.lifecycleState,
            browserState: this.ctx.scheduler.getBrowserState()
          }
        };
      }

      if (pathname === '/api/bot/exit' && method === 'POST') {
        this.ctx.logger.warn('PROCESS_EXIT_REQUESTED_VIA_API', 'Full graceful process termination requested');
        // Trigger asynchronous shutdown after responding to client
        setTimeout(async () => {
          if (this.ctx.onShutdown) {
            await this.ctx.onShutdown();
          } else {
            if (this.ctx.scheduler) {
              await this.ctx.scheduler.stop();
            }
            process.exit(0);
          }
        }, 500);

        return {
          status: 200,
          data: {
            success: true,
            message: '程序正在完全退出... 调度器已停止，Playwright 浏览器已关闭，系统锁已释放。'
          }
        };
      }

      if (pathname === '/api/bot/resume' && method === 'POST') {
        RuntimeControl.update({ botEnabled: true, emergencyStop: false });
        this.ctx.logger.info('BOT_RESUMED_VIA_API');

        if (!this.ctx.scheduler) {
          return {
            status: 200,
            data: {
              success: true,
              botEnabled: true,
              emergencyStop: false,
              message: 'Bot resumed.'
            }
          };
        }

        let result: { success: boolean; message?: string } = { success: true, message: 'Bot successfully resumed.' };
        if (
          this.ctx.scheduler.lifecycleState === 'STOPPED' ||
          this.ctx.scheduler.lifecycleState === 'ERROR' ||
          !(this.ctx.scheduler as any).isRunning
        ) {
          result = await this.ctx.scheduler.resumeBot();
        } else {
          if (typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
            this.ctx.scheduler.requestImmediatePoll();
          }
        }

        return {
          status: result.success ? 200 : 500,
          data: {
            success: result.success,
            message: result.message,
            botEnabled: true,
            emergencyStop: false,
            botMode: this.ctx.scheduler.botMode,
            lifecycleState: this.ctx.scheduler.lifecycleState,
            browserState: typeof this.ctx.scheduler.getBrowserState === 'function' ? this.ctx.scheduler.getBrowserState() : 'RELEASED',
            lastError: this.ctx.scheduler.lastError
          }
        };
      }

      // 8.5 Autostart Endpoints
      if (pathname === '/api/autostart/status' && method === 'GET') {
        const status = WindowsServiceHelper.getAutostartStatus();
        return { status: 200, data: { success: true, ...status } };
      }

      if (pathname === '/api/autostart/enable' && method === 'POST') {
        const trigger = body?.trigger === 'ONLOGON' ? 'ONLOGON' : 'ONSTART';
        const result = WindowsServiceHelper.enableAutostart({ trigger });
        return { status: result.success ? 200 : 500, data: result };
      }

      if (pathname === '/api/autostart/disable' && method === 'POST') {
        const result = WindowsServiceHelper.disableAutostart();
        return { status: result.success ? 200 : 500, data: result };
      }

      // 9. Session Actions: /api/session/*
      if (pathname === '/api/session/check' && method === 'POST') {
        if (!this.ctx.scheduler?.sessionManager) {
          return { status: 503, data: { success: false, error: 'SessionManager not available' } };
        }
        if (this.isLoginInProgress || this.ctx.scheduler.isInteractiveLoginActive) {
          const sm: any = this.ctx.scheduler.sessionManager;
          const cached = typeof sm.getCachedHealthSnapshot === 'function' ? sm.getCachedHealthSnapshot() : null;
          return {
            status: 200,
            data: {
              success: true,
              health: cached || {
                valid: false,
                status: 'HEALTH_CHECK_UNAVAILABLE',
                steamId64: null,
                accountName: null,
                profileUrl: null,
                hasSessionIdCookie: false,
                hasSteamLoginSecure: false,
                redirectedToLogin: false,
                reason: 'INTERACTIVE_LOGIN_IN_PROGRESS',
                checkedAt: new Date().toISOString()
              }
            }
          };
        }
        this.ctx.logger.info('SESSION_CHECK_TRIGGERED_VIA_API');
        const health = await this.ctx.scheduler.sessionManager.checkSessionHealth();
        if (typeof (this.ctx.scheduler as any).syncSessionStateFromHealth === 'function') {
          (this.ctx.scheduler as any).syncSessionStateFromHealth(health);
        }
        return { status: 200, data: { success: true, health } };
      }

      if (pathname === '/api/bot/scan-now' && method === 'POST') {
        if (!this.ctx.scheduler) {
          return { status: 503, data: { success: false, error: 'TaskScheduler not available' } };
        }
        if (this.isLoginInProgress || this.ctx.scheduler.isInteractiveLoginActive) {
          return { status: 409, data: { success: false, error: 'Steam 登录窗口正在操作中，请先完成登录后再扫描。' } };
        }
        if (typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
          this.ctx.scheduler.requestImmediatePoll();
        }
        this.ctx.logger.info('MANUAL_SCAN_TRIGGERED_VIA_API');
        return { status: 200, data: { success: true, message: '已触发立即扫描 Steam 留言板，请稍候几秒刷新队列。' } };
      }

      if (pathname === '/api/session/login' && method === 'POST') {
        if (!this.ctx.scheduler) {
          return { status: 503, data: { success: false, error: 'TaskScheduler not available' } };
        }
        if (this.isLoginInProgress || this.ctx.scheduler.isInteractiveLoginActive) {
          return {
            status: 409,
            data: {
              success: false,
              alreadyInProgress: true,
              message: 'Steam 登录窗口已打开，请完成登录。'
            }
          };
        }

        this.isLoginInProgress = true;
        this.ctx.logger.info('INTERACTIVE_LOGIN_TRIGGERED_VIA_API');
        
        // Launch interactive login workflow asynchronously without blocking HTTP response
        const scheduler = this.ctx.scheduler;

        setImmediate(async () => {
          try {
            await scheduler.runInteractiveLoginWorkflow();
          } catch (err: any) {
            console.error('[API Login Error]:', err.message);
          } finally {
            this.isLoginInProgress = false;
          }
        });

        return {
          status: 200,
          data: {
            success: true,
            alreadyInProgress: false,
            message: '正在准备 Steam 登录窗口…'
          }
        };
      }

      // 10. Visual Reply Library: /api/visual-replies/*
      if (pathname === '/api/visual-replies' && method === 'GET') {
        const lib = this.getVisualLibrary();
        const typeParam = reqUrl.searchParams.get('type') as VisualItemType | null;
        const enabledParam = reqUrl.searchParams.get('enabledOnly');
        const items = lib.getAllItems({
          type: typeParam || undefined,
          enabledOnly: enabledParam === 'true'
        });
        return { status: 200, data: { success: true, count: items.length, items } };
      }

      if (pathname === '/api/visual-replies' && method === 'POST') {
        if (!body || !body.id || !body.content) {
          return { status: 400, data: { success: false, error: 'Both id and content are required' } };
        }
        const lib = this.getVisualLibrary();
        const item: VisualReplyItem = {
          id: String(body.id).trim(),
          type: (body.type || 'custom') as VisualItemType,
          content: String(body.content),
          enabled: body.enabled !== false,
          tags: Array.isArray(body.tags) ? body.tags : (typeof body.tags === 'string' ? body.tags.split(',').map((t: string) => t.trim()).filter(Boolean) : []),
          mood: Array.isArray(body.mood) ? body.mood : (typeof body.mood === 'string' ? body.mood.split(',').map((m: string) => m.trim()).filter(Boolean) : []),
          style: body.style || 'default',
          weight: typeof body.weight === 'number' && body.weight > 0 ? body.weight : 10,
          description: body.description || undefined
        };
        lib.saveItem(item, body.fileCategory);
        this.ctx.logger.info('VISUAL_REPLY_SAVED_VIA_API', { id: item.id, type: item.type });
        return { status: 200, data: { success: true, item } };
      }

      if (pathname === '/api/visual-replies/toggle' && method === 'POST') {
        if (!body || !body.id) {
          return { status: 400, data: { success: false, error: 'id is required' } };
        }
        const lib = this.getVisualLibrary();
        const updated = lib.toggleEnabled(body.id, body.enabled);
        if (!updated) {
          return { status: 404, data: { success: false, error: `Item not found: ${body.id}` } };
        }
        this.ctx.logger.info('VISUAL_REPLY_TOGGLED_VIA_API', { id: updated.id, enabled: updated.enabled });
        return { status: 200, data: { success: true, item: updated } };
      }

      if ((pathname === '/api/visual-replies' && method === 'DELETE') ||
          (pathname === '/api/visual-replies/delete' && method === 'POST') ||
          (pathname.startsWith('/api/visual-replies/') && method === 'DELETE')) {
        let targetId = body?.id || reqUrl.searchParams.get('id');
        if (!targetId && pathname.startsWith('/api/visual-replies/')) {
          const sub = pathname.replace('/api/visual-replies/', '').trim();
          if (sub && sub !== 'delete' && sub !== 'toggle') targetId = sub;
        }
        if (!targetId) {
          return { status: 400, data: { success: false, error: 'Item id is required for deletion' } };
        }
        const lib = this.getVisualLibrary();
        const deleted = lib.deleteItem(targetId);
        this.ctx.logger.info('VISUAL_REPLY_DELETED_VIA_API', { id: targetId, deleted });
        return { status: 200, data: { success: true, deleted } };
      }

      // -------------------------------------------------------------
      // Profile Analysis & Knowledge Base Endpoints
      // -------------------------------------------------------------
      if (pathname === '/api/profile-analysis/status' && method === 'GET') {
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        return { status: 200, data: { success: true, meta: store.loadMeta() } };
      }

      if (pathname === '/api/profile-analysis/snapshot' && method === 'GET') {
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        const snapshot = store.loadSnapshot();
        return { status: 200, data: { success: true, snapshot } };
      }

      if (pathname === '/api/profile-analysis/knowledge' && method === 'GET') {
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        return { status: 200, data: { success: true, knowledge: store.loadKnowledge() } };
      }

      if (pathname === '/api/profile-analysis/persona-suggestions' && method === 'GET') {
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        return { status: 200, data: { success: true, suggestions: store.loadPersonaSuggestions() } };
      }

      if (pathname === '/api/profile-analysis/persona' && method === 'GET') {
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        return { status: 200, data: { success: true, persona: store.loadFormalPersona() } };
      }

      if (pathname === '/api/profile-analysis/persona' && method === 'POST') {
        if (!body || typeof body !== 'object') {
          return { status: 400, data: { success: false, error: 'Invalid persona payload' } };
        }
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        store.saveFormalPersona(body);
        return { status: 200, data: { success: true, persona: store.loadFormalPersona() } };
      }

      if (pathname === '/api/profile-analysis/sync' && method === 'POST') {
        if (!this.ctx.scheduler) {
          return { status: 500, data: { success: false, error: 'TaskScheduler not available' } };
        }
        const manager = this.ctx.scheduler.profileAnalysisManager;
        if (!manager) {
          return { status: 500, data: { success: false, error: 'ProfileAnalysisManager not configured' } };
        }

        if (manager.isBusy()) {
          return {
            status: 409,
            data: {
              success: false,
              error: 'A sync or analysis job is already in progress',
              meta: manager.getStatus()
            }
          };
        }

        const browserManager = this.ctx.scheduler.browserManager;
        if (!browserManager) {
          return { status: 500, data: { success: false, error: 'SteamBrowserManager not available' } };
        }

        const knownSteamId = body?.steamId;
        // Trigger sync in background without blocking HTTP response
        manager.syncProfile(browserManager, knownSteamId).catch(err => {
          this.ctx.logger.error('PROFILE_ANALYSIS_UNCAUGHT_SYNC_ERROR', { error: err?.message || String(err) });
        });

        return {
          status: 200,
          data: {
            success: true,
            status: 'syncing',
            message: 'Profile sync job started',
            meta: manager.getStatus()
          }
        };
      }

      if (pathname === '/api/profile-analysis/analyze' && method === 'POST') {
        if (!this.ctx.scheduler) {
          return { status: 500, data: { success: false, error: 'TaskScheduler not available' } };
        }
        const manager = this.ctx.scheduler.profileAnalysisManager;
        if (!manager) {
          return { status: 500, data: { success: false, error: 'ProfileAnalysisManager not configured' } };
        }

        // Run analyze asynchronously
        const force = Boolean(body?.force);
        manager.analyzeProfile({ force });

        return {
          status: 200,
          data: {
            success: true,
            message: 'Profile analysis job started in background',
            meta: manager.getStatus()
          }
        };
      }

      if (pathname === '/api/profile-analysis/suggestions/apply' && method === 'POST') {
        if (!body || !body.id) {
          return { status: 400, data: { success: false, error: 'Suggestion id is required' } };
        }
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        const res = store.applySuggestion(body.id);
        return { status: 200, data: { ...res, persona: store.loadFormalPersona() } };
      }

      if (pathname === '/api/profile-analysis/suggestions/reject' && method === 'POST') {
        if (!body || !body.id) {
          return { status: 400, data: { success: false, error: 'Suggestion id is required' } };
        }
        const store = this.ctx.scheduler?.knowledgeStore || new KnowledgeStore();
        const res = store.rejectSuggestion(body.id);
        return { status: 200, data: res };
      }

      // 22. GET/POST /api/network/check (Probe Steam direct vs Proxy vs DeepSeek reachability)
      if (pathname === '/api/network/check' && (method === 'GET' || method === 'POST')) {
        const override = method === 'POST' && body ? {
          PROXY_SERVER: body.PROXY_SERVER !== undefined ? String(body.PROXY_SERVER).trim() : undefined,
          PROXY_USERNAME: body.PROXY_USERNAME !== undefined ? String(body.PROXY_USERNAME).trim() : undefined,
          PROXY_PASSWORD: (body.PROXY_PASSWORD !== undefined && !String(body.PROXY_PASSWORD).includes('***'))
            ? String(body.PROXY_PASSWORD).trim()
            : undefined,
          DEEPSEEK_BASE_URL: body.DEEPSEEK_BASE_URL !== undefined ? String(body.DEEPSEEK_BASE_URL).trim() : undefined
        } : undefined;
        const report = await SteamNetworkDiagnostics.runDiagnostics(this.ctx.config, override);
        return { status: 200, data: { success: true, report } };
      }

      // 23. GET /api/diagnostics/export (Sanitized zero-leakage ZIP export)
      if (pathname === '/api/diagnostics/export' && method === 'GET') {
        const zipBuffer = await this.buildDiagnosticsZip();
        const dateStr = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
        const filename = `steam-bot-diagnostics-${dateStr}.zip`;
        return {
          status: 200,
          data: null,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${filename}"`
          },
          rawBody: zipBuffer
        };
      }

      return { status: 404, data: { success: false, error: `Route not found: ${method} ${pathname}` } };
    } catch (err: any) {
      return { status: 500, data: { success: false, error: err.message || 'Internal API error' } };
    }
  }

  public async buildDiagnosticsZip(): Promise<Buffer> {
    const entries: ZipEntry[] = [];

    // 1. scheduler-summary.json (+ live health / browser telemetry)
    let summary: any = this.ctx.scheduler
      ? this.ctx.scheduler.getStatusSummary()
      : { isRunning: false, note: 'Scheduler not initialized' };
    if (this.ctx.scheduler?.browserManager && this.ctx.scheduler?.healthMonitor) {
      try {
        const bm: any = this.ctx.scheduler.browserManager;
        const pagesCount = typeof bm.getOpenPagesCount === 'function' ? bm.getOpenPagesCount() : 0;
        const chromiumRssMb = typeof bm.getChromiumMemoryMb === 'function'
          ? await bm.getChromiumMemoryMb().catch(() => 0)
          : 0;
        summary = {
          ...summary,
          healthReport: this.ctx.scheduler.healthMonitor.checkHealth(pagesCount, chromiumRssMb),
          browserTelemetry: {
            contextAgeMs: typeof bm.getContextAgeMs === 'function' ? bm.getContextAgeMs() : 0,
            chromiumPid: typeof bm.getChromiumPid === 'function' ? bm.getChromiumPid() : null,
            openPagesCount: pagesCount
          }
        };
      } catch {
        // Ignore telemetry error during export
      }
    }
    entries.push({
      path: 'scheduler-summary.json',
      content: JSON.stringify(sanitizeDiagnosticObject(summary), null, 2)
    });

    // 2. runtime-control.json
    const runtimeState = RuntimeControl.load();
    entries.push({
      path: 'runtime-control.json',
      content: JSON.stringify(sanitizeDiagnosticObject(runtimeState), null, 2)
    });

    // 3. config-summary.json (Safe config view with sensitive credentials redacted)
    const safeConfig = {
      BOT_MODE: this.ctx.config.BOT_MODE,
      BOT_ENABLED: this.ctx.config.BOT_ENABLED,
      EMERGENCY_STOP: this.ctx.config.EMERGENCY_STOP,
      DRY_RUN: this.ctx.config.DRY_RUN,
      HEADLESS: this.ctx.config.HEADLESS,
      BROWSER_MODE: this.ctx.config.BROWSER_MODE,
      CHECK_INTERVAL_MIN_SECONDS: this.ctx.config.CHECK_INTERVAL_MIN_SECONDS,
      CHECK_INTERVAL_MAX_SECONDS: this.ctx.config.CHECK_INTERVAL_MAX_SECONDS,
      MIN_REPLY_DELAY_SECONDS: this.ctx.config.MIN_REPLY_DELAY_SECONDS,
      MAX_REPLY_DELAY_SECONDS: this.ctx.config.MAX_REPLY_DELAY_SECONDS,
      MAX_REPLIES_PER_HOUR: this.ctx.config.MAX_REPLIES_PER_HOUR,
      MAX_REPLIES_PER_DAY: this.ctx.config.MAX_REPLIES_PER_DAY,
      DEEPSEEK_MODEL: this.ctx.config.DEEPSEEK_MODEL,
      DEEPSEEK_API_KEY: this.ctx.config.DEEPSEEK_API_KEY ? '[REDACTED]' : '',
      STEAM_PROFILE_URL: this.ctx.config.STEAM_PROFILE_URL
    };
    entries.push({
      path: 'config-summary.json',
      content: JSON.stringify(sanitizeDiagnosticObject(safeConfig), null, 2)
    });

    // 4. tasks-diagnostics.json
    try {
      const recentTasks = (this.ctx.db as any).db.prepare(`
        SELECT rt.task_id, rt.steam_comment_id, rt.target_steam_id, rt.status, rt.attempt_count,
               rt.transport_retry_count, rt.uncertain_resend_count, rt.uncertain_verify_count,
               rt.reply_fingerprint, rt.scheduled_at, rt.started_at, rt.completed_at,
               c.error_message AS error_message
        FROM reply_tasks rt
        LEFT JOIN comments c ON rt.steam_comment_id = c.steam_comment_id
        ORDER BY rt.task_id DESC
        LIMIT 100
      `).all();
      entries.push({
        path: 'tasks-diagnostics.json',
        content: JSON.stringify(sanitizeDiagnosticObject(recentTasks), null, 2)
      });
    } catch (e: any) {
      entries.push({
        path: 'tasks-diagnostics.json',
        content: JSON.stringify({ error: e.message })
      });
    }

    // 5. comments-summary.json
    try {
      const statusCounts = (this.ctx.db as any).db.prepare(`
        SELECT status, count(*) as count FROM comments GROUP BY status
      `).all();
      const classCounts = (this.ctx.db as any).db.prepare(`
        SELECT classification, count(*) as count FROM comments GROUP BY classification
      `).all();
      const replySourceCounts = (this.ctx.db as any).db.prepare(`
        SELECT reply_source, count(*) as count FROM comments GROUP BY reply_source
      `).all();
      entries.push({
        path: 'comments-summary.json',
        content: JSON.stringify(sanitizeDiagnosticObject({
          byStatus: statusCounts,
          byClassification: classCounts,
          byReplySource: replySourceCounts
        }), null, 2)
      });
    } catch (e: any) {
      entries.push({
        path: 'comments-summary.json',
        content: JSON.stringify({ error: e.message })
      });
    }

    // 6. logs-recent.txt (supports YYYY-MM-DD.log daily rotated files + bot.log/output.log fallback)
    let logContent = '[No log files found on disk]';
    try {
      const logDirs = [getLogsDir(), path.join(getAppRoot(), 'logs')];
      const discoveredFiles: Array<{ path: string; mtimeMs: number; size: number }> = [];
      for (const dir of logDirs) {
        if (!dir || !fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.log')) continue;
          const full = path.join(dir, name);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) {
              discoveredFiles.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {}
        }
      }
      discoveredFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));

      const fallbackCandidates = [
        path.join(getLogsDir(), 'bot.log'),
        path.join(getLogsDir(), 'output.log'),
        path.join(getAppRoot(), 'logs', 'bot.log')
      ];
      const selectedPath = discoveredFiles[0]?.path || fallbackCandidates.find(c => fs.existsSync(c));
      if (selectedPath && fs.existsSync(selectedPath)) {
        const stats = fs.statSync(selectedPath);
        const maxBytes = 512 * 1024; // 512KB tail
        const start = Math.max(0, stats.size - maxBytes);
        const buf = Buffer.alloc(Math.min(stats.size, maxBytes));
        const fd = fs.openSync(selectedPath, 'r');
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        logContent = `=== ${path.basename(selectedPath)} ===\n` + sanitizeDiagnosticText(buf.toString('utf-8'));
      }
    } catch (e: any) {
      logContent = `[Error reading logs: ${e.message}]`;
    }
    entries.push({
      path: 'logs-recent.txt',
      content: logContent
    });

    // 7. metadata.json
    entries.push({
      path: 'metadata.json',
      content: JSON.stringify({
        exportedAt: new Date().toISOString(),
        version: '1.0.3',
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
      }, null, 2)
    });

    return createZipArchive(entries);
  }

  private getVisualLibrary(): VisualReplyLibrary {
    if (this.ctx.scheduler && this.ctx.scheduler.visualReplyLibrary) {
      return this.ctx.scheduler.visualReplyLibrary;
    }
    if (!this.fallbackVisualLibrary) {
      this.fallbackVisualLibrary = new VisualReplyLibrary();
    }
    return this.fallbackVisualLibrary;
  }
}

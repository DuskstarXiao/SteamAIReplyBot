import * as fs from 'fs';
import * as path from 'path';
import * as dns from 'dns';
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
import { InteractionUsersRepository } from '../db/repositories/interactionUsers';
import { NicknameMemoryRepository } from '../db/repositories/nicknameMemory';
import { createZipArchive, ZipEntry } from '../utils/zip';
import { sanitizeDiagnosticText, sanitizeDiagnosticObject, maskProfileUrlForDiagnostics } from '../utils/sanitizer';
import { getLogsDir, getAppRoot } from '../utils/paths';
import { SteamNetworkDiagnostics } from '../steam/networkDiagnostics';
import { maskSubscriptionUrl } from '../steam/clashSubscriptionManager';
import { getZonedDateKey } from '../utils/time';
import { handleManagementRoutes } from './routes/managementRoutes';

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
  private interactionRepo: InteractionUsersRepository;
  private nicknameMemoryRepo: NicknameMemoryRepository;
  private isLoginInProgress: boolean = false;
  private fallbackVisualLibrary: VisualReplyLibrary | null = null;

  constructor(private ctx: ApiContext) {
    this.replyTasksRepo = new ReplyTasksRepository(this.ctx.db);
    this.commentsRepo = new CommentsRepository(this.ctx.db);
    this.holidayRepo = new HolidayRepository(this.ctx.db);
    this.interactionRepo = new InteractionUsersRepository(this.ctx.db);
    this.nicknameMemoryRepo = new NicknameMemoryRepository(this.ctx.db);
  }

  public async handleRequest(reqUrl: URL, method: string, body?: any): Promise<{ status: number; data: any; headers?: Record<string, string>; rawBody?: Buffer }> {
    const pathname = reqUrl.pathname;

    try {
      // Delegate V2.0 operational task controls, phrases, and user blacklist/favorites/nickname routes
      const mgmtRes = await handleManagementRoutes(
        {
          db: this.ctx.db,
          config: this.ctx.config,
          logger: this.ctx.logger,
          scheduler: this.ctx.scheduler,
          replyTasksRepo: this.replyTasksRepo,
          commentsRepo: this.commentsRepo,
          interactionRepo: this.interactionRepo,
          nicknameMemoryRepo: this.nicknameMemoryRepo
        },
        reqUrl,
        method,
        body
      );
      if (mgmtRes) {
        return mgmtRes;
      }

      // 1. GET /api/status
      if (pathname === '/api/status' && method === 'GET') {
        const rc = RuntimeControl.load();
        const tz = this.ctx.config.TIMEZONE;
        const todayStr = getZonedDateKey(tz);
        const holidayReplies = this.holidayRepo.getCountSentToday(todayStr);
        const todayStats = this.commentsRepo.getStatsToday(holidayReplies, tz);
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
        const transportEngine =
          typeof (this.ctx.scheduler as any).isUsingHttpEngine === 'function' && (this.ctx.scheduler as any).isUsingHttpEngine()
            ? 'http'
            : 'browser';
        const httpAuth =
          (this.ctx.scheduler as any).authStore && typeof (this.ctx.scheduler as any).authStore.getTokenStatus === 'function'
            ? (this.ctx.scheduler as any).authStore.getTokenStatus()
            : null;
        return {
          status: 200,
          data: { success: true, loginInProgress: loginActive, transportEngine, httpAuth, health }
        };
      }

      // 3. GET /api/stats
      if (pathname === '/api/stats' && method === 'GET') {
        const tz = this.ctx.config.TIMEZONE;
        const todayStr = getZonedDateKey(tz);
        const holidayReplies = this.holidayRepo.getCountSentToday(todayStr);
        const todayStats = this.commentsRepo.getStatsToday(holidayReplies, tz);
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
            try {
              recentComments = this.ctx.db
                .prepare(
                  'SELECT steam_comment_id, commenter_steam_id, commenter_name, commenter_profile_url, content, classification, reply_source, reply, status, created_at, error_message, source_board_key, source_board_title FROM comments ORDER BY id DESC LIMIT ?'
                )
                .all(statusFilter === 'recent_comments' ? limit : 20);
            } catch {
              recentComments = this.ctx.db
                .prepare(
                  'SELECT steam_comment_id, commenter_steam_id, commenter_name, commenter_profile_url, content, classification, reply_source, reply, status, created_at, error_message FROM comments ORDER BY id DESC LIMIT ?'
                )
                .all(statusFilter === 'recent_comments' ? limit : 20);
            }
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
              source_board_key: c.source_board_key || 'profile',
              source_board_title: c.source_board_title || null,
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

        const sinceIdParam = parseInt(reqUrl.searchParams.get('sinceId') || '0', 10) || 0;
        const logs = this.ctx.logger.getRecentLogs
          ? this.ctx.logger.getRecentLogs(limit, sinceIdParam > 0 ? sinceIdParam : undefined)
          : [];

        return { status: 200, data: { success: true, count: logs.length, logs } };
      }

      // 6. GET /api/config (DeepSeek API Key, Proxy Password & Clash URL strictly masked)
      if (pathname === '/api/config' && method === 'GET') {
        return { status: 200, data: { success: true, config: this.sanitizeConfigForClient(this.ctx.config) } };
      }

      // 7. POST /api/config
      if (pathname === '/api/config' && method === 'POST') {
        if (!body || typeof body !== 'object') {
          return { status: 400, data: { success: false, error: 'Invalid configuration payload' } };
        }

        // Mask Protection: never overwrite real secret with masked placeholder
        if (body.DEEPSEEK_API_KEY !== undefined) {
          const keyStr = String(body.DEEPSEEK_API_KEY).trim();
          if (keyStr.includes('****') || keyStr.includes('***')) {
            delete body.DEEPSEEK_API_KEY;
          } else if (!keyStr && !body.CLEAR_DEEPSEEK_API_KEY) {
            delete body.DEEPSEEK_API_KEY;
          } else {
            body.DEEPSEEK_API_KEY = keyStr;
          }
        }
        if (body.PROXY_PASSWORD !== undefined) {
          const passStr = String(body.PROXY_PASSWORD).trim();
          if (passStr.includes('****') || passStr.includes('***')) {
            delete body.PROXY_PASSWORD;
          } else {
            body.PROXY_PASSWORD = passStr;
          }
        }
        if (body.CLASH_SUB_URL !== undefined) {
          const subStr = String(body.CLASH_SUB_URL).trim();
          if (subStr.includes('***')) {
            delete body.CLASH_SUB_URL;
          } else {
            body.CLASH_SUB_URL = subStr;
          }
        }

        const numericBounds: Record<string, { min: number; max: number }> = {
          CHECK_INTERVAL_MIN_SECONDS: { min: 15, max: 3600 },
          CHECK_INTERVAL_MAX_SECONDS: { min: 20, max: 7200 },
          MIN_REPLY_DELAY_SECONDS: { min: 5, max: 3600 },
          MAX_REPLY_DELAY_SECONDS: { min: 10, max: 7200 },
          MAX_REPLIES_PER_HOUR: { min: 1, max: 120 },
          MAX_REPLIES_PER_DAY: { min: 1, max: 500 },
          MAX_HOLIDAY_MESSAGES_PER_DAY: { min: 0, max: 100 },
          HOLIDAY_ACTIVE_DAYS: { min: 1, max: 365 },
          AI_REQUEST_DELAY_MS: { min: 0, max: 60000 },
          STEAM_TIMEOUT_MS: { min: 5000, max: 120000 },
          NICKNAME_INFER_MIN_INTERACTIONS: { min: 1, max: 50 },
          NICKNAME_INFER_COOLDOWN_DAYS: { min: 1, max: 90 }
        };

        for (const [k, bounds] of Object.entries(numericBounds)) {
          if (body[k] !== undefined) {
            if (body[k] === null || body[k] === '') {
              return { status: 400, data: { success: false, error: `配置项 ${k} 不能为空` } };
            }
            const parsed = Number(body[k]);
            if (!Number.isFinite(parsed) || parsed < bounds.min || parsed > bounds.max) {
              return {
                status: 400,
                data: {
                  success: false,
                  error: `配置项 ${k} 必须在 ${bounds.min} ~ ${bounds.max} 之间`
                }
              };
            }
            body[k] = Math.round(parsed);
          }
        }

        const effCheckMin = body.CHECK_INTERVAL_MIN_SECONDS ?? this.ctx.config.CHECK_INTERVAL_MIN_SECONDS;
        const effCheckMax = body.CHECK_INTERVAL_MAX_SECONDS ?? this.ctx.config.CHECK_INTERVAL_MAX_SECONDS;
        if (effCheckMin > effCheckMax) {
          return { status: 400, data: { success: false, error: '最小检查间隔不能大于最大检查间隔' } };
        }
        const effDelayMin = body.MIN_REPLY_DELAY_SECONDS ?? this.ctx.config.MIN_REPLY_DELAY_SECONDS;
        const effDelayMax = body.MAX_REPLY_DELAY_SECONDS ?? this.ctx.config.MAX_REPLY_DELAY_SECONDS;
        if (effDelayMin > effDelayMax) {
          return { status: 400, data: { success: false, error: '最小回复延迟不能大于最大回复延迟' } };
        }

        for (const timeKey of ['HOLIDAY_SEND_START', 'HOLIDAY_SEND_END'] as const) {
          if (body[timeKey] !== undefined) {
            const val = String(body[timeKey]).trim();
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(val)) {
              return { status: 400, data: { success: false, error: `配置项 ${timeKey} 格式须为 HH:MM（如 09:00）` } };
            }
            body[timeKey] = val;
          }
        }

        if (body.STEAM_PROFILE_URL !== undefined) {
          const profileUrl = String(body.STEAM_PROFILE_URL).trim();
          if (profileUrl && !/^https:\/\/steamcommunity\.com\/(id|profiles)\//i.test(profileUrl)) {
            return { status: 400, data: { success: false, error: 'STEAM_PROFILE_URL 必须以 https://steamcommunity.com/id/ 或 /profiles/ 开头' } };
          }
          body.STEAM_PROFILE_URL = profileUrl;
        }

        if (body.DEEPSEEK_BASE_URL !== undefined) {
          const baseUrl = String(body.DEEPSEEK_BASE_URL).trim();
          if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
            return { status: 400, data: { success: false, error: 'DEEPSEEK_BASE_URL 必须以 http:// 或 https:// 开头' } };
          }
          body.DEEPSEEK_BASE_URL = baseUrl;
        }

        if (body.TRANSPORT_MODE !== undefined) {
          const tm = String(body.TRANSPORT_MODE).trim();
          if (!['auto', 'http', 'browser'].includes(tm)) {
            return { status: 400, data: { success: false, error: 'TRANSPORT_MODE 只能为 auto、http 或 browser' } };
          }
          body.TRANSPORT_MODE = tm;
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
          'TIMEZONE',
          'AI_REQUEST_DELAY_MS',
          'HEADLESS',
          'DRY_RUN',
          'CLASH_SUB_ENABLED',
          'CLASH_SUB_URL',
          'CLASH_SUB_SELECTED_NODE',
          'STEAM_ACCELERATOR_ENABLED',
          'STEAM_ACCELERATOR_CUSTOM_IPS',
          'PROXY_SERVER',
          'PROXY_BYPASS',
          'PROXY_USERNAME',
          'PROXY_PASSWORD',
          'BROWSER_HOST_RESOLVER_RULES',
          'STEAM_TIMEOUT_MS',
          'TRANSPORT_MODE',
          'NICKNAME_INFER_ENABLED',
          'NICKNAME_INFER_MIN_INTERACTIONS',
          'NICKNAME_INFER_AUTO_APPLY',
          'NICKNAME_INFER_COOLDOWN_DAYS',
          'MONITOR_OWN_PROFILE',
          'REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE',
          'REDIRECT_REQUIRE_SAME_OWNER'
        ];

        if (body.NICKNAME_INFER_ENABLED !== undefined) {
          body.NICKNAME_INFER_ENABLED = Boolean(body.NICKNAME_INFER_ENABLED);
        }
        if (body.NICKNAME_INFER_AUTO_APPLY !== undefined) {
          body.NICKNAME_INFER_AUTO_APPLY = Boolean(body.NICKNAME_INFER_AUTO_APPLY);
        }
        if (body.MONITOR_OWN_PROFILE !== undefined) {
          body.MONITOR_OWN_PROFILE = Boolean(body.MONITOR_OWN_PROFILE);
        }
        if (body.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE !== undefined) {
          body.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE = Boolean(body.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE);
        }
        if (body.REDIRECT_REQUIRE_SAME_OWNER !== undefined) {
          body.REDIRECT_REQUIRE_SAME_OWNER = Boolean(body.REDIRECT_REQUIRE_SAME_OWNER);
        }

        if (body.CLASH_SUB_ENABLED !== undefined) {
          body.CLASH_SUB_ENABLED = Boolean(body.CLASH_SUB_ENABLED);
        }
        if (body.CLASH_SUB_SELECTED_NODE !== undefined) {
          body.CLASH_SUB_SELECTED_NODE = String(body.CLASH_SUB_SELECTED_NODE).trim() || 'STEAM_AUTO';
        }
        if (body.STEAM_ACCELERATOR_ENABLED !== undefined) {
          body.STEAM_ACCELERATOR_ENABLED = Boolean(body.STEAM_ACCELERATOR_ENABLED);
        }
        if (body.STEAM_ACCELERATOR_CUSTOM_IPS !== undefined) {
          body.STEAM_ACCELERATOR_CUSTOM_IPS = String(body.STEAM_ACCELERATOR_CUSTOM_IPS).trim();
        }
        if (body.PROXY_SERVER !== undefined) {
          const rawProxy = String(body.PROXY_SERVER).trim();
          body.PROXY_SERVER = rawProxy ? (rawProxy.includes('://') ? rawProxy : `http://${rawProxy}`) : '';
        }
        if (body.TIMEZONE !== undefined) {
          const tz = String(body.TIMEZONE).trim();
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: tz });
            body.TIMEZONE = tz;
          } catch {
            return { status: 400, data: { success: false, error: `无效时区: ${tz}` } };
          }
        }

        const updated: any = {};
        for (const key of allowedKeys) {
          if (body[key] !== undefined) {
            updated[key] = body[key];
            (this.ctx.config as any)[key] = body[key];
          }
        }

        // Hot-reload non-network runtime collaborators immediately
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).applyConfigUpdate === 'function') {
          (this.ctx.scheduler as any).applyConfigUpdate(updated);
        }

        const networkKeysTouched =
          updated.CLASH_SUB_ENABLED !== undefined ||
          updated.CLASH_SUB_URL !== undefined ||
          updated.CLASH_SUB_SELECTED_NODE !== undefined ||
          updated.STEAM_ACCELERATOR_ENABLED !== undefined ||
          updated.STEAM_ACCELERATOR_CUSTOM_IPS !== undefined ||
          updated.PROXY_SERVER !== undefined ||
          updated.PROXY_BYPASS !== undefined ||
          updated.PROXY_USERNAME !== undefined ||
          updated.PROXY_PASSWORD !== undefined ||
          updated.BROWSER_HOST_RESOLVER_RULES !== undefined;
        let browserRestarted = false;

        if (networkKeysTouched && this.ctx.scheduler) {
          if (typeof (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig === 'function') {
            const netRes = await (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig(true, {
              refreshEndpointsIfRunning: updated.STEAM_ACCELERATOR_CUSTOM_IPS !== undefined
            });
            browserRestarted = Boolean(netRes?.browserRestarted);
          } else if (
            this.ctx.scheduler.browserManager &&
            typeof this.ctx.scheduler.browserManager.updateNetworkOptions === 'function'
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
        }

        // Atomic save to config.json
        const configJsonPath = getConfigPath();
        try {
          let existing: any = {};
          if (fs.existsSync(configJsonPath)) {
            existing = JSON.parse(fs.readFileSync(configJsonPath, 'utf8'));
          }
          const merged = { ...existing, ...updated };
          const configDir = path.dirname(configJsonPath);
          if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
          const tmpPath = `${configJsonPath}.tmp.${process.pid}`;
          fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), 'utf8');
          fs.renameSync(tmpPath, configJsonPath);
        } catch (e: any) {
          return { status: 500, data: { success: false, error: `Failed to save config.json: ${e.message}` } };
        }

        this.ctx.logger.info('CONFIG_UPDATED_VIA_API', { keys: Object.keys(updated), browserRestarted });
        return {
          status: 200,
          data: {
            success: true,
            browserRestarted,
            updatedConfig: this.sanitizeConfigForClient(this.ctx.config)
          }
        };
      }

      // 8. Control Actions: /api/bot/*
      if (pathname === '/api/bot/start' && method === 'POST') {
        this.ctx.config.BOT_ENABLED = true;
        this.ctx.config.EMERGENCY_STOP = false;
        RuntimeControl.update({ botEnabled: true, emergencyStop: false });
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).setBotEnabledState === 'function') {
          (this.ctx.scheduler as any).setBotEnabledState(true, false);
        }
        this.ctx.logger.info('BOT_STARTED_VIA_API');
        if (this.ctx.scheduler && typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
          this.ctx.scheduler.requestImmediatePoll();
        }
        return { status: 200, data: { success: true, botEnabled: true, emergencyStop: false } };
      }

      if (pathname === '/api/bot/pause' && method === 'POST') {
        this.ctx.config.BOT_ENABLED = false;
        const currentCtrl = RuntimeControl.update({ botEnabled: false });
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).setBotEnabledState === 'function') {
          (this.ctx.scheduler as any).setBotEnabledState(false, currentCtrl.emergencyStop);
        }
        this.ctx.logger.info('BOT_PAUSED_VIA_API');
        return { status: 200, data: { success: true, botEnabled: false, emergencyStop: currentCtrl.emergencyStop } };
      }

      if (pathname === '/api/bot/emergency-stop' && method === 'POST') {
        this.ctx.config.EMERGENCY_STOP = true;
        RuntimeControl.update({ emergencyStop: true });
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).triggerEmergencyStop === 'function') {
          (this.ctx.scheduler as any).triggerEmergencyStop();
        } else {
          this.replyTasksRepo.cancelAllPendingTasks();
        }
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

      // 9.5 V2.0 Steam QR Code Login & Pure HTTP Token Auth Endpoints: /api/auth/*
      if (pathname === '/api/auth/qr/start' && method === 'POST') {
        if (!this.ctx.scheduler?.qrAuthService) {
          return { status: 503, data: { success: false, error: 'QR Auth Service not available' } };
        }
        const proxyUrl =
          typeof this.ctx.scheduler.getEffectiveProxyUrl === 'function'
            ? this.ctx.scheduler.getEffectiveProxyUrl()
            : '';
        const qr = await this.ctx.scheduler.qrAuthService.startQrLogin(proxyUrl);
        return {
          status: qr.state === 'error' ? 502 : 200,
          data: {
            success: qr.state !== 'error',
            qr,
            viaProxy: Boolean(proxyUrl)
          }
        };
      }

      if (pathname === '/api/auth/qr/status' && method === 'GET') {
        const scheduler = this.ctx.scheduler;
        const qr = scheduler?.qrAuthService ? scheduler.qrAuthService.getStatus() : null;
        const httpAuth = scheduler?.authStore ? scheduler.authStore.getTokenStatus() : null;
        const transportEngine =
          scheduler && typeof scheduler.isUsingHttpEngine === 'function' && scheduler.isUsingHttpEngine()
            ? 'http'
            : 'browser';
        return {
          status: 200,
          data: {
            success: true,
            qr,
            httpAuth,
            transportEngine,
            sessionState: scheduler?.sessionState || 'waiting_for_login'
          }
        };
      }

      if (pathname === '/api/auth/qr/cancel' && method === 'POST') {
        if (this.ctx.scheduler?.qrAuthService) {
          this.ctx.scheduler.qrAuthService.cancelQrLogin();
        }
        return { status: 200, data: { success: true, message: '已取消扫码登录' } };
      }

      if (pathname === '/api/auth/refresh' && method === 'POST') {
        if (!this.ctx.scheduler?.qrAuthService) {
          return { status: 503, data: { success: false, error: 'QR Auth Service not available' } };
        }
        try {
          const proxyUrl =
            typeof this.ctx.scheduler.getEffectiveProxyUrl === 'function'
              ? this.ctx.scheduler.getEffectiveProxyUrl()
              : '';
          const updated = await this.ctx.scheduler.qrAuthService.refreshWebCookies(proxyUrl);
          if (!updated) {
            return { status: 400, data: { success: false, error: '未找到有效的 Steam 长期令牌，请重新扫码登录。' } };
          }
          const health = await this.ctx.scheduler.sessionManager.checkSessionHealth();
          this.ctx.scheduler.syncSessionStateFromHealth(health);
          return {
            status: 200,
            data: {
              success: true,
              message: '已成功通过长期令牌续期 Steam 会话 Cookie',
              httpAuth: this.ctx.scheduler.authStore.getTokenStatus(),
              health
            }
          };
        } catch (err: any) {
          return { status: 502, data: { success: false, error: `令牌续期失败: ${err?.message || String(err)}` } };
        }
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        if (this.ctx.scheduler?.qrAuthService) {
          this.ctx.scheduler.qrAuthService.logout();
          this.ctx.scheduler.transitionSessionState('waiting_for_login');
        }
        return { status: 200, data: { success: true, message: '已清除本地加密 Steam 凭证' } };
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
        const ALLOWED_VISUAL_TYPES = new Set<string>(['braille', 'ascii', 'kaomoji', 'emoji', 'steam', 'custom']);
        const rawType = String(body.type || 'custom').trim();
        if (!ALLOWED_VISUAL_TYPES.has(rawType)) {
          return { status: 400, data: { success: false, error: `Invalid visual reply type: ${rawType}` } };
        }
        const itemId = String(body.id).trim();
        if (!/^[a-zA-Z0-9_\-.]{1,80}$/.test(itemId)) {
          return { status: 400, data: { success: false, error: 'Invalid item id format' } };
        }
        const lib = this.getVisualLibrary();
        const existingItem = lib.getItemById(itemId);
        const item: VisualReplyItem = {
          id: itemId,
          type: rawType as VisualItemType,
          content: String(body.content),
          enabled: typeof body.enabled === 'boolean' ? body.enabled : (existingItem ? existingItem.enabled : true),
          tags: Array.isArray(body.tags) ? body.tags.map((t: any) => String(t).trim()).filter(Boolean) : (typeof body.tags === 'string' ? body.tags.split(',').map((t: string) => t.trim()).filter(Boolean) : []),
          mood: Array.isArray(body.mood) ? body.mood.map((m: any) => String(m).trim()).filter(Boolean) : (typeof body.mood === 'string' ? body.mood.split(',').map((m: string) => m.trim()).filter(Boolean) : []),
          style: String(body.style || 'default').trim().slice(0, 40),
          language: ['zh', 'en', 'ja', 'any'].includes(String(body.language || '')) ? body.language : undefined,
          weight: typeof body.weight === 'number' && Number.isFinite(body.weight) && body.weight > 0 ? Math.min(1000, body.weight) : 10,
          description: body.description ? String(body.description).slice(0, 200) : undefined
        };
        // Never accept arbitrary client fileCategory path traversal; derive strictly from validated type
        lib.saveItem(item);
        this.ctx.logger.info('VISUAL_REPLY_SAVED_VIA_API', { id: item.id, type: item.type });
        return { status: 200, data: { success: true, item } };
      }

      if (pathname === '/api/visual-replies/toggle' && method === 'POST') {
        if (!body || !body.id) {
          return { status: 400, data: { success: false, error: 'id is required' } };
        }
        const lib = this.getVisualLibrary();
        const updated = lib.toggleEnabled(String(body.id), body.enabled);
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
          const rawSub = pathname.replace('/api/visual-replies/', '').trim();
          let sub = rawSub;
          try { sub = decodeURIComponent(rawSub); } catch {}
          if (sub && sub !== 'delete' && sub !== 'toggle') targetId = sub;
        }
        if (!targetId) {
          return { status: 400, data: { success: false, error: 'Item id is required for deletion' } };
        }
        const lib = this.getVisualLibrary();
        const deleted = lib.deleteItem(String(targetId));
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
        const existingPersona = store.loadFormalPersona();
        const toStringList = (v: any, fallback: string[]) =>
          Array.isArray(v) ? v.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 30) : fallback;
        const sanitizedPersona = {
          name: typeof body.name === 'string' ? body.name.trim().slice(0, 80) : (existingPersona?.name || '玩家'),
          tone: typeof body.tone === 'string' ? body.tone.trim().slice(0, 40) : (existingPersona?.tone || 'friendly'),
          traits: toStringList(body.traits, existingPersona?.traits || []),
          favoriteGames: toStringList(body.favoriteGames, existingPersona?.favoriteGames || []),
          communicationStyle: toStringList(body.communicationStyle, existingPersona?.communicationStyle || []),
          avoidTopics: body.avoidTopics !== undefined
            ? toStringList(body.avoidTopics, [])
            : (existingPersona?.avoidTopics || []),
          updatedAt: new Date().toISOString()
        };
        store.saveFormalPersona(sanitizedPersona as any);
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
        if (manager.isBusy()) {
          return {
            status: 409,
            data: { success: false, error: 'A sync or analysis job is already in progress', meta: manager.getStatus() }
          };
        }
        if (!manager.getStore().loadSnapshot()) {
          return {
            status: 400,
            data: { success: false, error: '请先同步 Steam 资料快照，再执行 AI 画像分析' }
          };
        }

        const force = Boolean(body?.force);
        manager.analyzeProfile({ force }).catch((err: any) => {
          this.ctx.logger.error('PROFILE_ANALYSIS_UNCAUGHT_ANALYZE_ERROR', { error: err?.message || String(err) });
        });

        return {
          status: 200,
          data: {
            success: true,
            status: 'analyzing',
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

      // 21.5 Built-in Steam Community Local Accelerator Endpoints
      if (pathname === '/api/accelerator/status' && method === 'GET') {
        const accel = this.ctx.scheduler?.localAccelerator;
        return {
          status: 200,
          data: {
            success: true,
            configuredEnabled: Boolean(this.ctx.config.STEAM_ACCELERATOR_ENABLED),
            customIps: this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS || '',
            accelerator: accel
              ? {
                  ...accel.getStatus(),
                  configuredEnabled: Boolean(this.ctx.config.STEAM_ACCELERATOR_ENABLED)
                }
              : null
          }
        };
      }

      if (pathname === '/api/accelerator/toggle' && method === 'POST') {
        const nextEnabled =
          body && typeof body.enabled === 'boolean'
            ? body.enabled
            : !Boolean(this.ctx.config.STEAM_ACCELERATOR_ENABLED);
        this.ctx.config.STEAM_ACCELERATOR_ENABLED = nextEnabled;
        if (nextEnabled) {
          this.ctx.config.CLASH_SUB_ENABLED = false;
        }
        if (body && body.customIps !== undefined) {
          this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS = String(body.customIps).trim();
        }

        // Persist to config.json first so restart retains toggle state
        const configJsonPath = getConfigPath();
        try {
          let existing: any = {};
          if (fs.existsSync(configJsonPath)) {
            existing = JSON.parse(fs.readFileSync(configJsonPath, 'utf8'));
          }
          const merged: any = {
            ...existing,
            STEAM_ACCELERATOR_ENABLED: nextEnabled
          };
          if (nextEnabled) {
            merged.CLASH_SUB_ENABLED = false;
          }
          if (body && body.customIps !== undefined) {
            merged.STEAM_ACCELERATOR_CUSTOM_IPS = this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS;
          }
          const configDir = path.dirname(configJsonPath);
          if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
          fs.writeFileSync(configJsonPath, JSON.stringify(merged, null, 2), 'utf8');
        } catch (e: any) {
          return { status: 500, data: { success: false, error: `Failed to save config.json: ${e.message}` } };
        }

        let browserRestarted = false;
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig === 'function') {
          const res = await (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig(true, {
            refreshEndpointsIfRunning: body && body.customIps !== undefined
          });
          browserRestarted = Boolean(res?.browserRestarted);
          if (nextEnabled && typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
            this.ctx.scheduler.requestImmediatePoll();
          }
        }

        const accel = this.ctx.scheduler?.localAccelerator;
        this.ctx.logger.info('STEAM_ACCELERATOR_TOGGLED_VIA_API', {
          enabled: nextEnabled,
          browserRestarted,
          proxyUrl: accel?.getProxyUrl() || '',
          activeAkamaiIp: accel?.getStatus()?.activeAkamaiIp || null
        });

        return {
          status: 200,
          data: {
            success: true,
            enabled: nextEnabled,
            browserRestarted,
            accelerator: accel
              ? {
                  ...accel.getStatus(),
                  configuredEnabled: nextEnabled
                }
              : null
          }
        };
      }

      if (pathname === '/api/accelerator/refresh' && method === 'POST') {
        const accel = this.ctx.scheduler?.localAccelerator;
        if (!accel) {
          return { status: 503, data: { success: false, error: 'Built-in accelerator is unavailable' } };
        }
        if (body && body.customIps !== undefined) {
          this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS = String(body.customIps).trim();
          accel.setCustomIps(this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS);
        }
        const status = await accel.refreshEndpoints();
        return {
          status: 200,
          data: {
            success: true,
            accelerator: {
              ...status,
              configuredEnabled: Boolean(this.ctx.config.STEAM_ACCELERATOR_ENABLED)
            }
          }
        };
      }

      // 21.6 Clash Subscription Accelerator Endpoints (Embedded Mihomo Core)
      const persistConfigFields = (fields: Record<string, any>) => {
        const configJsonPath = getConfigPath();
        let existing: any = {};
        if (fs.existsSync(configJsonPath)) {
          existing = JSON.parse(fs.readFileSync(configJsonPath, 'utf8'));
        }
        const merged = { ...existing, ...fields };
        const configDir = path.dirname(configJsonPath);
        if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configJsonPath, JSON.stringify(merged, null, 2), 'utf8');
      };

      if (pathname === '/api/clash/status' && method === 'GET') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (clashMgr && clashMgr.isRunning()) {
          try {
            await clashMgr.refreshLiveStateFromController();
          } catch {}
        }
        return {
          status: 200,
          data: {
            success: true,
            configuredEnabled: Boolean(this.ctx.config.CLASH_SUB_ENABLED),
            hasSavedUrl: Boolean(this.ctx.config.CLASH_SUB_URL && this.ctx.config.CLASH_SUB_URL.trim()),
            maskedUrl: maskSubscriptionUrl(this.ctx.config.CLASH_SUB_URL),
            clashSubscription: clashMgr
              ? {
                  ...clashMgr.getStatus(),
                  configuredEnabled: Boolean(this.ctx.config.CLASH_SUB_ENABLED)
                }
              : null
          }
        };
      }

      if (pathname === '/api/clash/import' && method === 'POST') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (!clashMgr) {
          return { status: 503, data: { success: false, error: 'Clash 订阅加速模块不可用' } };
        }
        const rawUrlInput = body && body.url !== undefined ? String(body.url).trim() : '';
        const rawContentInput = body && body.rawContent !== undefined ? String(body.rawContent).trim() : '';
        const effectiveUrl =
          rawUrlInput && !rawUrlInput.includes('***')
            ? rawUrlInput
            : (!rawContentInput ? String(this.ctx.config.CLASH_SUB_URL || '').trim() : '');

        if (!effectiveUrl && !rawContentInput) {
          return { status: 400, data: { success: false, error: '请输入 Clash 订阅链接，或粘贴 Clash YAML / 节点内容' } };
        }

        const enableAfter = body && body.enable === false ? false : true;
        const status = await clashMgr.importSubscription({
          url: effectiveUrl || undefined,
          rawContent: rawContentInput || undefined,
          autoStart: enableAfter,
          selectedNode: body?.selectedNode || this.ctx.config.CLASH_SUB_SELECTED_NODE || 'STEAM_AUTO',
          fallbackProxyUrl: this.ctx.config.PROXY_SERVER || undefined
        });

        const toPersist: Record<string, any> = {
          CLASH_SUB_ENABLED: enableAfter,
          CLASH_SUB_SELECTED_NODE: status.selectedNode || 'STEAM_AUTO'
        };
        this.ctx.config.CLASH_SUB_ENABLED = enableAfter;
        this.ctx.config.CLASH_SUB_SELECTED_NODE = status.selectedNode || 'STEAM_AUTO';
        if (effectiveUrl) {
          this.ctx.config.CLASH_SUB_URL = effectiveUrl;
          toPersist.CLASH_SUB_URL = effectiveUrl;
        }
        if (enableAfter) {
          this.ctx.config.STEAM_ACCELERATOR_ENABLED = false;
          toPersist.STEAM_ACCELERATOR_ENABLED = false;
        }

        try {
          persistConfigFields(toPersist);
        } catch (e: any) {
          return { status: 500, data: { success: false, error: `Failed to save config.json: ${e.message}` } };
        }

        let browserRestarted = false;
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig === 'function') {
          const res = await (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig(true);
          browserRestarted = Boolean(res?.browserRestarted);
          if (enableAfter && typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
            this.ctx.scheduler.requestImmediatePoll();
          }
        }

        this.ctx.logger.info('CLASH_SUB_IMPORTED_VIA_API', {
          enabled: enableAfter,
          browserRestarted,
          nodeCount: status.nodeCount,
          effectiveNode: status.effectiveNode,
          maskedUrl: status.maskedUrl
        });

        return {
          status: 200,
          data: {
            success: true,
            enabled: enableAfter,
            browserRestarted,
            clashSubscription: {
              ...clashMgr.getStatus(),
              configuredEnabled: enableAfter
            }
          }
        };
      }

      if (pathname === '/api/clash/toggle' && method === 'POST') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (!clashMgr) {
          return { status: 503, data: { success: false, error: 'Clash 订阅加速模块不可用' } };
        }
        const nextEnabled =
          body && typeof body.enabled === 'boolean'
            ? body.enabled
            : !Boolean(this.ctx.config.CLASH_SUB_ENABLED);

        if (nextEnabled && !clashMgr.hasCachedSubscription() && !(this.ctx.config.CLASH_SUB_URL || '').trim()) {
          return { status: 400, data: { success: false, error: '尚未导入任何 Clash 订阅，请先粘贴订阅链接并点击「导入并开启加速」' } };
        }

        this.ctx.config.CLASH_SUB_ENABLED = nextEnabled;
        const toPersist: Record<string, any> = { CLASH_SUB_ENABLED: nextEnabled };
        if (nextEnabled) {
          this.ctx.config.STEAM_ACCELERATOR_ENABLED = false;
          toPersist.STEAM_ACCELERATOR_ENABLED = false;
        }

        try {
          persistConfigFields(toPersist);
        } catch (e: any) {
          return { status: 500, data: { success: false, error: `Failed to save config.json: ${e.message}` } };
        }

        let browserRestarted = false;
        if (this.ctx.scheduler && typeof (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig === 'function') {
          const res = await (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig(true);
          browserRestarted = Boolean(res?.browserRestarted);
          if (nextEnabled && typeof this.ctx.scheduler.requestImmediatePoll === 'function') {
            this.ctx.scheduler.requestImmediatePoll();
          }
        }

        this.ctx.logger.info('CLASH_SUB_TOGGLED_VIA_API', {
          enabled: nextEnabled,
          browserRestarted,
          effectiveNode: clashMgr.getStatus().effectiveNode
        });

        return {
          status: 200,
          data: {
            success: true,
            enabled: nextEnabled,
            browserRestarted,
            clashSubscription: {
              ...clashMgr.getStatus(),
              configuredEnabled: nextEnabled
            }
          }
        };
      }

      if (pathname === '/api/clash/refresh' && method === 'POST') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (!clashMgr) {
          return { status: 503, data: { success: false, error: 'Clash 订阅加速模块不可用' } };
        }
        const inputUrl = body && body.url !== undefined ? String(body.url).trim() : '';
        const effectiveUrl =
          inputUrl && !inputUrl.includes('***')
            ? inputUrl
            : String(this.ctx.config.CLASH_SUB_URL || '').trim();
        if (!effectiveUrl) {
          return { status: 400, data: { success: false, error: '当前没有已保存的订阅链接（若之前是手动粘贴的文本配置，请重新粘贴导入）' } };
        }
        const status = await clashMgr.importSubscription({
          url: effectiveUrl,
          autoStart: Boolean(this.ctx.config.CLASH_SUB_ENABLED) || clashMgr.isRunning(),
          selectedNode: this.ctx.config.CLASH_SUB_SELECTED_NODE || 'STEAM_AUTO',
          fallbackProxyUrl: this.ctx.config.PROXY_SERVER || undefined
        });
        if (inputUrl && !inputUrl.includes('***')) {
          this.ctx.config.CLASH_SUB_URL = effectiveUrl;
          try {
            persistConfigFields({ CLASH_SUB_URL: effectiveUrl });
          } catch {}
        }
        let browserRestarted = false;
        if (this.ctx.config.CLASH_SUB_ENABLED && this.ctx.scheduler && typeof (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig === 'function') {
          const res = await (this.ctx.scheduler as any).applyNetworkAndAcceleratorConfig(true);
          browserRestarted = Boolean(res?.browserRestarted);
        }
        return {
          status: 200,
          data: {
            success: true,
            browserRestarted,
            clashSubscription: {
              ...status,
              configuredEnabled: Boolean(this.ctx.config.CLASH_SUB_ENABLED)
            }
          }
        };
      }

      if (pathname === '/api/clash/select' && method === 'POST') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (!clashMgr) {
          return { status: 503, data: { success: false, error: 'Clash 订阅加速模块不可用' } };
        }
        const nodeName = body && body.node ? String(body.node).trim() : 'STEAM_AUTO';
        const status = await clashMgr.selectNode(nodeName);
        this.ctx.config.CLASH_SUB_SELECTED_NODE = status.selectedNode;
        try {
          persistConfigFields({ CLASH_SUB_SELECTED_NODE: status.selectedNode });
        } catch {}
        return {
          status: 200,
          data: {
            success: true,
            clashSubscription: {
              ...status,
              configuredEnabled: Boolean(this.ctx.config.CLASH_SUB_ENABLED)
            }
          }
        };
      }

      if (pathname === '/api/clash/delay' && method === 'POST') {
        const clashMgr = this.ctx.scheduler?.clashSubscriptionManager;
        if (!clashMgr) {
          return { status: 503, data: { success: false, error: 'Clash 订阅加速模块不可用' } };
        }
        const status = await clashMgr.testDelays(5000);
        return {
          status: 200,
          data: {
            success: true,
            clashSubscription: {
              ...status,
              configuredEnabled: Boolean(this.ctx.config.CLASH_SUB_ENABLED)
            }
          }
        };
      }

      // 22. GET/POST /api/network/check (Probe Steam direct vs Clash vs Accelerator vs Proxy vs DeepSeek reachability)
      if (pathname === '/api/network/check' && (method === 'GET' || method === 'POST')) {
        const override = {
          PROXY_SERVER: method === 'POST' && body && body.PROXY_SERVER !== undefined ? String(body.PROXY_SERVER).trim() : undefined,
          PROXY_USERNAME: method === 'POST' && body && body.PROXY_USERNAME !== undefined ? String(body.PROXY_USERNAME).trim() : undefined,
          PROXY_PASSWORD: (method === 'POST' && body && body.PROXY_PASSWORD !== undefined && !String(body.PROXY_PASSWORD).includes('***'))
            ? String(body.PROXY_PASSWORD).trim()
            : undefined,
          DEEPSEEK_BASE_URL: method === 'POST' && body && body.DEEPSEEK_BASE_URL !== undefined ? String(body.DEEPSEEK_BASE_URL).trim() : undefined,
          accelerator: this.ctx.scheduler?.localAccelerator || null,
          clashSubscription: this.ctx.scheduler?.clashSubscriptionManager || null
        };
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
    const bm: any = this.ctx.scheduler?.browserManager || null;
    const sender: any = this.ctx.scheduler?.commentSender || null;
    const sessionMgr: any = this.ctx.scheduler?.sessionManager || null;

    const selectedBrowserInfo =
      bm && typeof bm.getSelectedBrowserInfo === 'function' ? bm.getSelectedBrowserInfo() : null;
    const fastHtmlFallbackEnabled =
      bm && typeof bm.isFastHtmlFallbackEnabled === 'function' ? Boolean(bm.isFastHtmlFallbackEnabled()) : false;
    const resolvedUserAgent =
      bm && typeof bm.constructor?.resolveMatchingUserAgent === 'function'
        ? bm.constructor.resolveMatchingUserAgent(selectedBrowserInfo?.executablePath)
        : undefined;

    // 1. scheduler-summary.json (+ live health / browser telemetry)
    let summary: any = this.ctx.scheduler
      ? this.ctx.scheduler.getStatusSummary()
      : { isRunning: false, note: 'Scheduler not initialized' };
    if (bm && this.ctx.scheduler?.healthMonitor) {
      try {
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
            openPagesCount: pagesCount,
            fastHtmlFallbackEnabled,
            selectedBrowser: selectedBrowserInfo,
            resolvedUserAgent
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
    const rawProxyServer = String(this.ctx.config.PROXY_SERVER || '').trim();
    const safeProxyServer = rawProxyServer.includes('@')
      ? rawProxyServer.replace(/\/\/[^@]+@/, '//***@')
      : rawProxyServer;
    const safeConfig = {
      BOT_MODE: this.ctx.config.BOT_MODE,
      BOT_ENABLED: this.ctx.config.BOT_ENABLED,
      EMERGENCY_STOP: this.ctx.config.EMERGENCY_STOP,
      DRY_RUN: this.ctx.config.DRY_RUN,
      HEADLESS: this.ctx.config.HEADLESS,
      BROWSER_MODE: this.ctx.config.BROWSER_MODE,
      SEND_METHOD: process.env.SEND_METHOD === 'dom' ? 'dom' : 'hybrid',
      STEAM_TIMEOUT_MS: this.ctx.config.STEAM_TIMEOUT_MS,
      CLASH_SUB_ENABLED: Boolean(this.ctx.config.CLASH_SUB_ENABLED),
      CLASH_SUB_URL: maskSubscriptionUrl(this.ctx.config.CLASH_SUB_URL),
      CLASH_SUB_SELECTED_NODE: this.ctx.config.CLASH_SUB_SELECTED_NODE || 'STEAM_AUTO',
      STEAM_ACCELERATOR_ENABLED: Boolean(this.ctx.config.STEAM_ACCELERATOR_ENABLED),
      STEAM_ACCELERATOR_CUSTOM_IPS: this.ctx.config.STEAM_ACCELERATOR_CUSTOM_IPS || '',
      PROXY_SERVER: safeProxyServer,
      PROXY_BYPASS: this.ctx.config.PROXY_BYPASS || '',
      PROXY_AUTH_CONFIGURED: Boolean(this.ctx.config.PROXY_USERNAME || this.ctx.config.PROXY_PASSWORD || rawProxyServer.includes('@')),
      BROWSER_HOST_RESOLVER_RULES: this.ctx.config.BROWSER_HOST_RESOLVER_RULES || '',
      CHECK_INTERVAL_MIN_SECONDS: this.ctx.config.CHECK_INTERVAL_MIN_SECONDS,
      CHECK_INTERVAL_MAX_SECONDS: this.ctx.config.CHECK_INTERVAL_MAX_SECONDS,
      MIN_REPLY_DELAY_SECONDS: this.ctx.config.MIN_REPLY_DELAY_SECONDS,
      MAX_REPLY_DELAY_SECONDS: this.ctx.config.MAX_REPLY_DELAY_SECONDS,
      MAX_REPLIES_PER_HOUR: this.ctx.config.MAX_REPLIES_PER_HOUR,
      MAX_REPLIES_PER_DAY: this.ctx.config.MAX_REPLIES_PER_DAY,
      DEEPSEEK_MODEL: this.ctx.config.DEEPSEEK_MODEL,
      DEEPSEEK_API_KEY: this.ctx.config.DEEPSEEK_API_KEY ? '[REDACTED]' : '',
      STEAM_PROFILE_URL: maskProfileUrlForDiagnostics(this.ctx.config.STEAM_PROFILE_URL)
    };
    entries.push({
      path: 'config-summary.json',
      content: JSON.stringify(sanitizeDiagnosticObject(safeConfig), null, 2)
    });

    // 4. tasks-diagnostics.json (enriched with comment context, ordered newest first)
    try {
      const recentTasks = (this.ctx.db as any).db.prepare(`
        SELECT rt.task_id, rt.steam_comment_id, rt.target_steam_id, rt.target_profile_url,
               c.commenter_name, c.classification, c.reply_source,
               SUBSTR(c.content, 1, 200) AS comment_preview,
               SUBSTR(rt.reply_text, 1, 200) AS reply_preview,
               rt.status, rt.attempt_count,
               rt.transport_retry_count, rt.uncertain_resend_count, rt.uncertain_verify_count,
               rt.uncertain_last_checked_at,
               rt.reply_fingerprint, rt.scheduled_at, rt.started_at, rt.completed_at,
               c.error_message AS error_message
        FROM reply_tasks rt
        LEFT JOIN comments c ON rt.steam_comment_id = c.steam_comment_id
        ORDER BY COALESCE(rt.started_at, rt.scheduled_at, rt.created_at) DESC, rt.task_id DESC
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

    // 6. recent-comments.json (latest 50 incoming comments with statuses & errors)
    try {
      const recentComments = (this.ctx.db as any).db.prepare(`
        SELECT steam_comment_id, commenter_steam_id, commenter_name,
               SUBSTR(content, 1, 200) AS content_preview,
               classification, reply_source,
               SUBSTR(reply, 1, 200) AS reply_preview,
               status, error_message, created_at, updated_at, replied_at
        FROM comments
        ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
        LIMIT 50
      `).all();
      entries.push({
        path: 'recent-comments.json',
        content: JSON.stringify(sanitizeDiagnosticObject(recentComments), null, 2)
      });
    } catch (e: any) {
      entries.push({
        path: 'recent-comments.json',
        content: JSON.stringify({ error: e.message })
      });
    }

    // 7. network-probe.json (DNS resolution, proxy/WattToolkit indicators, last transport & target verification snapshots)
    let steamDnsAddresses: Array<{ address: string; family: number }> = [];
    let steamDnsError: string | null = null;
    try {
      const dnsLookupPromise = dns.promises.lookup('steamcommunity.com', { all: true });
      steamDnsAddresses = await Promise.race([
        dnsLookupPromise,
        new Promise<Array<{ address: string; family: number }>>((_, reject) =>
          setTimeout(() => reject(new Error('DNS lookup timeout (2000ms)')), 2000)
        )
      ]);
    } catch (dnsErr: any) {
      steamDnsError = dnsErr?.message || String(dnsErr);
    }

    const isLoopbackSteamDns = steamDnsAddresses.some(
      (a) => a.address === '127.0.0.1' || a.address === '::1'
    );
    const networkProbe = {
      capturedAt: new Date().toISOString(),
      steamCommunityDns: {
        addresses: steamDnsAddresses,
        resolvesToLoopbackHostsProxy: isLoopbackSteamDns,
        error: steamDnsError
      },
      browserRuntime: {
        selectedBrowser: selectedBrowserInfo,
        resolvedUserAgent,
        fastHtmlFallbackEnabled,
        networkOptions: bm && typeof bm.getNetworkOptions === 'function' ? bm.getNetworkOptions() : null
      },
      acceleratorStatus:
        this.ctx.scheduler?.localAccelerator && typeof this.ctx.scheduler.localAccelerator.getStatus === 'function'
          ? this.ctx.scheduler.localAccelerator.getStatus()
          : null,
      clashSubscriptionStatus:
        this.ctx.scheduler?.clashSubscriptionManager && typeof this.ctx.scheduler.clashSubscriptionManager.getStatus === 'function'
          ? this.ctx.scheduler.clashSubscriptionManager.getStatus()
          : null,
      lastSessionHealth:
        sessionMgr && typeof sessionMgr.getCachedHealthSnapshot === 'function'
          ? sessionMgr.getCachedHealthSnapshot()
          : null,
      lastTransportDiagnostic:
        sender && typeof sender.getLastTransportDiagnostic === 'function'
          ? sender.getLastTransportDiagnostic()
          : null,
      lastVerifyDiagnostic:
        sender && typeof sender.getLastVerifyDiagnostic === 'function'
          ? sender.getLastVerifyDiagnostic()
          : null
    };
    entries.push({
      path: 'network-probe.json',
      content: JSON.stringify(sanitizeDiagnosticObject(networkProbe), null, 2)
    });

    // 8 & 9. logs-recent.txt (multi-day up to newest 3 log files) + logs-key-events.txt (filtered non-idle events)
    let logContent = '[No log files found on disk]';
    let keyEventsContent = '[No key diagnostic events found in recent logs]';
    try {
      const logDirs = [getLogsDir(), path.join(getAppRoot(), 'logs')];
      const seenPaths = new Set<string>();
      const discoveredFiles: Array<{ path: string; mtimeMs: number; size: number }> = [];
      for (const dir of logDirs) {
        if (!dir || !fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.log')) continue;
          const full = path.resolve(dir, name);
          const normKey = full.toLowerCase();
          if (seenPaths.has(normKey)) continue;
          seenPaths.add(normKey);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) {
              discoveredFiles.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {}
        }
      }
      // Sort newest first, pick up to 3 latest files (covers multi-day 24-72h runs)
      discoveredFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));

      const fallbackCandidates = [
        path.join(getLogsDir(), 'bot.log'),
        path.join(getLogsDir(), 'output.log'),
        path.join(getAppRoot(), 'logs', 'bot.log')
      ];
      const selectedFiles = discoveredFiles.slice(0, 3);
      if (selectedFiles.length === 0) {
        const fb = fallbackCandidates.find(c => fs.existsSync(c));
        if (fb) {
          const st = fs.statSync(fb);
          selectedFiles.push({ path: fb, mtimeMs: st.mtimeMs, size: st.size });
        }
      }

      if (selectedFiles.length > 0) {
        // Order oldest -> newest for chronological reading
        const chronological = [...selectedFiles].reverse();
        const totalBudgetBytes = 768 * 1024; // 768KB across up to 3 log files
        const perFileBudget = Math.floor(totalBudgetBytes / chronological.length);
        const recentChunks: string[] = [];
        const keyEventLines: string[] = [];
        const keyEventRegex = /\[(WARN|ERROR)\]|SEND_|REPLY_|UNCERTAIN|MODERATION_|SESSION_|LOGIN_|TARGET_PROFILE_|CIRCUIT|PROXY|STEAM_ACCELERATOR|CLASH_SUB_|CONFIG_UPDATED|BROWSER_|DISPATCH_|COMMENT_DIAGNOSTIC|MONITOR_CDN|STEAM_MODERATION|SAFE_TO_RESEND|RETRY_|CHECK_EXISTING|RECOVERY|DIAGNOSTIC_MARKER/i;
        const noisyIdleRegex = /\[DISPATCH_PAUSED_LOGIN_REQUIRED\]|\[NEXT_POLL_SCHEDULED\]|\[LIFECYCLE_STATE_TRANSITION\]/;

        for (const f of chronological) {
          const readBytes = Math.min(f.size, perFileBudget);
          const start = Math.max(0, f.size - readBytes);
          const buf = Buffer.alloc(readBytes);
          const fd = fs.openSync(f.path, 'r');
          try {
            fs.readSync(fd, buf, 0, buf.length, start);
          } finally {
            fs.closeSync(fd);
          }

          const text = sanitizeDiagnosticText(buf.toString('utf-8'));
          recentChunks.push(`=== ${path.basename(f.path)} ===\n${text}`);

          // Extract key non-idle events from the full file (up to 2MB read for key-event filtering)
          let fullForFilter = text;
          if (f.size > readBytes && f.size <= 2 * 1024 * 1024) {
            try {
              fullForFilter = sanitizeDiagnosticText(fs.readFileSync(f.path, 'utf-8'));
            } catch {}
          }
          const matchedLines = fullForFilter
            .split(/\r?\n/)
            .filter((line) => line && keyEventRegex.test(line) && !noisyIdleRegex.test(line));
          if (matchedLines.length > 0) {
            keyEventLines.push(`=== ${path.basename(f.path)} (${matchedLines.length} key events) ===`);
            keyEventLines.push(...matchedLines.slice(-800));
          }
        }

        logContent = recentChunks.join('\n\n');
        if (keyEventLines.length > 0) {
          const joined = keyEventLines.join('\n');
          keyEventsContent = joined.length > 512 * 1024 ? joined.slice(-512 * 1024) : joined;
        }
      }
    } catch (e: any) {
      logContent = `[Error reading logs: ${e.message}]`;
      keyEventsContent = `[Error extracting key events: ${e.message}]`;
    }
    entries.push({
      path: 'logs-recent.txt',
      content: logContent
    });
    entries.push({
      path: 'logs-key-events.txt',
      content: keyEventsContent
    });

    // 10. metadata.json
    const exportedFiles = [...entries.map((e) => e.path), 'metadata.json'];
    entries.push({
      path: 'metadata.json',
      content: JSON.stringify({
        exportedAt: new Date().toISOString(),
        version: '2.0.0',
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        exportedFiles
      }, null, 2)
    });

    return createZipArchive(entries);
  }

  private sanitizeConfigForClient(cfg: BotConfig): Record<string, any> {
    const safeConfig: Record<string, any> = { ...cfg };
    if (safeConfig.DEEPSEEK_API_KEY) {
      const raw = String(safeConfig.DEEPSEEK_API_KEY).trim();
      if (raw.length > 8) {
        safeConfig.DEEPSEEK_API_KEY = `${raw.substring(0, 3)}****${raw.substring(raw.length - 4)}`;
      } else if (raw.length > 0) {
        safeConfig.DEEPSEEK_API_KEY = '****';
      }
    }
    if (safeConfig.PROXY_PASSWORD) {
      safeConfig.PROXY_PASSWORD = '****';
    }
    if (safeConfig.CLASH_SUB_URL) {
      safeConfig.CLASH_SUB_URL = maskSubscriptionUrl(String(safeConfig.CLASH_SUB_URL));
    }
    return safeConfig;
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

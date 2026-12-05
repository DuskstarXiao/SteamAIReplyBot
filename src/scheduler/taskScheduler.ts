import { BotConfig, BotMode, BotLifecycleState } from '../config/schema';
import { RuntimeControl } from '../config/runtimeControl';
import { AppDatabase } from '../db/database';
import { CommentsRepository } from '../db/repositories/comments';
import { ReplyTasksRepository } from '../db/repositories/replyTasks';
import { InteractionUsersRepository } from '../db/repositories/interactionUsers';
import { HolidayRepository } from '../db/repositories/holiday';
import { MonitoredBoardsRepository } from '../db/repositories/monitoredBoards';
import { OutreachRepository } from '../db/repositories/outreach';
import { OutreachManager } from './outreachManager';
import { PublishedFileRedirectResolver } from '../steam/publishedFileRedirectResolver';
import { LocalClassifier } from '../rules/classifier';
import { TemplateEngine } from '../rules/templateEngine';
import { NicknameMemoryRepository } from '../db/repositories/nicknameMemory';
import { NicknameResolver } from '../reply/nicknameResolver';
import { WallNicknameInferrer } from '../reply/wallNicknameInferrer';
import { DeepSeekClient } from '../ai/deepseek';
import { AiLearner } from '../ai/learner';
import { DelayQueue } from './delayQueue';
import { RateLimiter } from './rateLimiter';
import { HolidayEngine } from './holidayEngine';
import { SteamBrowserManager } from '../steam/browser';
import { SteamLocalAccelerator } from '../steam/localAccelerator';
import { ClashSubscriptionManager } from '../steam/clashSubscriptionManager';
import { SteamAuthStore } from '../steam/steamAuthStore';
import { SteamQrAuthService } from '../steam/qrAuthService';
import { SteamHttpClient, buildProxyUrlWithAuth } from '../steam/steamHttpClient';
import { CommentMonitor, DiscoveredComment } from '../steam/commentMonitor';
import { CommentSender } from '../steam/commentSender';
import { CommentCircuitBreaker } from './commentCircuitBreaker';
import { SteamSessionManager, LoginResult } from '../steam/session';
import { HealthMonitor } from '../utils/health';
import { Logger } from '../utils/logger';
import { Banner } from '../utils/banner';
import { VisualExpressionDetector } from '../rules/visualExpressionDetector';
import { SteamModerationDetector } from '../rules/moderationDetector';
import { ReplyDecision } from '../reply/replyDecision';
import { VisualReplyGenerator } from '../reply/visualReply';
import { VisualReplyLibrary, VisualReplyItem } from '../reply/visualLibrary';
import { ReplyStrategyEngine, ReplyContext, ReplyPlan } from '../reply/replyStrategy';
import { KnowledgeStore } from '../profile/knowledgeStore';
import { ProfileAnalysisManager } from '../profile/profileAnalysisManager';
import { DeepSeekProfileCurator } from '../profile/deepseekCurator';
import {
  CommentDiagnosticLogger,
  CommentDiagnosticInfo,
  CommentScanSummaryInfo,
  AiDecisionType,
  ReplySourceType,
  ActionType,
  SkipReasonType
} from '../utils/commentDiagnostics';
import { MonitorStateRepository } from '../db/repositories/monitorState';
import * as fs from 'fs';
import * as path from 'path';
import { getPlaywrightTempDir } from '../utils/paths';
import { computeReplyFingerprint } from '../steam/commentSender';
import { TransportCircuitBreaker } from '../steam/transport/transportCircuitBreaker';
import { getZonedDateKey } from '../utils/time';

export type SessionState = 'waiting_for_login' | 'authenticated' | 'resumed';

export class TaskScheduler {
  private isRunning: boolean = false;
  private timerHandle: NodeJS.Timeout | null = null;
  public isInteractiveLoginActive: boolean = false;
  public commentsRepo: CommentsRepository;
  public replyTasksRepo: ReplyTasksRepository;
  public interactionRepo: InteractionUsersRepository;
  public holidayRepo: HolidayRepository;
  public monitoredBoardsRepo: MonitoredBoardsRepository;
  public outreachRepo: OutreachRepository;
  public outreachManager: OutreachManager;
  public redirectResolver: PublishedFileRedirectResolver;
  public templateEngine: TemplateEngine;
  public nicknameMemoryRepo: NicknameMemoryRepository;
  public nicknameResolver: NicknameResolver;
  public wallNicknameInferrer: WallNicknameInferrer;
  public classifier: LocalClassifier;
  public deepseek: DeepSeekClient;
  public learner: AiLearner;
  public delayQueue: DelayQueue;
  public rateLimiter: RateLimiter;
  public holidayEngine: HolidayEngine;
  public browserManager: SteamBrowserManager;
  public localAccelerator: SteamLocalAccelerator;
  public clashSubscriptionManager: ClashSubscriptionManager;
  public authStore: SteamAuthStore;
  public qrAuthService: SteamQrAuthService;
  public httpClient: SteamHttpClient;
  public sessionManager: SteamSessionManager;
  public commentMonitor: CommentMonitor;
  public commentSender: CommentSender;
  public circuitBreaker: CommentCircuitBreaker;
  public transportCircuitBreaker: TransportCircuitBreaker;
  public healthMonitor: HealthMonitor;
  public visualReplyLibrary: VisualReplyLibrary;
  public knowledgeStore: KnowledgeStore;
  public profileAnalysisManager: ProfileAnalysisManager;
  public monitorStateRepo: MonitorStateRepository;
  public logger: Logger;
  public sessionState: SessionState = 'waiting_for_login';
  public lastPolledAt: string | null = null;
  public nextPollExpectedAt: string | null = null;
  public lastPollDurationMs: number = 0;
  public lastCatchupCommentsCount: number = 0;
  public lastPollLagDetected: boolean = false;
  public lastPollLagSeconds: number = 0;
  private pendingImmediatePoll: boolean = false;
  private pendingFollowUpDelayMs: number | null = null;
  public lastSendResult: { target: string; status: string; timestamp: string; commentId?: string; message?: string } | null = null;
  public botMode: BotMode = 'AI_ENHANCED';
  public lifecycleState: BotLifecycleState = 'STOPPED';
  public lastError: string | null = null;
  private startTime: number;
  private isCycleRunning: boolean = false;
  private cycleStartedAt: number = 0;
  private activeCycleId: number = 0;
  private lifecycleEpoch: number = 0;
  private lastMaintenanceAt: number = 0;
  private lastAiRequestAt: number = 0;
  private steamRateLimitCooldownUntil: number = 0;
  private readonly BROWSER_RECYCLE_MS: number = 6 * 60 * 60 * 1000;
  private readonly CYCLE_WATCHDOG_MS: number = 10 * 60 * 1000;
  private activeTransitionPromise: Promise<{ success: boolean; message?: string }> | null = null;

  constructor(
    private config: BotConfig,
    private db: AppDatabase,
    logger?: Logger
  ) {
    this.logger = logger || new Logger();
    this.startTime = Date.now();
    this.botMode = config.BOT_MODE || (config.BOT_ENABLED ? 'AI_ENHANCED' : 'DISABLED');
    this.lifecycleState = 'STOPPED';

    this.commentsRepo = new CommentsRepository(this.db);
    this.replyTasksRepo = new ReplyTasksRepository(this.db);
    this.interactionRepo = new InteractionUsersRepository(this.db);
    this.holidayRepo = new HolidayRepository(this.db);
    this.monitoredBoardsRepo = new MonitoredBoardsRepository(this.db);
    this.outreachRepo = new OutreachRepository(this.db);
    this.nicknameMemoryRepo = new NicknameMemoryRepository(this.db);
    this.nicknameResolver = new NicknameResolver(this.nicknameMemoryRepo);
    this.monitorStateRepo = new MonitorStateRepository(this.db);

    this.templateEngine = new TemplateEngine();
    this.classifier = new LocalClassifier(
      this.templateEngine,
      undefined,
      (config.DEFAULT_LANGUAGE as 'zh' | 'en' | 'ja') || 'zh'
    );
    this.deepseek = new DeepSeekClient(config.DEEPSEEK_API_KEY, config.DEEPSEEK_MODEL, config.DEEPSEEK_BASE_URL);
    this.learner = new AiLearner();
    this.visualReplyLibrary = new VisualReplyLibrary();
    this.knowledgeStore = new KnowledgeStore();

    this.delayQueue = new DelayQueue(
      this.replyTasksRepo,
      config.MIN_REPLY_DELAY_SECONDS,
      config.MAX_REPLY_DELAY_SECONDS
    );
    this.rateLimiter = new RateLimiter(
      this.replyTasksRepo,
      config.MAX_REPLIES_PER_HOUR,
      config.MAX_REPLIES_PER_DAY,
      this.outreachRepo
    );
    this.holidayEngine = new HolidayEngine(this.interactionRepo, this.holidayRepo, this.config);
    this.outreachManager = new OutreachManager(
      this.interactionRepo,
      this.outreachRepo,
      this.nicknameResolver,
      this.deepseek,
      this.logger
    );

    const navTimeoutMs = config.STEAM_TIMEOUT_MS || 35000;
    this.localAccelerator = new SteamLocalAccelerator(this.logger, {
      customIps: config.STEAM_ACCELERATOR_CUSTOM_IPS
    });
    this.clashSubscriptionManager = new ClashSubscriptionManager(this.logger);
    this.authStore = new SteamAuthStore();
    this.qrAuthService = new SteamQrAuthService(this.authStore, this.logger);
    this.httpClient = new SteamHttpClient(this.authStore, this.logger, {
      proxyConfig: {
        proxyServer: config.PROXY_SERVER,
        proxyUsername: config.PROXY_USERNAME,
        proxyPassword: config.PROXY_PASSWORD
      },
      timeoutMs: navTimeoutMs,
      refreshCookiesFn: () => this.qrAuthService.refreshWebCookies(this.getEffectiveProxyUrl())
    });

    this.wallNicknameInferrer = new WallNicknameInferrer(
      this.httpClient,
      this.nicknameMemoryRepo,
      this.deepseek,
      this.logger,
      () => this.authStore.load()?.steamId64 || null
    );

    this.browserManager = new SteamBrowserManager(this.logger, {
      headless: config.HEADLESS !== false,
      executablePath: config.BROWSER_PATH || config.BROWSER_EXECUTABLE_PATH,
      browserMode: config.BROWSER_MODE,
      channel: config.BROWSER_CHANNEL,
      proxyServer: config.PROXY_SERVER,
      proxyBypass: config.PROXY_BYPASS,
      proxyUsername: config.PROXY_USERNAME,
      proxyPassword: config.PROXY_PASSWORD,
      hostResolverRules: config.BROWSER_HOST_RESOLVER_RULES
    });

    const useHttpFn = () => this.isUsingHttpEngine();
    this.sessionManager = new SteamSessionManager(this.browserManager, this.logger, navTimeoutMs);
    this.sessionManager.setHttpClient(this.httpClient, useHttpFn);

    this.commentMonitor = new CommentMonitor(this.browserManager, config.STEAM_PROFILE_URL, this.logger, navTimeoutMs);
    this.commentMonitor.setHttpClient(this.httpClient, useHttpFn);

    this.commentSender = new CommentSender(this.browserManager, config.STEAM_PROFILE_URL, this.logger, {
      navigationTimeoutMs: navTimeoutMs
    });
    this.commentSender.setHttpClient(this.httpClient, useHttpFn);
    this.redirectResolver = new PublishedFileRedirectResolver({
      httpClient: this.httpClient,
      interactionRepo: this.interactionRepo,
      logger: this.logger,
      getBotSteamId64: () =>
        this.authStore.load()?.steamId64 || this.sessionManager?.getCachedSessionInfo()?.steamId64 || null
    });
    this.commentSender.setRedirectResolver(this.redirectResolver, () => ({
      enabled: this.config.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE !== false,
      requireSameOwner: this.config.REDIRECT_REQUIRE_SAME_OWNER !== false
    }));

    this.circuitBreaker = new CommentCircuitBreaker(this.logger);
    this.transportCircuitBreaker = new TransportCircuitBreaker(this.logger);
    this.healthMonitor = new HealthMonitor(this.logger, config.MEMORY_WARNING_MB, config.MEMORY_CRITICAL_MB);

    const curator = new DeepSeekProfileCurator(this.deepseek, this.logger);
    this.profileAnalysisManager = new ProfileAnalysisManager({
      curator,
      store: this.knowledgeStore,
      logger: this.logger,
      browserManager: this.browserManager,
      httpClient: this.httpClient,
      shouldUseHttpEngine: useHttpFn
    });

    // When QR login succeeds, seamlessly transition session to resumed & close any idle browser
    this.qrAuthService.setOnAuthenticatedCallback(async (stored) => {
      if (!this.config.STEAM_PROFILE_URL && stored.profileUrl) {
        this.config.STEAM_PROFILE_URL = stored.profileUrl;
      }
      const effectiveUrl = this.config.STEAM_PROFILE_URL || stored.profileUrl;
      if (effectiveUrl) {
        this.commentMonitor.setProfileUrl(effectiveUrl);
        this.commentSender.setMyProfileUrl(effectiveUrl, stored.steamId64);
      }
      if (this.isUsingHttpEngine() && this.browserManager.isContextActive()) {
        await this.browserManager.close().catch(() => {});
      }
      const health = await this.sessionManager.checkSessionHealth().catch(() => null);
      if (health && health.valid) {
        this.syncSessionStateFromHealth(health);
      } else {
        this.transitionSessionState('authenticated');
        this.transitionSessionState('resumed');
        this.requestImmediatePoll();
      }
    });
  }

  public isUsingHttpEngine(): boolean {
    if (this.config.TRANSPORT_MODE === 'browser') {
      return false;
    }
    return Boolean(this.httpClient && this.httpClient.isAuthenticatedReady());
  }

  public getEffectiveProxyUrl(): string {
    if (this.config.CLASH_SUB_ENABLED && this.clashSubscriptionManager?.isRunning()) {
      return this.clashSubscriptionManager.getProxyUrl();
    }
    if (this.config.PROXY_SERVER && this.config.PROXY_SERVER.trim()) {
      return buildProxyUrlWithAuth({
        proxyServer: this.config.PROXY_SERVER,
        proxyUsername: this.config.PROXY_USERNAME,
        proxyPassword: this.config.PROXY_PASSWORD
      });
    }
    return '';
  }

  /**
   * Automatically scans a frequent mutual commenter's Steam profile wall (respecting cooldown,
   * manual overrides, and a strict 8s non-blocking deadline) to infer how friends address them.
   */
  public async maybeInferNicknameForFrequentUser(
    steamId: string,
    profileUrl?: string,
    displayName?: string
  ): Promise<void> {
    if (!steamId || !this.wallNicknameInferrer) return;
    if (this.config.NICKNAME_INFER_ENABLED === false) return;

    try {
      const user = this.interactionRepo.findBySteamId(steamId);
      if (!user || user.blacklisted === 1) return;

      const minInteractions = Math.max(1, this.config.NICKNAME_INFER_MIN_INTERACTIONS ?? 3);
      const isFrequent =
        Number(user.favorite) === 1 ||
        (user.interaction_count || 0) >= minInteractions ||
        (user.replied_count || 0) >= Math.max(2, minInteractions - 1);
      if (!isFrequent) return;

      const cooldownDays = Math.max(1, this.config.NICKNAME_INFER_COOLDOWN_DAYS ?? 14);
      if (!this.wallNicknameInferrer.shouldAutoInfer(steamId, cooldownDays)) return;

      const useAi = Boolean(this.effectiveBotMode === 'AI_ENHANCED' && this.config.DEEPSEEK_API_KEY);
      const inferPromise = this.wallNicknameInferrer.inferForUser({
        steamId,
        profileUrl: profileUrl || user.profile_url,
        displayName: displayName || user.display_name,
        useAi,
        autoApply: this.config.NICKNAME_INFER_AUTO_APPLY !== false,
        cooldownDays
      });

      const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
      await Promise.race([inferPromise, timeoutPromise]);
    } catch (err: any) {
      this.logger.warn('WALL_NICKNAME_AUTO_INFER_ERROR', {
        steamId,
        error: err?.message || String(err)
      });
    }
  }

  public getSessionState(): SessionState {
    return this.sessionState;
  }

  public transitionSessionState(target: SessionState): void {
    const from = this.sessionState;
    if (from === target) return;

    this.sessionState = target;
    this.logger.info('SESSION_STATE_TRANSITION', { from, to: target });

    if (target === 'resumed') {
      const resumedCount = this.replyTasksRepo.resumeWaitingForLoginTasks();
      this.logger.info('SESSION_RESUMED_TASKS', { resumedCount });
    }
  }

  public syncSessionStateFromHealth(health: { valid: boolean; status?: string; reason?: string } | null | undefined): void {
    if (!health) return;
    if (health.valid) {
      if (this.sessionState === 'waiting_for_login') {
        this.transitionSessionState('authenticated');
        this.transitionSessionState('resumed');
        this.requestImmediatePoll();
      } else if (this.sessionState !== 'resumed') {
        this.transitionSessionState('authenticated');
      }
      return;
    }

    if (health.status === 'SESSION_INVALID') {
      if (this.sessionState !== 'waiting_for_login') {
        this.transitionSessionState('waiting_for_login');
      }
    }
  }

  public setLifecycleState(state: BotLifecycleState, error?: string | null): void {
    const prevState = this.lifecycleState;
    this.lifecycleState = state;
    if (error !== undefined) {
      this.lastError = error;
    }
    if (prevState !== state) {
      this.logger.info('LIFECYCLE_STATE_TRANSITION', { from: prevState, to: state, error: this.lastError });
      RuntimeControl.update({ lifecycleState: state, lastError: this.lastError });
    }
  }

  public setBotMode(mode: BotMode): void {
    const prevMode = this.botMode;
    this.botMode = mode;
    this.config.BOT_MODE = mode;
    this.config.BOT_ENABLED = mode !== 'DISABLED';
    this.logger.info('BOT_MODE_TRANSITION', { from: prevMode, to: mode });
    RuntimeControl.update({ mode, botEnabled: this.config.BOT_ENABLED });
  }

  public get effectiveBotMode(): BotMode {
    if (!this.config.BOT_ENABLED) {
      return 'DISABLED';
    }
    if (this.botMode === 'DISABLED') {
      return this.config.BOT_MODE && this.config.BOT_MODE !== 'DISABLED'
        ? this.config.BOT_MODE
        : 'AI_ENHANCED';
    }
    return this.botMode;
  }

  public getBrowserState(): 'ACTIVE' | 'RELEASED' {
    return this.browserManager && this.browserManager.isContextActive() ? 'ACTIVE' : 'RELEASED';
  }

  /**
   * Synchronizes the built-in Steam Local Accelerator and BrowserManager network/proxy options
   * with the current BotConfig. When STEAM_ACCELERATOR_ENABLED is true, the built-in local
   * accelerator starts and takes over browser Steam traffic with SPKI pinning (bypassing desktop
   * WattToolkit/hosts & manual PROXY_SERVER). When false, it stops cleanly and restores manual
   * PROXY_SERVER or direct routing.
   */
  public async applyNetworkAndAcceleratorConfig(
    restartBrowserIfActive: boolean = true,
    options?: { refreshEndpointsIfRunning?: boolean }
  ): Promise<{ acceleratorRunning: boolean; clashRunning: boolean; browserRestarted: boolean }> {
    const clashEnabled = Boolean(this.config.CLASH_SUB_ENABLED);
    const builtinEnabled = !clashEnabled && Boolean(this.config.STEAM_ACCELERATOR_ENABLED);
    this.localAccelerator.setCustomIps(this.config.STEAM_ACCELERATOR_CUSTOM_IPS);

    let optionsChanged = false;
    if (clashEnabled) {
      if (this.localAccelerator.isRunning()) {
        await this.localAccelerator.stop();
      }
      if (!this.clashSubscriptionManager.isRunning()) {
        if (this.clashSubscriptionManager.hasCachedSubscription()) {
          await this.clashSubscriptionManager.start(this.config.CLASH_SUB_SELECTED_NODE);
        } else if (this.config.CLASH_SUB_URL && this.config.CLASH_SUB_URL.trim()) {
          await this.clashSubscriptionManager.importSubscription({
            url: this.config.CLASH_SUB_URL.trim(),
            autoStart: true,
            selectedNode: this.config.CLASH_SUB_SELECTED_NODE
          });
        }
      }
      if (this.clashSubscriptionManager.isRunning()) {
        optionsChanged = this.browserManager.updateNetworkOptions({
          proxyServer: this.clashSubscriptionManager.getProxyUrl(),
          proxyBypass: this.config.PROXY_BYPASS || '127.0.0.1,localhost,*.deepseek.com',
          proxyUsername: '',
          proxyPassword: '',
          hostResolverRules: '',
          spkiPin: ''
        });
        if (typeof this.browserManager.enableFastHtmlFallback === 'function') {
          this.browserManager.enableFastHtmlFallback(0);
        }
      }
    } else if (builtinEnabled) {
      if (this.clashSubscriptionManager.isRunning()) {
        await this.clashSubscriptionManager.stop();
      }
      if (!this.localAccelerator.isRunning()) {
        await this.localAccelerator.start();
      } else if (options?.refreshEndpointsIfRunning) {
        await this.localAccelerator.refreshEndpoints();
      }
      optionsChanged = this.browserManager.updateNetworkOptions({
        proxyServer: this.localAccelerator.getProxyUrl(),
        proxyBypass: this.config.PROXY_BYPASS || '127.0.0.1,localhost,*.deepseek.com',
        proxyUsername: '',
        proxyPassword: '',
        hostResolverRules: '',
        spkiPin: this.localAccelerator.getSpkiPin()
      });
      // Reset any prior slow-CDN abort flag so full Steam scripts load via the accelerator
      if (typeof this.browserManager.enableFastHtmlFallback === 'function') {
        this.browserManager.enableFastHtmlFallback(0);
      }
    } else {
      if (this.clashSubscriptionManager.isRunning()) {
        await this.clashSubscriptionManager.stop();
      }
      if (this.localAccelerator.isRunning()) {
        await this.localAccelerator.stop();
      }
      optionsChanged = this.browserManager.updateNetworkOptions({
        proxyServer: this.config.PROXY_SERVER || '',
        proxyBypass: this.config.PROXY_BYPASS || '127.0.0.1,localhost,*.deepseek.com',
        proxyUsername: this.config.PROXY_USERNAME || '',
        proxyPassword: this.config.PROXY_PASSWORD || '',
        hostResolverRules: this.config.BROWSER_HOST_RESOLVER_RULES || '',
        spkiPin: ''
      });
    }

    // Always keep Pure HTTP Engine proxy synchronized with active Clash / manual PROXY_SERVER
    if (this.httpClient) {
      if (clashEnabled && this.clashSubscriptionManager.isRunning()) {
        this.httpClient.setProxy({ proxyServer: this.clashSubscriptionManager.getProxyUrl() });
      } else {
        this.httpClient.setProxy({
          proxyServer: this.config.PROXY_SERVER || '',
          proxyUsername: this.config.PROXY_USERNAME || '',
          proxyPassword: this.config.PROXY_PASSWORD || ''
        });
      }
    }

    let browserRestarted = false;
    if (
      restartBrowserIfActive &&
      optionsChanged &&
      !this.isInteractiveLoginActive &&
      typeof this.browserManager.isContextActive === 'function' &&
      this.browserManager.isContextActive() &&
      typeof this.browserManager.resetContext === 'function'
    ) {
      try {
        await this.browserManager.resetContext();
        browserRestarted = true;
        this.logger.info('BROWSER_RESTARTED_FOR_NETWORK_CONFIG', {
          clashSubscription: clashEnabled && this.clashSubscriptionManager.isRunning(),
          builtinAccelerator: builtinEnabled,
          proxyServer: clashEnabled && this.clashSubscriptionManager.isRunning()
            ? this.clashSubscriptionManager.getProxyUrl()
            : builtinEnabled
              ? this.localAccelerator.getProxyUrl()
              : (this.config.PROXY_SERVER ? '(configured)' : '(direct)')
        });
      } catch (restartErr: any) {
        this.logger.warn('BROWSER_RESTART_FOR_NETWORK_FAILED', {
          error: restartErr?.message || String(restartErr)
        });
      }
    }

    return {
      acceleratorRunning: this.localAccelerator.isRunning(),
      clashRunning: this.clashSubscriptionManager.isRunning(),
      browserRestarted
    };
  }

  /**
   * Browser Mode Transition Orchestration for Interactive Login:
   * HEADLESS_RUNNING -> Pause Scheduler -> Close headless context ->
   * Release profile lock -> Launch visible browser (headless: false) ->
   * User logs in -> Verify session -> Close visible browser ->
   * Restart headless browser -> Verify health -> Resume Scheduler
   */
  public async runInteractiveLoginWorkflow(expectedSteamId?: string): Promise<LoginResult> {
    if (this.isInteractiveLoginActive) {
      this.logger.warn('INTERACTIVE_LOGIN_ALREADY_ACTIVE', 'Interactive login already in progress');
      return {
        type: 'LOGIN_INVALID',
        success: false,
        message: 'ALREADY_IN_PROGRESS'
      };
    }

    this.isInteractiveLoginActive = true;

    // 1. INTERACTIVE_LOGIN_PREPARE: Pause scheduling and log intent
    this.logger.info('INTERACTIVE_LOGIN_PREPARE', {
      profileDir: this.browserManager.getProfileDir(),
      currentSessionState: this.sessionState
    });

    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }

    let loginResult: LoginResult;

    try {
      // 2. HEADLESS_BROWSER_CLOSING: Close current persistent headless context
      this.logger.info('HEADLESS_BROWSER_CLOSING', {
        chromiumPid: this.browserManager.getChromiumPid(),
        profileDir: this.browserManager.getProfileDir()
      });
      await this.browserManager.close();

      // 3. HEADLESS_BROWSER_CLOSED: Confirm profileDir lock released
      this.logger.info('HEADLESS_BROWSER_CLOSED', {
        profileDir: this.browserManager.getProfileDir()
      });

      // Ensure built-in accelerator / network options are active for visible login window too
      try {
        await this.applyNetworkAndAcceleratorConfig(false);
      } catch (accelErr: any) {
        this.logger.warn('INTERACTIVE_LOGIN_ACCELERATOR_INIT_ERROR', { error: accelErr?.message || String(accelErr) });
      }

      // 4. INTERACTIVE_BROWSER_LAUNCHING: Switch to visible mode (headless: false)
      const resolvedExe = this.browserManager.resolveExecutablePath();
      this.logger.info('INTERACTIVE_BROWSER_LAUNCHING', {
        headless: false,
        profileDir: this.browserManager.getProfileDir(),
        executablePath: resolvedExe || 'bundled/default'
      });

      this.browserManager.setHeadless(false);

      try {
        await this.browserManager.getContext();
      } catch (launchErr: any) {
        this.logger.error('INTERACTIVE_LOGIN_FAILED', {
          error: launchErr.message || String(launchErr),
          profileDir: this.browserManager.getProfileDir(),
          executablePath: resolvedExe || 'bundled/default',
          headless: false,
          browserContextState: 'failed_to_launch'
        });
        throw launchErr;
      }

      // 5. INTERACTIVE_BROWSER_LAUNCHED: Visible browser verified opened
      this.logger.info('INTERACTIVE_BROWSER_LAUNCHED', {
        chromiumPid: this.browserManager.getChromiumPid(),
        profileDir: this.browserManager.getProfileDir(),
        headless: false
      });

      // 6. Run interactive login flow
      loginResult = await this.sessionManager.runInteractiveLogin(expectedSteamId);

    } catch (err: any) {
      this.logger.error('INTERACTIVE_LOGIN_FAILED', {
        error: err.message || String(err),
        profileDir: this.browserManager.getProfileDir(),
        executablePath: this.browserManager.resolveExecutablePath() || 'bundled/default',
        headless: false,
        browserContextState: 'error'
      });
      loginResult = {
        type: 'LOGIN_INVALID',
        success: false,
        message: err.message || 'INTERACTIVE_LOGIN_FAILED'
      };
    } finally {
      // 7. INTERACTIVE_BROWSER_CLOSING: Close visible browser
      this.logger.info('INTERACTIVE_BROWSER_CLOSING', {
        profileDir: this.browserManager.getProfileDir()
      });
      if (typeof this.browserManager.isContextActive !== 'function' || this.browserManager.isContextActive()) {
        await this.browserManager.close();
      }

      // 8. HEADLESS_BROWSER_RESTARTING: Restore headless persistent browser
      this.logger.info('HEADLESS_BROWSER_RESTARTING', {
        headless: this.config.HEADLESS !== false,
        profileDir: this.browserManager.getProfileDir()
      });
      this.browserManager.setHeadless(this.config.HEADLESS !== false);

      try {
        await this.browserManager.getContext();
      } catch (restartErr: any) {
        this.logger.error('HEADLESS_BROWSER_RESTART_ERROR', { error: restartErr.message });
      }

      this.isInteractiveLoginActive = false;
    }

    // 9. Post-login evaluation & scheduler resumption
    if (loginResult.success && loginResult.type === 'LOGIN_SUCCESS') {
      const health = await this.sessionManager.checkSessionHealth();
      if (health.valid) {
        this.logger.info('SESSION_HEALTH_OK', {
          steamId: health.steamId64,
          accountName: health.accountName
        });
        this.transitionSessionState('authenticated');
        this.transitionSessionState('resumed');
      } else if (health.status === 'HEALTH_CHECK_UNAVAILABLE') {
        this.logger.warn('LOGIN_POSTCHECK_UNAVAILABLE', {
          reason: health.reason,
          note: 'Visible interactive login succeeded, but headless re-check encountered network/proxy/target unavailability'
        });
        this.transitionSessionState('waiting_for_login');
      } else {
        this.logger.warn('LOGIN_POSTCHECK_INVALID', {
          reason: health.reason,
          cookieSessionMismatch: health.cookieSessionMismatch
        });
        this.transitionSessionState('waiting_for_login');
      }
    } else if (loginResult.success && loginResult.type === 'LOGIN_HEALTH_CHECK_UNAVAILABLE') {
      this.logger.warn('LOGIN_FLOW_HEALTH_CHECK_UNAVAILABLE', {
        reason: loginResult.session?.reason || loginResult.message
      });
      this.transitionSessionState('waiting_for_login');
    } else {
      this.transitionSessionState('waiting_for_login');
    }

    this.logger.info('LOGIN_FLOW_COMPLETED', {
      success: loginResult.success,
      type: loginResult.type,
      sessionState: this.sessionState
    });

    if (this.isRunning) {
      this.scheduleNextPoll(1000);
    }

    return loginResult;
  }

  public async start(options?: { isBackground?: boolean }): Promise<void> {
    this.setLifecycleState('STARTING');
    this.isRunning = true;
    const runtimeInit = RuntimeControl.load(this.config.BOT_ENABLED, this.config.EMERGENCY_STOP, this.botMode);
    this.botMode = runtimeInit.mode;
    this.config.BOT_MODE = runtimeInit.mode;
    this.config.BOT_ENABLED = runtimeInit.botEnabled;
    this.config.EMERGENCY_STOP = runtimeInit.emergencyStop;
    if (runtimeInit.dryRunOverride !== null && runtimeInit.dryRunOverride !== undefined) {
      this.config.DRY_RUN = runtimeInit.dryRunOverride;
    }
    this.logger.info('SCHEDULER_STARTED', { dryRun: this.config.DRY_RUN, headless: this.config.HEADLESS, mode: this.botMode });

    // Windows Autostart / Background boot settling delay
    // Allows Windows Desktop DWM, network, DPAPI, Defender scan, and Edge startup boost to settle
    const isBackgroundBoot = Boolean(options?.isBackground || process.argv.includes('--background') || process.env.STEAM_BOT_AUTOSTART === '1');
    if (isBackgroundBoot) {
      this.logger.info('BOOT_SETTLING_DELAY_START', {
        reason: 'Waiting for Windows desktop, network, and background browser processes to stabilize',
        delaySeconds: 30
      });
      console.log('[SteamAIReplyBot] ⏳ 开机/后台自启环境沉降等待中 (30秒)... 等待 Windows 桌面与网络初始化就绪');
      await new Promise(resolve => setTimeout(resolve, 30000));
      this.logger.info('BOOT_SETTLING_DELAY_COMPLETED', { delaySeconds: 30 });
    }

    // Step -1: Initialize Built-in Steam Accelerator / Network routing before first Chromium launch
    try {
      await this.applyNetworkAndAcceleratorConfig(false);
    } catch (accelErr: any) {
      this.logger.warn('STARTUP_ACCELERATOR_INIT_ERROR', { error: accelErr?.message || String(accelErr) });
    }

    // Step 0: Authenticated Session Health Check on startup
    let authCheck: any = { valid: false, reason: 'INITIALIZING' };
    try {
      authCheck = await this.sessionManager.checkSessionHealth();
    } catch (healthErr: any) {
      this.logger.warn('STARTUP_SESSION_CHECK_ERROR', { error: healthErr.message });
      authCheck = { valid: false, reason: healthErr.message };
    }

    if (!this.isRunning || this.lifecycleState === 'STOPPING' || this.lifecycleState === 'STOPPED') {
      return;
    }

    if (authCheck.valid) {
      this.transitionSessionState('authenticated');
      this.logger.info('SESSION_HEALTH_OK', {
        steamId: authCheck.steamId64,
        accountName: authCheck.accountName
      });

      // Run lightweight DB-only crash recovery right at startup;
      // defer remote profile checks (uncertain & moderation recovery) into the first poll cycle
      // so initial comment scanning & UI status transitions start immediately.
      if (!this.isInteractiveLoginActive) {
        await this.runCrashRecovery();
      }
    } else {
      this.transitionSessionState('waiting_for_login');
      this.logger.warn('LOGIN_REQUIRED', {
        reason: 'STARTUP_SESSION_HEALTH_FAILED',
        detail: authCheck.reason
      });
      this.logger.info('STARTUP_RECOVERY_DEFERRED', {
        reason: 'Session requires login or interactive login active. Recovery steps deferred to post-login polling cycles.'
      });
    }

    const postRecoveryState = this.lifecycleState as BotLifecycleState;
    if (this.isRunning && postRecoveryState !== 'STOPPING' && postRecoveryState !== 'STOPPED') {
      this.setLifecycleState('WAITING');
      this.scheduleNextPoll(1000); // First comment scan right away (~1s)
    }
  }

  /**
   * Software-level graceful stop of the bot:
   * 1. Stops polling and reply dispatching
   * 2. Safely releases Browser / Context via browserManager.close()
   * 3. Retains all database records, tasks, and cookies completely intact
   * 4. Does NOT close the database (UI/API remains 100% online)
   * 5. Transitions lifecycleState: STOPPING -> STOPPED
   * 6. Idempotent & non-reentrant
   */
  public setBotEnabledState(enabled: boolean, emergencyStop?: boolean): void {
    this.config.BOT_ENABLED = enabled;
    if (emergencyStop !== undefined) {
      this.config.EMERGENCY_STOP = emergencyStop;
    }
    if (!enabled) {
      this.botMode = 'DISABLED';
      this.config.BOT_MODE = 'DISABLED';
    } else if (this.botMode === 'DISABLED') {
      this.botMode = 'AI_ENHANCED';
      this.config.BOT_MODE = 'AI_ENHANCED';
    }
  }

  public triggerEmergencyStop(): number {
    this.config.EMERGENCY_STOP = true;
    RuntimeControl.update({ emergencyStop: true });
    const cancelledReplies = this.replyTasksRepo.cancelAllPendingTasks();
    const cancelledOutreach = this.outreachRepo ? this.outreachRepo.cancelAllPendingOutreachTasks('EMERGENCY_STOPPED') : 0;
    return cancelledReplies + cancelledOutreach;
  }

  public applyConfigUpdate(updated: Partial<BotConfig>): void {
    if (updated.DEEPSEEK_API_KEY !== undefined || updated.DEEPSEEK_MODEL !== undefined || updated.DEEPSEEK_BASE_URL !== undefined) {
      if (typeof (this.deepseek as any).updateConfig === 'function') {
        (this.deepseek as any).updateConfig({
          apiKey: this.config.DEEPSEEK_API_KEY,
          model: this.config.DEEPSEEK_MODEL,
          baseUrl: this.config.DEEPSEEK_BASE_URL
        });
      }
    }
    if (updated.MIN_REPLY_DELAY_SECONDS !== undefined || updated.MAX_REPLY_DELAY_SECONDS !== undefined) {
      if (typeof (this.delayQueue as any).updateBounds === 'function') {
        (this.delayQueue as any).updateBounds(this.config.MIN_REPLY_DELAY_SECONDS, this.config.MAX_REPLY_DELAY_SECONDS);
      }
    }
    if (updated.MAX_REPLIES_PER_HOUR !== undefined || updated.MAX_REPLIES_PER_DAY !== undefined) {
      if (typeof (this.rateLimiter as any).updateLimits === 'function') {
        (this.rateLimiter as any).updateLimits(this.config.MAX_REPLIES_PER_HOUR, this.config.MAX_REPLIES_PER_DAY);
      }
    }
    if (updated.TIMEZONE !== undefined && typeof this.logger.setTimezone === 'function') {
      this.logger.setTimezone(this.config.TIMEZONE);
    }
    if (updated.DEFAULT_LANGUAGE !== undefined && typeof (this.classifier as any).setDefaultLanguage === 'function') {
      (this.classifier as any).setDefaultLanguage((this.config.DEFAULT_LANGUAGE as 'zh' | 'en' | 'ja') || 'zh');
    }
    if (updated.STEAM_PROFILE_URL !== undefined) {
      if (typeof (this.commentMonitor as any).setProfileUrl === 'function') {
        (this.commentMonitor as any).setProfileUrl(this.config.STEAM_PROFILE_URL);
      }
      if (typeof (this.commentSender as any).setMyProfileUrl === 'function') {
        (this.commentSender as any).setMyProfileUrl(this.config.STEAM_PROFILE_URL);
      }
    }
    if (updated.STEAM_TIMEOUT_MS !== undefined && this.config.STEAM_TIMEOUT_MS) {
      if (typeof (this.sessionManager as any).setNavigationTimeoutMs === 'function') {
        (this.sessionManager as any).setNavigationTimeoutMs(this.config.STEAM_TIMEOUT_MS);
      }
      if (typeof (this.commentMonitor as any).setNavigationTimeoutMs === 'function') {
        (this.commentMonitor as any).setNavigationTimeoutMs(this.config.STEAM_TIMEOUT_MS);
      }
      if (this.httpClient) {
        this.httpClient.setTimeoutMs(this.config.STEAM_TIMEOUT_MS);
      }
    }
    if (
      updated.PROXY_SERVER !== undefined ||
      updated.PROXY_USERNAME !== undefined ||
      updated.PROXY_PASSWORD !== undefined ||
      updated.CLASH_SUB_ENABLED !== undefined
    ) {
      if (this.httpClient) {
        const effProxy = this.getEffectiveProxyUrl();
        this.httpClient.setProxy(effProxy ? { proxyServer: effProxy } : {});
      }
    }
  }

  public async stopBot(): Promise<{ success: boolean; message?: string }> {
    if (this.lifecycleState === 'STOPPED') {
      return { success: true, message: 'Bot is already stopped.' };
    }
    if (this.activeTransitionPromise) {
      if (this.lifecycleState === 'STOPPING') {
        return this.activeTransitionPromise;
      }
      // Wait for an in-flight resume/start transition to finish before stopping (eliminates concurrency race)
      await this.activeTransitionPromise.catch(() => {});
      if ((this.lifecycleState as BotLifecycleState) === 'STOPPED') {
        return { success: true, message: 'Bot is already stopped.' };
      }
    }

    const transition = (async () => {
      this.logger.info('STOP_BOT_REQUESTED', { currentState: this.lifecycleState });
      this.lifecycleEpoch++;
      this.setLifecycleState('STOPPING');

      if (this.timerHandle) {
        clearTimeout(this.timerHandle);
        this.timerHandle = null;
      }
      this.isRunning = false;
      this.pendingFollowUpDelayMs = null;
      this.nextPollExpectedAt = null;

      try {
        await this.browserManager.close();
      } catch (err: any) {
        this.logger.warn('BROWSER_CLOSE_WARNING', { error: err.message });
      }

      this.setLifecycleState('STOPPED');
      this.logger.info('BOT_STOPPED_SAFELY', {
        lifecycleState: this.lifecycleState,
        browserState: this.getBrowserState()
      });
      return { success: true, message: 'Bot successfully stopped.' };
    })();

    this.activeTransitionPromise = transition;
    try {
      return await transition;
    } finally {
      this.activeTransitionPromise = null;
    }
  }

  public async resumeBot(): Promise<{ success: boolean; message?: string }> {
    if (this.lifecycleState === 'WAITING' || this.lifecycleState === 'RUNNING') {
      return { success: true, message: 'Bot is already running.' };
    }
    if (this.activeTransitionPromise) {
      if (this.lifecycleState === 'STARTING') {
        return this.activeTransitionPromise;
      }
      await this.activeTransitionPromise.catch(() => {});
      const postWaitState = this.lifecycleState as BotLifecycleState;
      if (postWaitState === 'WAITING' || postWaitState === 'RUNNING') {
        return { success: true, message: 'Bot is already running.' };
      }
    }

    const transition = (async () => {
      this.logger.info('RESUME_BOT_REQUESTED', { currentState: this.lifecycleState });
      this.lifecycleEpoch++;
      this.setLifecycleState('STARTING');

      if (this.timerHandle) {
        clearTimeout(this.timerHandle);
        this.timerHandle = null;
      }

      // Sync built-in accelerator / network options before launching browser
      try {
        await this.applyNetworkAndAcceleratorConfig(false);
      } catch (accelErr: any) {
        this.logger.warn('RESUME_ACCELERATOR_INIT_ERROR', { error: accelErr?.message || String(accelErr) });
      }

      // Re-initialize browser ONLY when operating in browser mode (skip completely in Pure HTTP mode!)
      if (!this.isUsingHttpEngine()) {
        try {
          await this.browserManager.getContext();
        } catch (launchErr: any) {
          const errMsg = launchErr.message || String(launchErr);
          this.logger.error('RESUME_BROWSER_LAUNCH_FAILED', { error: errMsg });
          try { await this.browserManager.close(); } catch {}
          this.setLifecycleState('ERROR', errMsg);
          return { success: false, message: `Failed to initialize browser: ${errMsg}` };
        }
      }

      // Re-verify session health
      try {
        const authCheck = await this.sessionManager.checkSessionHealth();
        if (authCheck.valid) {
          this.transitionSessionState('authenticated');
          this.logger.info('SESSION_HEALTH_OK', {
            steamId: authCheck.steamId64,
            accountName: authCheck.accountName
          });
        } else {
          this.transitionSessionState('waiting_for_login');
          this.logger.warn('LOGIN_REQUIRED', {
            reason: 'RESUME_SESSION_HEALTH_FAILED',
            detail: authCheck.reason
          });
        }
      } catch (authErr: any) {
        this.logger.warn('RESUME_SESSION_CHECK_ERROR', { error: authErr.message });
      }

      this.isRunning = true;
      this.lastError = null;
      this.setLifecycleState('WAITING', null);

      this.scheduleNextPoll(1000);

      this.logger.info('BOT_RESUMED_SAFELY', {
        lifecycleState: this.lifecycleState,
        browserState: this.getBrowserState()
      });
      return { success: true, message: 'Bot successfully resumed.' };
    })();

    this.activeTransitionPromise = transition;
    try {
      return await transition;
    } finally {
      this.activeTransitionPromise = null;
    }
  }

  /**
   * Process-level full shutdown (called on SIGINT / SIGTERM / process exit):
   * Closes browser, then closes database.
   */
  public async stop(): Promise<void> {
    this.logger.info('SCHEDULER_PROCESS_SHUTDOWN', 'Gracefully stopping bot and closing database');
    if (this.qrAuthService) {
      this.qrAuthService.cancelQrLogin();
    }
    await this.stopBot();
    if (this.browserManager) {
      await this.browserManager.close().catch(() => {});
    }
    if (this.clashSubscriptionManager) {
      await this.clashSubscriptionManager.stop().catch(() => {});
    }
    if (this.localAccelerator) {
      await this.localAccelerator.stop().catch(() => {});
    }
    this.db.close();
    this.logger.info('SCHEDULER_PROCESS_SHUTDOWN_COMPLETED', 'Shutdown completed');
  }

  private scheduleNextPoll(overrideDelayMs?: number): void {
    if (!this.isRunning) return;

    // Always clear any existing timer first to eliminate duplicate parallel polling chains!
    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }

    // Detect poll lag if previous expected poll time was significantly exceeded (> 60s)
    if (this.nextPollExpectedAt) {
      const expectedTime = new Date(this.nextPollExpectedAt).getTime();
      const now = Date.now();
      if (now > expectedTime + 60000) {
        const lagSec = Math.round((now - expectedTime) / 1000);
        this.lastPollLagDetected = true;
        this.lastPollLagSeconds = lagSec;
        this.logger.warn('POLL_LAG_DETECTED', {
          expectedAt: this.nextPollExpectedAt,
          actualAt: new Date(now).toISOString(),
          lagSeconds: lagSec
        });
      } else {
        this.lastPollLagDetected = false;
        this.lastPollLagSeconds = 0;
      }
    }

    let delayMs = overrideDelayMs;
    if (this.pendingImmediatePoll) {
      this.pendingImmediatePoll = false;
      this.pendingFollowUpDelayMs = null;
      delayMs = 50;
      this.logger.info('EXECUTING_QUEUED_IMMEDIATE_POLL');
    } else if (this.pendingFollowUpDelayMs !== null && delayMs === undefined) {
      delayMs = this.pendingFollowUpDelayMs;
      this.pendingFollowUpDelayMs = null;
      this.logger.info('FOLLOW_UP_POLL_SCHEDULED', { delayMs });
    } else if (delayMs === undefined) {
      const minSec = this.config.CHECK_INTERVAL_MIN_SECONDS;
      const maxSec = this.config.CHECK_INTERVAL_MAX_SECONDS;
      const randomSec = Math.floor(Math.random() * (maxSec - minSec + 1) + minSec);
      delayMs = randomSec * 1000;
      this.logger.info('NEXT_POLL_SCHEDULED', { delaySeconds: randomSec });
    }

    this.nextPollExpectedAt = new Date(Date.now() + delayMs).toISOString();
    const scheduledEpoch = this.lifecycleEpoch;

    this.timerHandle = setTimeout(async () => {
      this.timerHandle = null;
      if (!this.isRunning || scheduledEpoch !== this.lifecycleEpoch) return;
      this.nextPollExpectedAt = null;
      const cycleStart = Date.now();
      let watchdogTimer: NodeJS.Timeout | null = null;
      const cyclePromise = this.runCycle();
      // Attach catch on cyclePromise so watchdog rejection NEVER produces an UnhandledPromiseRejection!
      cyclePromise.catch(() => {});
      try {
        const watchdogPromise = new Promise<never>((_, reject) => {
          watchdogTimer = setTimeout(() => {
            reject(new Error(`CYCLE_WATCHDOG_TIMEOUT: Poll cycle exceeded ${this.CYCLE_WATCHDOG_MS}ms`));
          }, this.CYCLE_WATCHDOG_MS);
        });
        await Promise.race([cyclePromise, watchdogPromise]);
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        this.logger.error('CYCLE_UNHANDLED_ERROR', errMsg);
        if (errMsg.includes('CYCLE_WATCHDOG_TIMEOUT')) {
          // Advance activeCycleId so the timed-out cycle's finally block CANNOT corrupt Cycle #2's lock!
          this.activeCycleId++;
          this.isCycleRunning = false;
          this.cycleStartedAt = 0;
          // Sweep any task stranded in 'sending' during the hung cycle into uncertain_send_state
          this.replyTasksRepo.sweepStaleSendingTasksToUncertain(0);
          if (this.browserManager && typeof this.browserManager.close === 'function') {
            await this.browserManager.close().catch(() => {});
          }
        }
      } finally {
        if (watchdogTimer) clearTimeout(watchdogTimer);
        this.lastPollDurationMs = Date.now() - cycleStart;
        if (this.isRunning && scheduledEpoch === this.lifecycleEpoch) {
          this.scheduleNextPoll();
        }
      }
    }, delayMs);
  }

  public requestImmediatePoll(): void {
    if (!this.isRunning) return;
    this.logger.info('IMMEDIATE_POLL_REQUESTED');

    if (this.isCycleRunning) {
      if (this.cycleStartedAt > 0 && Date.now() - this.cycleStartedAt > this.CYCLE_WATCHDOG_MS) {
        this.logger.warn('CYCLE_STUCK_WATCHDOG_RESET', {
          stuckMs: Date.now() - this.cycleStartedAt
        });
        this.activeCycleId++;
        this.isCycleRunning = false;
        this.cycleStartedAt = 0;
        if (this.browserManager && typeof this.browserManager.close === 'function') {
          this.browserManager.close().catch(() => {});
        }
      } else {
        this.pendingImmediatePoll = true;
        this.logger.info('IMMEDIATE_POLL_QUEUED', 'Cycle already in progress, marked pending immediate poll for when current cycle finishes');
        return;
      }
    }

    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }

    this.scheduleNextPoll(50);
  }

  public async runCycle(): Promise<void> {
    if (this.isCycleRunning) {
      if (this.cycleStartedAt > 0 && Date.now() - this.cycleStartedAt > this.CYCLE_WATCHDOG_MS) {
        this.logger.warn('CYCLE_STUCK_WATCHDOG_RESET', {
          stuckMs: Date.now() - this.cycleStartedAt
        });
        this.activeCycleId++;
        this.isCycleRunning = false;
        this.cycleStartedAt = 0;
        if (this.browserManager && typeof this.browserManager.close === 'function') {
          await this.browserManager.close().catch(() => {});
        }
      } else {
        this.logger.warn('CYCLE_ALREADY_RUNNING', 'Previous cycle still running; skipping concurrent run');
        return;
      }
    }
    const myCycleId = ++this.activeCycleId;
    this.isCycleRunning = true;
    this.cycleStartedAt = Date.now();
    this.setLifecycleState('RUNNING', null);

    try {
      if (this.isInteractiveLoginActive) {
        this.logger.info('CYCLE_SKIPPED_LOGIN_ACTIVE', 'Interactive login active; skipping background poll cycle.');
        return;
      }

      // Dynamic Runtime Control from data/runtime-control.json (re-evaluated on each cycle without restart)
      const runtimeState = RuntimeControl.load(this.config.BOT_ENABLED, this.config.EMERGENCY_STOP, this.botMode);
      this.botMode = runtimeState.mode;
      this.config.BOT_MODE = runtimeState.mode;
      this.config.BOT_ENABLED = runtimeState.botEnabled;
      this.config.EMERGENCY_STOP = runtimeState.emergencyStop;
      if (runtimeState.dryRunOverride !== null && runtimeState.dryRunOverride !== undefined) {
        this.config.DRY_RUN = runtimeState.dryRunOverride;
      }

      // Sweep any stale 'sending' tasks (> 15 min old) into uncertain_send_state so they NEVER become permanent zombies
      const swept = this.replyTasksRepo.sweepStaleSendingTasksToUncertain(15);
      if (swept > 0) {
        this.logger.warn('STALE_SENDING_TASKS_SWEPT', { count: swept });
      }

      const pagesCount = this.browserManager.getOpenPagesCount();
      let chromiumRssMb = 0;
      if (typeof this.browserManager.getChromiumMemoryMb === 'function') {
        chromiumRssMb = await this.browserManager.getChromiumMemoryMb().catch(() => 0);
      }
      const health = this.healthMonitor.checkHealth(pagesCount, chromiumRssMb);

      if (health.status === 'CRITICAL') {
        this.logger.warn('CYCLE_SUSPENDED_CRITICAL_HEALTH', health);
        // Close browser & checkpoint WAL to actually free memory (NEVER immediately relaunch Chromium!)
        await this.browserManager.close().catch(() => {});
        this.db.checkpointWal();
        return;
      } else if (health.status === 'WARNING') {
        if (typeof (this.browserManager as any).hasActivePages !== 'function' || !(this.browserManager as any).hasActivePages()) {
          await this.browserManager.cleanupStrayPages();
        }
      }

      // Kill Switch Check
      if (this.config.EMERGENCY_STOP) {
        this.logger.warn('EMERGENCY_STOP_ACTIVE', 'All pending send tasks canceled. Monitoring only.');
        this.replyTasksRepo.cancelAllPendingTasks();
        if (this.outreachRepo) {
          this.outreachRepo.cancelAllPendingOutreachTasks('EMERGENCY_STOPPED');
        }
        return;
      }

      // Self-Healing Session Recovery: if waiting_for_login, attempt re-verification
      if (this.sessionState === 'waiting_for_login') {
        try {
          const recheck = await this.sessionManager.checkSessionHealth();
          if (recheck.valid) {
            this.transitionSessionState('authenticated');
            this.transitionSessionState('resumed');
            this.logger.info('SESSION_AUTO_HEALED', {
              steamId: recheck.steamId64,
              accountName: recheck.accountName
            });
          }
        } catch (e: any) {
          this.logger.warn('SESSION_RECHECK_FAILED', { error: e.message });
        }
      }

      if (this.activeCycleId !== myCycleId) return;

      // 1. Scan and process new comments from my profile
      await this.scanCommentsStep();

      if (this.activeCycleId !== myCycleId) return;

      // 2. Recover deferred/skipped comments & delayed reply tasks
      if (this.effectiveBotMode === 'DISABLED') {
        this.logger.info('BOT_DISABLED', 'Bot is in DISABLED mode (or BOT_ENABLED is false); skipping outgoing replies.');
      } else {
        await this.recoverDeferredCommentsStep();
        await this.runUncertainStateRecoveryStep();
        await this.runModerationPendingRecoveryStep();
        await this.dispatchPendingRepliesStep();
      }

      if (this.activeCycleId !== myCycleId) return;

      // 3. Process holiday greetings & gentle background dormant-friend outreach
      if (this.effectiveBotMode !== 'DISABLED' && !this.config.EMERGENCY_STOP) {
        await this.dispatchHolidayStep();
        await this.dispatchOutreachStep();
      }

      // 4. Print or log dashboard stats
      this.printPeriodicStats();

      // 5. Preventive long-run browser recycle & storage maintenance
      await this.runPeriodicMaintenanceStep();
    } catch (cycleErr: any) {
      if (this.activeCycleId !== myCycleId) return;
      this.lastError = cycleErr.message || String(cycleErr);
      this.logger.error('CYCLE_EXECUTION_ERROR', { error: this.lastError });
      this.setLifecycleState('ERROR', this.lastError);
      throw cycleErr;
    } finally {
      if (this.activeCycleId === myCycleId) {
        this.isCycleRunning = false;
        this.cycleStartedAt = 0;
        if (this.isRunning && this.lifecycleState !== 'ERROR' && this.lifecycleState !== 'STOPPING' && this.lifecycleState !== 'STOPPED') {
          this.setLifecycleState('WAITING');
        }
      }
    }
  }

  public async processComment(
    c: DiscoveredComment,
    index: number = 1,
    options: { persistAndDispatch?: boolean } = { persistAndDispatch: true }
  ): Promise<CommentDiagnosticInfo> {
    const myProfileUrl = (this.config.STEAM_PROFILE_URL || '').trim();
    const targetProfileUrl = (c.commenterProfileUrl || '').trim();

    const normalize = (u: string) => u.toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const isSelfProfile = Boolean(
      myProfileUrl &&
      targetProfileUrl &&
      normalize(myProfileUrl) === normalize(targetProfileUrl)
    );

    const direction = isSelfProfile ? 'OUTGOING_TO_SELF_OR_IDENTICAL' : 'INCOMING_FROM_B_TO_A';
    const targetDirectionCheck: 'PASS' | 'FAIL' = isSelfProfile ? 'FAIL' : 'PASS';

    // 1. Missing basic field checks
    if (!c.commentId) {
      return {
        index,
        commentId: '',
        commenterName: c.commenterName || '',
        commenterSteamId: c.commenterSteamId || '',
        commenterProfileUrl: targetProfileUrl,
        originalComment: c.content || '',
        commentTime: c.timestampStr || new Date().toISOString(),
        databaseRecordExists: false,
        databaseStatus: 'NONE',
        classification: 'unknown',
        classificationConfidence: 0,
        classificationSource: 'NONE',
        visualExpression: false,
        visualExpressionSubtype: null,
        visualExpressionConfidence: 0,
        aiDecision: 'SKIPPED',
        replySource: 'NONE',
        action: 'SKIP',
        skipReason: 'MISSING_COMMENT_ID',
        myProfileUrl,
        targetProfileUrl,
        direction,
        targetDirectionCheck
      };
    }

    if (!c.commenterName) {
      return {
        index,
        commentId: c.commentId,
        commenterName: '',
        commenterSteamId: c.commenterSteamId || '',
        commenterProfileUrl: targetProfileUrl,
        originalComment: c.content || '',
        commentTime: c.timestampStr || new Date().toISOString(),
        databaseRecordExists: false,
        databaseStatus: 'NONE',
        classification: 'unknown',
        classificationConfidence: 0,
        classificationSource: 'NONE',
        visualExpression: false,
        visualExpressionSubtype: null,
        visualExpressionConfidence: 0,
        aiDecision: 'SKIPPED',
        replySource: 'NONE',
        action: 'SKIP',
        skipReason: 'MISSING_AUTHOR',
        myProfileUrl,
        targetProfileUrl,
        direction,
        targetDirectionCheck
      };
    }

    if (!c.commenterSteamId) {
      return {
        index,
        commentId: c.commentId,
        commenterName: c.commenterName,
        commenterSteamId: '',
        commenterProfileUrl: targetProfileUrl,
        originalComment: c.content || '',
        commentTime: c.timestampStr || new Date().toISOString(),
        databaseRecordExists: false,
        databaseStatus: 'NONE',
        classification: 'unknown',
        classificationConfidence: 0,
        classificationSource: 'NONE',
        visualExpression: false,
        visualExpressionSubtype: null,
        visualExpressionConfidence: 0,
        aiDecision: 'SKIPPED',
        replySource: 'NONE',
        action: 'SKIP',
        skipReason: 'MISSING_STEAM_ID',
        myProfileUrl,
        targetProfileUrl,
        direction,
        targetDirectionCheck
      };
    }

    if (!targetProfileUrl) {
      return {
        index,
        commentId: c.commentId,
        commenterName: c.commenterName,
        commenterSteamId: c.commenterSteamId,
        commenterProfileUrl: '',
        originalComment: c.content || '',
        commentTime: c.timestampStr || new Date().toISOString(),
        databaseRecordExists: false,
        databaseStatus: 'NONE',
        classification: 'unknown',
        classificationConfidence: 0,
        classificationSource: 'NONE',
        visualExpression: false,
        visualExpressionSubtype: null,
        visualExpressionConfidence: 0,
        aiDecision: 'SKIPPED',
        replySource: 'NONE',
        action: 'SKIP',
        skipReason: 'MISSING_PROFILE_URL',
        myProfileUrl,
        targetProfileUrl,
        direction,
        targetDirectionCheck
      };
    }

    // 2. Target Direction Check
    if (targetDirectionCheck === 'FAIL') {
      return {
        index,
        commentId: c.commentId,
        commenterName: c.commenterName,
        commenterSteamId: c.commenterSteamId,
        commenterProfileUrl: targetProfileUrl,
        originalComment: c.content || '',
        commentTime: c.timestampStr || new Date().toISOString(),
        databaseRecordExists: false,
        databaseStatus: 'BLOCKED',
        classification: 'unknown',
        classificationConfidence: 0,
        classificationSource: 'NONE',
        visualExpression: false,
        visualExpressionSubtype: null,
        visualExpressionConfidence: 0,
        aiDecision: 'SKIPPED',
        replySource: 'NONE',
        action: 'BLOCKED',
        skipReason: 'INVALID_TARGET',
        myProfileUrl,
        targetProfileUrl,
        direction,
        targetDirectionCheck
      };
    }

    // 3. Steam Moderation Detection
    const moderationCheck = SteamModerationDetector.detect(c.content || '');

    // 4. Database existence check
    const existing = this.commentsRepo.findByCommentId(c.commentId);
    let isReleasedFromModeration = false;
    let isResumedFromBotDisabled = false;
    let isResumedFromDeferred = false;
    let isResumedFromClassificationFailure = false;

    if (existing) {
      if (existing.status === 'STEAM_MODERATION_PENDING') {
        if (moderationCheck.isModerationPending) {
          // Still in moderation: do not call AI, do not generate reply, check next poll
          this.logger.info('STEAM_MODERATION_PENDING', {
            commentId: c.commentId,
            commenter: c.commenterName,
            status: 'STILL_PENDING',
            confidence: moderationCheck.confidence
          });
          return {
            index,
            commentId: c.commentId,
            commenterName: c.commenterName,
            commenterSteamId: c.commenterSteamId,
            commenterProfileUrl: targetProfileUrl,
            originalComment: c.content || '',
            commentTime: c.timestampStr || existing.created_at || new Date().toISOString(),
            databaseRecordExists: true,
            databaseStatus: 'STEAM_MODERATION_PENDING',
            classification: 'steam_moderation_pending',
            classificationConfidence: moderationCheck.confidence,
            classificationSource: 'NONE',
            visualExpression: false,
            visualExpressionSubtype: null,
            visualExpressionConfidence: 0,
            aiDecision: 'SKIPPED',
            replySource: 'NONE',
            action: 'STEAM_MODERATION_PENDING',
            skipReason: 'STEAM_MODERATION_PENDING',
            myProfileUrl,
            targetProfileUrl,
            direction,
            targetDirectionCheck
          };
        } else {
          // Released from moderation into real comment!
          this.logger.info('STEAM_MODERATION_RELEASED', {
            commentId: c.commentId,
            commenter: c.commenterName,
            newContentPreview: (c.content || '').substring(0, 50)
          });
          isReleasedFromModeration = true;
        }
      } else if (existing.status === 'skipped' && existing.error_message === 'BOT_DISABLED' && this.config.BOT_ENABLED) {
        // Recoverable skip: Bot was disabled when this comment was initially discovered,
        // but BOT_ENABLED is now true. Re-enter regular processing pipeline.
        this.logger.info('COMMENT_RECOVERED_FROM_BOT_DISABLED', {
          commentId: c.commentId,
          commenter: c.commenterName,
          previousStatus: existing.status
        });
        isResumedFromBotDisabled = true;
      } else if (
        existing.status === 'skipped' &&
        existing.error_message === 'RATE_LIMITED' &&
        this.config.BOT_ENABLED &&
        !this.config.EMERGENCY_STOP &&
        this.rateLimiter.canSendReply().allowed
      ) {
        this.logger.info('COMMENT_RECOVERED_FROM_RATE_LIMIT', {
          commentId: c.commentId,
          commenter: c.commenterName
        });
        isResumedFromDeferred = true;
      } else if (
        existing.status === 'skipped' &&
        existing.error_message === 'CLASSIFICATION_FAILED' &&
        this.config.BOT_ENABLED &&
        !this.config.EMERGENCY_STOP
      ) {
        this.logger.info('COMMENT_RECOVERED_FROM_CLASSIFICATION_FAILED', {
          commentId: c.commentId,
          commenter: c.commenterName
        });
        isResumedFromDeferred = true;
        isResumedFromClassificationFailure = true;
      } else {
        const isReplied = existing.status === 'replied';
        const visualResult = VisualExpressionDetector.detect(c.content || '');
        const classification = this.classifier.classify(c.content || '', c.commenterSteamId);
        return {
          index,
          commentId: c.commentId,
          commenterName: c.commenterName,
          commenterSteamId: c.commenterSteamId,
          commenterProfileUrl: targetProfileUrl,
          originalComment: c.content || '',
          commentTime: c.timestampStr || existing.created_at || new Date().toISOString(),
          databaseRecordExists: true,
          databaseStatus: existing.status,
          classification: existing.classification || classification.category,
          classificationConfidence: existing.classification_confidence ?? classification.confidence,
          classificationSource: existing.reply_source || classification.replySource,
          visualExpression: visualResult.isVisualExpression,
          visualExpressionSubtype: visualResult.isVisualExpression ? visualResult.subtype : null,
          visualExpressionConfidence: visualResult.confidence,
          aiDecision: 'NOT_NEEDED',
          replySource: (existing.reply_source as ReplySourceType) || 'NONE',
          action: 'SKIP',
          skipReason: isReplied ? 'ALREADY_REPLIED' : 'ALREADY_PROCESSED',
          myProfileUrl,
          targetProfileUrl,
          direction,
          targetDirectionCheck
        };
      }
    } else {
      // First time seeing this comment, but it's a moderation placeholder
      if (moderationCheck.isModerationPending) {
        const now = new Date().toISOString();
        if (options.persistAndDispatch) {
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: LocalClassifier.detectLanguage(c.content),
            classification: 'steam_moderation_pending',
            classification_confidence: moderationCheck.confidence,
            reply_source: 'NONE',
            reply: '',
            status: 'STEAM_MODERATION_PENDING',
            source_board_key: c.sourceBoardKey || 'profile',
            source_board_title: c.sourceBoardTitle || undefined,
            created_at: now,
            updated_at: now
          });
        }
        this.logger.info('STEAM_MODERATION_PENDING', {
          commentId: c.commentId,
          commenter: c.commenterName,
          confidence: moderationCheck.confidence,
          matchedPattern: moderationCheck.matchedPattern
        });
        return {
          index,
          commentId: c.commentId,
          commenterName: c.commenterName,
          commenterSteamId: c.commenterSteamId,
          commenterProfileUrl: targetProfileUrl,
          originalComment: c.content || '',
          commentTime: c.timestampStr || now,
          databaseRecordExists: false,
          databaseStatus: 'STEAM_MODERATION_PENDING',
          classification: 'steam_moderation_pending',
          classificationConfidence: moderationCheck.confidence,
          classificationSource: 'NONE',
          visualExpression: false,
          visualExpressionSubtype: null,
          visualExpressionConfidence: 0,
          aiDecision: 'SKIPPED',
          replySource: 'NONE',
          action: 'STEAM_MODERATION_PENDING',
          skipReason: 'STEAM_MODERATION_PENDING',
          myProfileUrl,
          targetProfileUrl,
          direction,
          targetDirectionCheck
        };
      }
    }

    // Evaluate visual expression & local classification on real comment content
    const visualResult = VisualExpressionDetector.detect(c.content || '');
    const classification = this.classifier.classify(c.content || '', c.commenterSteamId);
    const isBlacklistedUser =
      Boolean(c.commenterSteamId) &&
      typeof this.interactionRepo.isBlacklisted === 'function' &&
      this.interactionRepo.isBlacklisted(c.commenterSteamId);

    // Strategy decision layer evaluation and logging
    const replyDecision = ReplyDecision.evaluate(c.content || '');
    this.logger.info('REPLY_DECISION', {
      commentId: c.commentId,
      commenter: c.commenterName,
      type: replyDecision.type,
      action: replyDecision.action,
      confidence: replyDecision.confidence,
      reason: replyDecision.reason
    });

    // 5. New or Released comment processing
    if (options.persistAndDispatch) {
      this.interactionRepo.recordInteraction({
        steamId: c.commenterSteamId,
        profileUrl: c.commenterProfileUrl,
        displayName: c.commenterName,
        language: classification.language || LocalClassifier.detectLanguage(c.content),
        isSpam: Boolean(classification.isSpam)
      });
    }

    let replyText = classification.reply;
    let replySource: ReplySourceType = classification.replySource as ReplySourceType;
    let action: ActionType = 'REPLY_LOCAL';
    let skipReason: SkipReasonType = 'NONE';
    let aiDecision: AiDecisionType = 'NOT_NEEDED';
    let aiReason: string | undefined = undefined;
    let blockReason: string | undefined = undefined;
    let aiModel: string | undefined = undefined;
    let aiLatencyMs: number | undefined = undefined;

    const replyContext: ReplyContext = {
      commentId: c.commentId,
      commenterName: c.commenterName,
      commenterSteamId: c.commenterSteamId,
      commenterProfileUrl: targetProfileUrl,
      content: c.content || '',
      timestampStr: c.timestampStr,
      classification: {
        category: classification.category,
        confidence: classification.confidence,
        language: classification.language,
        isVisualExpression: Boolean(classification.isVisualExpression),
        isSpam: classification.isSpam,
        replySource: classification.replySource,
        reply: classification.reply
      },
      visualResult,
      decision: replyDecision
    };

    const replyPlan = ReplyStrategyEngine.plan(replyContext);

    // Blacklist Gate: silently skip blacklisted users with 0 AI calls & 0 outgoing replies
    if (isBlacklistedUser) {
      action = 'SKIP';
      skipReason = 'SPAM';
      replyText = '';
      replySource = 'NONE';
      aiDecision = 'SKIPPED';
      aiReason = 'USER_BLACKLISTED';
      this.logger.info('COMMENT_SKIPPED_BLACKLISTED_USER', {
        commentId: c.commentId,
        commenterSteamId: c.commenterSteamId,
        commenterName: c.commenterName
      });
    } else if (classification.isVisualExpression) {
      aiDecision = 'BLOCKED';
      blockReason = 'AI_BLOCKED_VISUAL_EXPRESSION';
      aiReason = 'AI_BLOCKED_VISUAL_EXPRESSION';
      action = 'REPLY_LOCAL';

      let selectedCurated: VisualReplyItem | null = null;
      if (replyPlan.source === 'VISUAL_LIBRARY' && this.visualReplyLibrary) {
        const selectLang =
          classification.language === 'zh' || classification.language === 'en' || classification.language === 'ja'
            ? classification.language
            : undefined;
        selectedCurated = this.visualReplyLibrary.select(
          {
            type: replyPlan.libraryType,
            tags: replyPlan.tags,
            mood: replyPlan.mood,
            language: selectLang,
            complement: replyPlan.strategy === 'COMPLEMENT'
          },
          { commenterSteamId: c.commenterSteamId }
        );
      }

      if (selectedCurated) {
        replyText = selectedCurated.content;
        replySource = 'VISUAL_LIBRARY';
        this.logger.info('VISUAL_REPLY_CURATED_SELECTED', {
          commentId: c.commentId,
          itemId: selectedCurated.id,
          itemType: selectedCurated.type,
          strategy: replyPlan.strategy
        });
      } else if (replyPlan.allowFallbackGenerator) {
        replyText = VisualReplyGenerator.generate(c.content || '', visualResult, classification.reply);
        replySource = 'VISUAL_GENERATOR';
        this.logger.info('VISUAL_REPLY_GENERATOR_FALLBACK', {
          commentId: c.commentId,
          subtype: classification.category
        });
      } else {
        replyText = classification.reply || '✨ +rep 祝游戏愉快～';
        replySource = 'LOCAL_TEMPLATE';
      }

      this.logger.info('AI_BLOCKED_VISUAL_EXPRESSION', {
        commentId: c.commentId,
        commenter: c.commenterName,
        subtype: classification.category,
        confidence: classification.confidence,
        strategy: replyPlan.strategy,
        source: replySource
      });
    } else if (classification.isSpam) {
      action = 'SKIP';
      skipReason = 'SPAM';
      replySource = 'NONE';
      aiDecision = 'NOT_NEEDED';
    } else {
      // ===== TEXT REPLY STAGE (LOCAL_TEXT / AI_TEXT) =====
      // For frequent mutual commenters, opportunistically infer how others address them on their Steam profile wall
      if (options.persistAndDispatch && c.commenterSteamId) {
        await this.maybeInferNicknameForFrequentUser(c.commenterSteamId, targetProfileUrl, c.commenterName);
      }

      // Resolve optional natural nickname (manual > accepted wall_inferred > local_rule, fallback null, never throws)
      let resolvedNickname: string | null = null;
      let resolvedNicknameSource: 'manual' | 'wall_inferred' | 'local_rule' | 'none' = 'none';
      try {
        if (this.nicknameResolver) {
          resolvedNickname = this.nicknameResolver.resolveSafe(c.commenterSteamId, c.commenterName);
          if (resolvedNickname && typeof this.nicknameResolver.getStoredSource === 'function') {
            resolvedNicknameSource = this.nicknameResolver.getStoredSource(c.commenterSteamId);
          }
        }
      } catch {
        resolvedNickname = null;
      }

      if (classification.category !== 'unknown') {
        action = 'REPLY_LOCAL';
        replySource = (classification.replySource as ReplySourceType) || 'LOCAL_TEMPLATE';
        aiDecision = 'NOT_NEEDED';

        // Enhanced local text reply with natural nickname & time greeting matching visitor language and configured timezone
        if (classification.category === 'greeting' || classification.category === 'time_greeting') {
          replyText = this.templateEngine.getTimeGreetingReply(
            resolvedNickname,
            new Date(),
            c.commenterSteamId,
            classification.language,
            this.config.TIMEZONE
          );
        }
      } else {
        // Unknown category -> Fallback to AI or LOCAL_ONLY safe fallback
        if (this.config.EMERGENCY_STOP) {
          action = 'SKIP';
          skipReason = 'EMERGENCY_STOPPED';
          aiDecision = 'SKIPPED';
        } else if (this.effectiveBotMode === 'DISABLED') {
          action = 'SKIP';
          skipReason = 'BOT_DISABLED';
          aiDecision = 'SKIPPED';
        } else if (this.effectiveBotMode === 'LOCAL_ONLY') {
          // LOCAL_ONLY Interception: 0 DeepSeek requests
          action = 'REPLY_LOCAL';
          replySource = 'LOCAL_TEMPLATE';
          aiDecision = 'NOT_NEEDED';
          aiReason = 'MODE_LOCAL_ONLY';
          // Safe ordinary local text fallback (does not convert unknown into timeGreeting)
          replyText = this.templateEngine.getReply(
            'warm_social',
            classification.language || this.config.DEFAULT_LANGUAGE || 'zh',
            c.commenterSteamId
          );
        } else {
        const rateCheck = this.rateLimiter.canSendReply();
        if (!rateCheck.allowed) {
          action = 'SKIP';
          skipReason = 'RATE_LIMITED';
          aiDecision = 'SKIPPED';
        } else {
          aiDecision = 'CALLED';
          aiReason = 'UNKNOWN_LOCAL_CLASSIFICATION';
          aiModel = this.config.DEEPSEEK_MODEL || 'deepseek-chat';

          // Local Knowledge & Persona Injection (Zero-overhead local lookup, no DeepSeek profile re-analysis)
          let extraSystemContext = '';
          try {
            const relevantKnowledge = this.knowledgeStore.findRelevantKnowledge(c.content || '', 3);
            const formalPersona = this.knowledgeStore.loadFormalPersona();
            const contextParts: string[] = [];

            if (formalPersona) {
              contextParts.push(`【人设设定】称呼: ${formalPersona.name || '玩家'}, 语气倾向: ${formalPersona.tone || 'friendly'}, 性格特征: ${(formalPersona.traits || []).join('、')}`);
              if (formalPersona.favoriteGames?.length) {
                contextParts.push(`熟悉/喜爱的游戏: ${formalPersona.favoriteGames.join('、')}`);
              }
              if (formalPersona.communicationStyle?.length) {
                contextParts.push(`交流风格建议: ${formalPersona.communicationStyle.join('、')}`);
              }
            }

            if (relevantKnowledge.length > 0) {
              contextParts.push(`【相关主页事实与推断】\n` + relevantKnowledge.join('\n'));
            }

            if (resolvedNickname && (resolvedNicknameSource === 'manual' || resolvedNicknameSource === 'wall_inferred')) {
              contextParts.push(
                `【常互评好友称呼提示】这位好友平时${resolvedNicknameSource === 'manual' ? '你手动备注' : '其 Steam 主页其他访客常'}称呼 TA 为「${resolvedNickname}」。回复时可自然地使用这个称呼拉近距离（不必生硬重复）。`
              );
            }

            if (contextParts.length > 0) {
              extraSystemContext = contextParts.join('\n');
            }
          } catch (e: any) {
            this.logger.warn('KNOWLEDGE_LOOKUP_WARNING', { error: e.message });
          }

          // Honor configured AI_REQUEST_DELAY_MS pacing between DeepSeek calls
          const aiDelayMs = Math.max(0, Number(this.config.AI_REQUEST_DELAY_MS || 0));
          if (aiDelayMs > 0 && this.lastAiRequestAt > 0) {
            const waitMs = aiDelayMs - (Date.now() - this.lastAiRequestAt);
            if (waitMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(waitMs, 30000)));
            }
          }

          const t0 = Date.now();
          this.lastAiRequestAt = t0;
          const aiResp = await this.deepseek.generateReply(c.content, resolvedNickname || c.commenterName, extraSystemContext);
          aiLatencyMs = Date.now() - t0;

          if (aiResp && aiResp.reply) {
            replyText = aiResp.reply;
            replySource = 'DEEPSEEK';
            action = 'REPLY_AI';

            if (options.persistAndDispatch) {
              this.learner.processAiObservation({
                phrases: aiResp.learnablePhrases,
                category: aiResp.category,
                language: aiResp.language,
                confidence: aiResp.confidence,
                sampleReply: aiResp.reply,
                sourceSteamId: c.commenterSteamId
              });
              this.classifier.loadPhrases();
            }
          } else if (isResumedFromClassificationFailure && options.persistAndDispatch) {
            replyText = this.templateEngine.getReply('warm_social', classification.language || 'zh', c.commenterSteamId);
            replySource = 'LOCAL_TEMPLATE';
            action = 'REPLY_LOCAL';
            aiReason = 'AI_FAILED_LOCAL_FALLBACK';
            this.logger.warn('AI_FAILED_TWICE_USING_LOCAL_FALLBACK', {
              commentId: c.commentId,
              commenter: c.commenterName
            });
          } else {
            action = 'SKIP';
            skipReason = 'CLASSIFICATION_FAILED';
          }
        }
      }
    }
  }

    // Global Safety Enforcement: If EMERGENCY_STOP or BOT_ENABLED is false,
    // suppress any outgoing reply (local template, visual expression, or AI)
    if (action !== 'SKIP') {
      if (this.config.EMERGENCY_STOP) {
        action = 'SKIP';
        skipReason = 'EMERGENCY_STOPPED';
        replyText = '';
        replySource = 'NONE';
        aiDecision = 'SKIPPED';
      } else if (!this.config.BOT_ENABLED) {
        action = 'SKIP';
        skipReason = 'BOT_DISABLED';
        replyText = '';
        replySource = 'NONE';
        aiDecision = 'SKIPPED';
      }
    }

    const now = new Date().toISOString();

    if (replyText && (action === 'REPLY_LOCAL' || action === 'REPLY_AI')) {
      this.logger.info('REPLY_FINAL_TEXT', {
        commentId: c.commentId,
        replySource,
        replyDecision: replyDecision.type,
        textPreview: replyText.length > 50 ? replyText.substring(0, 50) + '...' : replyText
      });
    }

    const isExistingRecord = isReleasedFromModeration || isResumedFromBotDisabled || isResumedFromDeferred;

    if (options.persistAndDispatch) {
      if (isExistingRecord) {
        // Update the existing record (either released from moderation or resumed from BOT_DISABLED)
        if (classification.isSpam) {
          this.commentsRepo.updateContentAndStatus(c.commentId, c.content, 'skipped', {
            classification: 'spam',
            classification_confidence: classification.confidence,
            reply_source: 'NONE',
            reply: '',
            language: classification.language,
            error_message: 'Flagged as spam by local filter'
          });
        } else if (!replyText) {
          this.commentsRepo.updateContentAndStatus(c.commentId, c.content, 'skipped', {
            classification: classification.category,
            classification_confidence: classification.confidence,
            reply_source: replySource,
            reply: '',
            language: classification.language,
            error_message: skipReason !== 'NONE' ? skipReason : undefined
          });
        } else {
          this.commentsRepo.updateContentAndStatus(c.commentId, c.content, 'waiting', {
            classification: classification.category,
            classification_confidence: classification.confidence,
            reply_source: replySource,
            reply: replyText,
            language: classification.language,
            error_message: null as any
          });

          this.delayQueue.enqueueReplyTask({
            steamCommentId: c.commentId,
            targetSteamId: c.commenterSteamId,
            targetProfileUrl: c.commenterProfileUrl,
            replyText
          });
        }
      } else {
        // Brand new comment
        if (classification.isSpam) {
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: classification.language,
            classification: 'spam',
            classification_confidence: classification.confidence,
            reply_source: 'NONE',
            reply: '',
            status: 'skipped',
            source_board_key: c.sourceBoardKey || 'profile',
            source_board_title: c.sourceBoardTitle || undefined,
            created_at: now,
            updated_at: now,
            error_message: 'Flagged as spam by local filter'
          });
        } else if (!replyText) {
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: classification.language,
            classification: classification.category,
            classification_confidence: classification.confidence,
            reply_source: replySource,
            reply: '',
            status: 'skipped',
            source_board_key: c.sourceBoardKey || 'profile',
            source_board_title: c.sourceBoardTitle || undefined,
            created_at: now,
            updated_at: now,
            error_message: skipReason !== 'NONE' ? skipReason : undefined
          });
        } else {
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: classification.language,
            classification: classification.category,
            classification_confidence: classification.confidence,
            reply_source: replySource,
            reply: replyText,
            status: 'waiting',
            source_board_key: c.sourceBoardKey || 'profile',
            source_board_title: c.sourceBoardTitle || undefined,
            created_at: now,
            updated_at: now
          });

          this.delayQueue.enqueueReplyTask({
            steamCommentId: c.commentId,
            targetSteamId: c.commenterSteamId,
            targetProfileUrl: c.commenterProfileUrl,
            replyText
          });
        }
      }
    }

    return {
      index,
      commentId: c.commentId,
      commenterName: c.commenterName,
      commenterSteamId: c.commenterSteamId,
      commenterProfileUrl: targetProfileUrl,
      originalComment: c.content || '',
      commentTime: c.timestampStr || now,
      databaseRecordExists: isExistingRecord ? true : false,
      databaseStatus: isReleasedFromModeration
        ? 'STEAM_MODERATION_RELEASED'
        : (isResumedFromBotDisabled ? 'BOT_DISABLED_RESUMED' : (isResumedFromDeferred ? 'DEFERRED_RESUMED' : 'NEW')),
      classification: classification.category,
      classificationConfidence: classification.confidence,
      classificationSource: classification.replySource,
      visualExpression: visualResult.isVisualExpression,
      visualExpressionSubtype: visualResult.isVisualExpression ? visualResult.subtype : null,
      visualExpressionConfidence: visualResult.confidence,
      aiDecision,
      aiReason,
      blockReason,
      aiModel,
      aiLatencyMs,
      replySource,
      action,
      skipReason,
      myProfileUrl,
      targetProfileUrl,
      direction,
      targetDirectionCheck
    };
  }

  private async scanCommentsStep(): Promise<void> {
    if (this.config.MONITOR_OWN_PROFILE !== false) {
      await this.scanOwnProfileCommentsStep();
    } else {
      this.lastPolledAt = new Date().toISOString();
    }
    await this.scanMonitoredBoardsStep();
  }

  private async scanOwnProfileCommentsStep(): Promise<void> {
    const lastSeenCommentId = this.monitorStateRepo.getLastSeenCommentId();
    const pendingIncomingModerationIds =
      typeof this.commentsRepo.getPendingModerationIncomingComments === 'function'
        ? this.commentsRepo.getPendingModerationIncomingComments(24, 20).map(r => r.steam_comment_id)
        : [];
    const discovered = await this.commentMonitor.fetchComments(
      lastSeenCommentId || undefined,
      500,
      pendingIncomingModerationIds.length > 0 ? { includeCommentIds: pendingIncomingModerationIds } : undefined
    );
    this.lastPolledAt = new Date().toISOString();
    this.lastCatchupCommentsCount = this.commentMonitor.lastCatchupStats.fetchedCount;

    const fetchErrMsg = this.commentMonitor.lastFetchError?.message || '';
    const isExpectedShutdownOrLogin =
      this.isInteractiveLoginActive ||
      this.lifecycleState === 'STOPPING' ||
      /Browser is currently closing or restarting/i.test(fetchErrMsg) ||
      (typeof (this.browserManager as any).isBrowserClosing === 'function' && (this.browserManager as any).isBrowserClosing());

    if (this.commentMonitor.lastFetchError?.isLifecycleError && !isExpectedShutdownOrLogin) {
      this.logger.warn('SCAN_DETECTED_BROWSER_LIFECYCLE_ERROR', {
        error: this.commentMonitor.lastFetchError.message,
        action: 'Resetting browser context immediately for recovery'
      });
      await this.browserManager.resetContext().catch(() => {});
    }

    // Monitor session state discovery
    const hasSessionCheckResult = (this.commentMonitor as any).hasSessionCheckResult !== false;
    const isMonitorSessionValid = this.commentMonitor.isSessionValid();
    if (hasSessionCheckResult) {
      if (!isMonitorSessionValid) {
        if (this.sessionState !== 'waiting_for_login') {
          this.transitionSessionState('waiting_for_login');
          this.logger.warn('LOGIN_REQUIRED', {
            reason: 'MONITOR_DISCOVERED_SESSION_INVALID'
          });
        }
      } else if (this.sessionState === 'waiting_for_login') {
        // Session has been restored
        this.transitionSessionState('authenticated');
        this.transitionSessionState('resumed');
      }
    }

    const summary: CommentScanSummaryInfo = {
      totalComments: discovered.length,
      newComments: 0,
      alreadyProcessed: 0,
      spam: 0,
      localReplies: 0,
      visualExpressionLocal: 0,
      deepseekReplies: 0,
      aiRequests: 0,
      aiRequestsBlocked: 0,
      aiRequestsSaved: 0,
      visualExpressionSaved: 0,
      rateLimited: 0,
      moderationPending: 0,
      errors: 0
    };

    // Atomic Baseline Empty DB Safety Protection:
    // Wraps the ENTIRE baseline import + baseline_completed flag + cursor update in a SINGLE SQLite transaction
    // so a mid-import crash can NEVER leave a partial DB that triggers mass live-replying to historical comments!
    const currentTotalComments = this.commentsRepo.getTotalCount();
    const isBaselineImportRequired =
      !this.monitorStateRepo.isBaselineCompleted() && currentTotalComments === 0 && discovered.length > 0;
    if (isBaselineImportRequired) {
      this.logger.warn('STARTUP_BASELINE_PROTECTION_TRIGGERED', {
        reason: 'EMPTY_DATABASE_DETECTED',
        discoveredCount: discovered.length,
        message: 'Empty database detected on comment scan. Importing all existing comments atomically as baseline to strictly prevent duplicate replies.'
      });
      console.log(`\n[TaskScheduler] 🛡️ 启动基线保护触发：本地数据库为空，已自动将 Steam 现有 ${discovered.length} 条评论原子导入基线（标记为已处理），严格禁止批量重发！\n`);

      const now = new Date().toISOString();
      this.db.transaction(() => {
        for (const c of discovered) {
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: LocalClassifier.detectLanguage(c.content),
            classification: 'baseline_import',
            classification_confidence: 1.0,
            reply_source: 'IMPORT_EXISTING',
            reply: '[Baseline Imported on Initial Scan - Duplicate Reply Protection]',
            status: 'replied',
            created_at: now,
            updated_at: now,
            replied_at: now
          });
        }
        this.monitorStateRepo.markBaselineCompleted(discovered[0]?.commentId || null);
      })();
      summary.alreadyProcessed = discovered.length;
      this.logger.info('COMMENT_SCAN_SUMMARY', summary);
      console.log(CommentDiagnosticLogger.formatSummary(summary));
      return;
    }

    let index = 0;
    let catastrophicProcessErrors = 0;
    for (const c of discovered) {
      index++;
      try {
        let diag: CommentDiagnosticInfo;
        if (isBaselineImportRequired) {
          const now = new Date().toISOString();
          this.commentsRepo.insert({
            steam_comment_id: c.commentId,
            commenter_steam_id: c.commenterSteamId,
            commenter_name: c.commenterName,
            commenter_profile_url: c.commenterProfileUrl,
            content: c.content,
            language: LocalClassifier.detectLanguage(c.content),
            classification: 'baseline_import',
            classification_confidence: 1.0,
            reply_source: 'IMPORT_EXISTING',
            reply: '[Baseline Imported on Initial Scan - Duplicate Reply Protection]',
            status: 'replied',
            created_at: now,
            updated_at: now,
            replied_at: now
          });
          diag = {
            index,
            commentId: c.commentId,
            commenterName: c.commenterName,
            commenterSteamId: c.commenterSteamId,
            commenterProfileUrl: c.commenterProfileUrl,
            originalComment: c.content,
            commentTime: c.timestampStr || now,
            databaseRecordExists: false,
            databaseStatus: 'IMPORT_EXISTING',
            classification: 'baseline_import',
            classificationConfidence: 1.0,
            classificationSource: 'IMPORT_EXISTING',
            visualExpression: false,
            visualExpressionSubtype: null,
            visualExpressionConfidence: 0,
            aiDecision: 'SKIPPED',
            replySource: 'IMPORT_EXISTING',
            action: 'SKIP',
            skipReason: 'IMPORT_EXISTING',
            myProfileUrl: this.config.STEAM_PROFILE_URL,
            targetProfileUrl: c.commenterProfileUrl,
            direction: 'INCOMING_FROM_B_TO_A',
            targetDirectionCheck: 'PASS'
          };
        } else {
          if (
            !c.commenterSteamId &&
            c.commenterProfileUrl &&
            typeof this.commentSender?.resolveSteamIdFromProfile === 'function'
          ) {
            const resolvedSteamId = await this.commentSender.resolveSteamIdFromProfile(c.commenterProfileUrl).catch(() => null);
            if (resolvedSteamId) {
              c.commenterSteamId = resolvedSteamId;
            }
          }
          diag = await this.processComment(c, index, { persistAndDispatch: true });
        }

        // Structured JSON log and Console human-readable diagnostic
        this.logger.info('COMMENT_DIAGNOSTIC', diag);
        console.log(CommentDiagnosticLogger.formatConsoleDiagnostic(diag));

        // Aggregate summary
        if (diag.action === 'STEAM_MODERATION_PENDING' || diag.skipReason === 'STEAM_MODERATION_PENDING') {
          summary.moderationPending++;
        } else if (
          diag.skipReason === 'ALREADY_REPLIED' ||
          diag.skipReason === 'ALREADY_PROCESSED' ||
          diag.skipReason === 'IMPORT_EXISTING' ||
          diag.skipReason === 'RECOVERY_REQUIRED'
        ) {
          summary.alreadyProcessed++;
        } else if (
          diag.action === 'BLOCKED' ||
          diag.skipReason === 'INVALID_TARGET' ||
          diag.skipReason.startsWith('MISSING_')
        ) {
          summary.errors++;
        } else {
          summary.newComments++;
          if (diag.action === 'SKIP' && diag.skipReason === 'SPAM') {
            summary.spam++;
          } else if (diag.action === 'SKIP' && diag.skipReason === 'RATE_LIMITED') {
            summary.rateLimited++;
          } else if (diag.visualExpression && diag.aiDecision === 'BLOCKED') {
            summary.visualExpressionLocal++;
            summary.visualExpressionSaved++;
            summary.aiRequestsSaved++;
            summary.aiRequestsBlocked++;
          } else if (diag.action === 'REPLY_LOCAL') {
            summary.localReplies++;
            summary.aiRequestsSaved++;
          } else if (diag.action === 'REPLY_AI') {
            summary.deepseekReplies++;
            summary.aiRequests++;
          }
        }
      } catch (err: any) {
        catastrophicProcessErrors++;
        summary.errors++;
        this.logger.error('COMMENT_PROCESSING_ERROR', { commentId: c.commentId, error: err.message });
      }
    }

    // Only advance lastSeenCommentId after full loop succeeds and fetch was complete (prevents missing gap comments).
    // If discovered[0] was only re-included from pendingIncomingModerationIds while lastSeenCommentId already exists,
    // keep the existing cursor so it never regresses backwards.
    const topCommentId = discovered[0]?.commentId;
    const isOnlyRecheckedPending = Boolean(
      topCommentId &&
      lastSeenCommentId &&
      pendingIncomingModerationIds.includes(topCommentId) &&
      topCommentId !== lastSeenCommentId
    );
    const nextCursorId = isOnlyRecheckedPending ? null : topCommentId;
    if (
      discovered.length > 0 &&
      nextCursorId &&
      this.commentMonitor.lastFetchComplete !== false &&
      catastrophicProcessErrors === 0
    ) {
      this.monitorStateRepo.setLastSeenCommentId(nextCursorId);
    } else if (discovered.length > 0 && (this.commentMonitor.lastFetchComplete === false || catastrophicProcessErrors > 0)) {
      this.logger.warn('LAST_SEEN_CURSOR_HELD', {
        lastFetchComplete: this.commentMonitor.lastFetchComplete,
        catastrophicProcessErrors,
        reason: 'Holding lastSeenCommentId to prevent skipping un-fetched or failed comments'
      });
    }

    // Output scan summary
    this.logger.info('COMMENT_SCAN_SUMMARY', summary);
    console.log(CommentDiagnosticLogger.formatSummary(summary));
  }

  /**
   * Scans enabled custom Steam PublishedFile (Artwork / Screenshot) comment boards.
   * Performs atomic baseline import on first scan so existing historical comments never receive mass replies.
   */
  public async scanMonitoredBoardsStep(onlyBoardKey?: string): Promise<{
    scannedBoards: number;
    newComments: number;
    baselineImported: number;
    errors: number;
  }> {
    const result = { scannedBoards: 0, newComments: 0, baselineImported: 0, errors: 0 };
    if (!this.monitoredBoardsRepo || !this.httpClient) return result;

    const boards = onlyBoardKey
      ? [this.monitoredBoardsRepo.findByKey(onlyBoardKey)].filter((b): b is NonNullable<typeof b> => Boolean(b))
      : this.monitoredBoardsRepo.listEnabled();

    if (boards.length === 0) return result;

    const botSteamId =
      this.authStore?.load()?.steamId64 ||
      this.sessionManager?.getCachedSessionInfo()?.steamId64 ||
      (this.config.STEAM_PROFILE_URL?.match(/\/profiles\/(\d{17})/)?.[1] ?? '');

    const allPendingModeration =
      typeof this.commentsRepo.getPendingModerationIncomingComments === 'function'
        ? this.commentsRepo.getPendingModerationIncomingComments(24, 50)
        : [];

    for (const board of boards) {
      result.scannedBoards++;
      const idPrefix = `pf_${board.published_file_id}_`;
      const pendingRawIds = allPendingModeration
        .filter((r) => r.steam_comment_id.startsWith(idPrefix))
        .map((r) => r.steam_comment_id.slice(idPrefix.length));

      try {
        const fetched = await this.httpClient.fetchPublishedFileCommentsCatchup(
          board.owner_steam_id,
          board.published_file_id,
          board.baseline_completed ? (board.last_seen_comment_id || null) : null,
          200,
          pendingRawIds
        );

        const boardTitle = board.title || `作品 #${board.published_file_id}`;

        // Atomic baseline protection on first scan of this board
        if (!board.baseline_completed) {
          const now = new Date().toISOString();
          const topRawId = fetched.comments[0]?.commentId || null;
          this.db.transaction(() => {
            for (const c of fetched.comments) {
              if (!c.commentId) continue;
              this.commentsRepo.insert({
                steam_comment_id: `${idPrefix}${c.commentId}`,
                commenter_steam_id: c.commenterSteamId || '',
                commenter_name: c.commenterName || 'Steam User',
                commenter_profile_url: c.commenterProfileUrl || '',
                content: c.content || '',
                language: LocalClassifier.detectLanguage(c.content || ''),
                classification: 'baseline_import',
                classification_confidence: 1.0,
                reply_source: 'IMPORT_EXISTING',
                reply: '[Monitored Board Baseline Imported - Duplicate Reply Protection]',
                status: 'replied',
                source_board_key: board.board_key,
                source_board_title: boardTitle,
                created_at: now,
                updated_at: now,
                replied_at: now
              });
            }
            this.monitoredBoardsRepo.markBaselineCompleted(board.board_key, topRawId, fetched.totalCount);
          })();
          result.baselineImported += fetched.comments.length;
          this.logger.info('MONITORED_BOARD_BASELINE_IMPORTED', {
            boardKey: board.board_key,
            publishedFileId: board.published_file_id,
            title: boardTitle,
            importedCount: fetched.comments.length,
            totalCount: fetched.totalCount
          });
          continue;
        }

        let boardErrors = 0;
        let idx = 0;
        for (const rawComment of fetched.comments) {
          idx++;
          if (!rawComment.commentId) continue;
          // Ignore bot's own replies/comments posted on its own artwork board
          if (botSteamId && rawComment.commenterSteamId === botSteamId) {
            continue;
          }

          const namespacedComment: DiscoveredComment = {
            ...rawComment,
            commentId: `${idPrefix}${rawComment.commentId}`,
            sourceBoardKey: board.board_key,
            sourceBoardTitle: boardTitle
          };

          try {
            if (
              !namespacedComment.commenterSteamId &&
              namespacedComment.commenterProfileUrl &&
              typeof this.commentSender?.resolveSteamIdFromProfile === 'function'
            ) {
              const resolvedId = await this.commentSender
                .resolveSteamIdFromProfile(namespacedComment.commenterProfileUrl)
                .catch(() => null);
              if (resolvedId) {
                namespacedComment.commenterSteamId = resolvedId;
              }
            }
            if (botSteamId && namespacedComment.commenterSteamId === botSteamId) {
              continue;
            }

            const diag = await this.processComment(namespacedComment, idx, { persistAndDispatch: true });
            if (diag.action === 'REPLY_LOCAL' || diag.action === 'REPLY_AI') {
              result.newComments++;
            }
          } catch (itemErr: any) {
            boardErrors++;
            result.errors++;
            this.logger.error('MONITORED_BOARD_COMMENT_ERROR', {
              boardKey: board.board_key,
              commentId: namespacedComment.commentId,
              error: itemErr?.message || String(itemErr)
            });
          }
        }

        const topRawId = fetched.comments[0]?.commentId;
        const isOnlyRecheckedPending = Boolean(
          topRawId &&
          board.last_seen_comment_id &&
          pendingRawIds.includes(topRawId) &&
          topRawId !== board.last_seen_comment_id
        );
        const nextCursor = fetched.complete && boardErrors === 0 && !isOnlyRecheckedPending ? topRawId : undefined;

        this.monitoredBoardsRepo.recordPollResult(board.board_key, {
          lastSeenCommentId: nextCursor,
          totalCommentsCount: fetched.totalCount,
          lastError: boardErrors > 0 ? `${boardErrors} comment(s) failed during processing` : null
        });

        this.logger.info('MONITORED_BOARD_SCANNED', {
          boardKey: board.board_key,
          title: boardTitle,
          fetchedCount: fetched.comments.length,
          totalCount: fetched.totalCount,
          newRepliesQueued: result.newComments
        });
      } catch (err: any) {
        result.errors++;
        const errMsg = err?.message || String(err);
        this.monitoredBoardsRepo.recordPollResult(board.board_key, { lastError: errMsg });
        this.logger.warn('MONITORED_BOARD_SCAN_ERROR', {
          boardKey: board.board_key,
          publishedFileId: board.published_file_id,
          error: errMsg
        });
      }
    }

    return result;
  }

  private async recoverDeferredCommentsStep(): Promise<void> {
    if (this.effectiveBotMode === 'DISABLED' || this.config.EMERGENCY_STOP) return;
    if (!this.commentsRepo || typeof this.commentsRepo.getRecoverableDeferredComments !== 'function') return;

    const deferred = this.commentsRepo.getRecoverableDeferredComments(3);
    if (deferred.length === 0) return;

    for (const row of deferred) {
      if (!this.isRunning || this.config.EMERGENCY_STOP) break;
      if (row.error_message === 'BOT_DISABLED' && !this.config.BOT_ENABLED) continue;
      if (row.error_message === 'RATE_LIMITED' && !this.rateLimiter.canSendReply().allowed) continue;

      let commenterSteamId = row.commenter_steam_id;
      if (
        !commenterSteamId &&
        row.commenter_profile_url &&
        typeof this.commentSender?.resolveSteamIdFromProfile === 'function'
      ) {
        commenterSteamId = (await this.commentSender.resolveSteamIdFromProfile(row.commenter_profile_url).catch(() => null)) || '';
      }
      if (!commenterSteamId) continue;

      try {
        this.logger.info('DEFERRED_COMMENT_RECOVERY_ATTEMPT', {
          commentId: row.steam_comment_id,
          previousReason: row.error_message
        });
        await this.processComment(
          {
            commentId: row.steam_comment_id,
            commenterName: row.commenter_name || 'Steam User',
            commenterProfileUrl: row.commenter_profile_url,
            commenterSteamId,
            content: row.content,
            timestampStr: row.created_at
          },
          1,
          { persistAndDispatch: true }
        );
      } catch (err: any) {
        this.logger.warn('DEFERRED_COMMENT_RECOVERY_ERROR', {
          commentId: row.steam_comment_id,
          error: err?.message || String(err)
        });
      }
    }
  }

  private async dispatchPendingRepliesStep(): Promise<void> {
    // If session state is waiting_for_login, strictly pause send queue without sending POST
    if (this.sessionState === 'waiting_for_login') {
      this.logger.warn('DISPATCH_PAUSED_LOGIN_REQUIRED', 'Send queue is paused awaiting authenticated Steam session');
      return;
    }

    if (Date.now() < this.steamRateLimitCooldownUntil) {
      const remainingSeconds = Math.ceil((this.steamRateLimitCooldownUntil - Date.now()) / 1000);
      this.logger.info('DISPATCH_PAUSED_STEAM_RATE_LIMIT_COOLDOWN', {
        remainingSeconds,
        cooldownUntil: new Date(this.steamRateLimitCooldownUntil).toISOString()
      });
      return;
    }

    // Global Circuit Breaker Check
    if (this.circuitBreaker.isOpen()) {
      this.logger.info('COMMENT_CIRCUIT_COOLDOWN', {
        state: 'OPEN',
        cooldownUntil: new Date(this.circuitBreaker.getCooldownUntil()).toISOString(),
        remainingSeconds: Math.max(0, Math.round((this.circuitBreaker.getCooldownUntil() - Date.now()) / 1000)),
        reason: 'CIRCUIT_BREAKER_OPEN_HALTING_QUEUE'
      });
      return;
    }

    // Transport Circuit Breaker Check
    if (this.transportCircuitBreaker.isOpen()) {
      this.logger.info('TRANSPORT_CIRCUIT_COOLDOWN', {
        state: 'OPEN',
        cooldownUntil: new Date(this.transportCircuitBreaker.getCooldownUntil()).toISOString(),
        remainingSeconds: Math.max(0, Math.round((this.transportCircuitBreaker.getCooldownUntil() - Date.now()) / 1000)),
        reason: 'TRANSPORT_CIRCUIT_BREAKER_OPEN_HALTING_QUEUE'
      });
      return;
    }

    let isHalfOpenProbe = this.circuitBreaker.isHalfOpen();
    if (isHalfOpenProbe) {
      // Step VI: In HALF_OPEN, first check session health
      this.logger.info('COMMENT_CIRCUIT_HALF_OPEN', {
        reason: 'Cooldown expired. Conducting session health check before probe send.'
      });
      const health = await this.sessionManager.checkSessionHealth();
      if (!health.valid) {
        this.logger.warn('CIRCUIT_HALF_OPEN_SESSION_UNHEALTHY', { reason: health.reason });
        this.transitionSessionState('waiting_for_login');
        return;
      }
    }

    const readyTasks = this.delayQueue.getReadyTasks();

    // In HALF_OPEN probe mode, explicitly prioritize attempt_count === 0 fresh tasks for probing
    if (isHalfOpenProbe && readyTasks.length > 0) {
      const freshIndex = readyTasks.findIndex(t => (t.attempt_count ?? 0) === 0);
      if (freshIndex > 0) {
        const [freshTask] = readyTasks.splice(freshIndex, 1);
        readyTasks.unshift(freshTask);
      }
    }

    let dispatchedCount = 0;
    const dispatchStartMs = Date.now();
    const maxPerCycle = 5;
    const maxDispatchBudgetMs = 90000;

    for (let i = 0; i < readyTasks.length; i++) {
      if (!this.isRunning || this.config.EMERGENCY_STOP) break;

      // Re-check circuit breakers & rate-limit cooldown inside EVERY iteration so an earlier task tripping
      // a breaker immediately halts remaining tasks in this batch!
      if (this.circuitBreaker.isOpen() || this.transportCircuitBreaker.isOpen() || Date.now() < this.steamRateLimitCooldownUntil) {
        break;
      }

      if (dispatchedCount >= maxPerCycle || (dispatchedCount > 0 && Date.now() - dispatchStartMs >= maxDispatchBudgetMs)) {
        this.pendingFollowUpDelayMs = 5000;
        this.logger.info('DISPATCH_BATCH_BOUND_REACHED', {
          dispatchedInCycle: dispatchedCount,
          remainingReadyCount: readyTasks.length - i,
          elapsedMs: Date.now() - dispatchStartMs
        });
        break;
      }

      const task = readyTasks[i];

      // Rate limit check
      const rateCheck = this.rateLimiter.canSendReply();
      if (!rateCheck.allowed) {
        this.logger.warn('RATE_LIMIT_DEFER', rateCheck.reason);
        break;
      }

      // Pre-send check: Is comment already replied?
      const comment = this.commentsRepo.findByCommentId(task.steam_comment_id);
      if (!comment || comment.status === 'replied') {
        this.replyTasksRepo.updateStatus(task.task_id, 'skipped');
        continue;
      }

      // DRY RUN Mode: Log and do not send
      if (this.config.DRY_RUN) {
        dispatchedCount++;
        this.logger.info('DRY_RUN_REPLY_SIMULATED', {
          targetProfileUrl: task.target_profile_url,
          replyText: task.reply_text
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'replied', { completed_at: new Date().toISOString() });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', {
          replied_at: new Date().toISOString()
        });
        continue;
      }

      // Pre-send safety gate for retried tasks: inspect target profile to prevent duplicate POST
      if (task.attempt_count > 0) {
        this.logger.info('RETRY_PRECHECK_STARTED', {
          taskId: task.task_id,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count,
          targetProfileUrl: task.target_profile_url
        });

        const cachedSession = (this.sessionManager && typeof this.sessionManager.getCachedSessionInfo === 'function')
          ? this.sessionManager.getCachedSessionInfo()
          : null;
        const preCheckTargetUrl = task.resolved_target_url || task.target_profile_url;
        const preCheck = await this.commentSender.checkTargetProfileForExistingComment(
          preCheckTargetUrl,
          task.reply_text,
          {
            targetSteamId: task.target_steam_id,
            ourSteamId: cachedSession?.steamId64 || undefined,
            startedAt: task.started_at || task.scheduled_at
          }
        );

        if (preCheck === 'FOUND') {
          this.logger.warn('RETRY_PRECHECK_BLOCKED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: task.attempt_count,
            reason: 'COMMENT_ALREADY_FOUND_ON_PROFILE'
          });
          const completedAt = new Date().toISOString();
          this.replyTasksRepo.updateStatus(task.task_id, 'replied', { completed_at: completedAt });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', { replied_at: completedAt });
          this.interactionRepo.recordInteraction({
            steamId: task.target_steam_id,
            profileUrl: task.target_profile_url,
            isReplied: true
          });
          continue;
        }

        if (preCheck === 'MODERATION_PENDING') {
          this.logger.warn('RETRY_PRECHECK_BLOCKED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: task.attempt_count,
            reason: 'MODERATION_PENDING_ON_PROFILE'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending');
          this.commentsRepo.updateStatus(task.steam_comment_id, 'submitted_moderation_pending', {
            error_message: 'Reply confirmed in Steam automated content check moderation'
          });
          continue;
        }

        if (preCheck === 'RESTRICTED') {
          this.logger.warn('RETRY_PRECHECK_BLOCKED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: task.attempt_count,
            reason: 'TARGET_RESTRICTION_CONFIRMED_PRECHECK'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: task.attempt_count });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: 'TARGET_REJECTION_CONFIRMED: Target profile comments restricted'
          });
          continue;
        }

        if (preCheck === 'UNCERTAIN') {
          this.logger.warn('RETRY_PRECHECK_BLOCKED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: task.attempt_count,
            reason: 'PAGE_CHECK_FAILED_OR_TIMEOUT'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state');
          this.commentsRepo.updateStatus(task.steam_comment_id, 'uncertain_send_state', {
            error_message: 'Pre-retry check uncertain; auto-resend blocked for safety'
          });
          continue;
        }

        this.logger.info('RETRY_EXECUTED', {
          taskId: task.task_id,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count,
          reason: 'PRECHECK_PASSED_CLEAN'
        });
      }

      // LIVE SEND
      dispatchedCount++;
      const fingerprint = task.reply_fingerprint || computeReplyFingerprint(task.target_steam_id || '', task.reply_text);
      this.replyTasksRepo.updateStatus(task.task_id, 'sending', { started_at: new Date().toISOString(), reply_fingerprint: fingerprint });
      this.commentsRepo.updateStatus(task.steam_comment_id, 'sending');

      const sendResult = await this.commentSender.sendReply(
        task.target_profile_url,
        task.reply_text,
        task.target_steam_id
      );

      this.lastSendResult = {
        target: sendResult.resolvedTargetUrl || task.target_profile_url,
        status: sendResult.status,
        timestamp: new Date().toISOString(),
        commentId: sendResult.commentId,
        message: sendResult.message
      };

      // Classification: Transport Pre-Send Failure (safe jittered retry, separate from business attempts)
      if (sendResult.failureClass === 'TRANSPORT_PRE_SEND_FAILURE') {
        this.transportCircuitBreaker.recordFailure();
        const currentRetry = task.transport_retry_count || 0;
        if (currentRetry < 3) {
          const delayMs = (30 + Math.random() * 60) * 1000; // 30~90s + jitter
          const nextScheduledAt = new Date(Date.now() + delayMs).toISOString();
          this.replyTasksRepo.updateStatus(task.task_id, 'waiting', {
            transport_retry_count: currentRetry + 1,
            reply_fingerprint: fingerprint,
            scheduled_at: nextScheduledAt
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting', {
            error_message: `Pre-send transport error: ${sendResult.message}`
          });
          this.logger.warn('TRANSPORT_PRE_SEND_RETRY_SCHEDULED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            transportRetryCount: currentRetry + 1,
            scheduledAt: nextScheduledAt,
            delaySeconds: Math.round(delayMs / 1000),
            reason: sendResult.message
          });
        } else {
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', {
            transport_retry_count: currentRetry + 1
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: `TRANSPORT_PRE_SEND_FAILURE: Exceeded 3 transport retries (${sendResult.message})`
          });
        }
        continue;
      }

      if (sendResult.status === 'SUCCESS' || sendResult.status === 'ALREADY_SENT') {
        this.transportCircuitBreaker.recordSuccess();
        const completedAt = new Date().toISOString();
        this.replyTasksRepo.updateStatus(task.task_id, 'replied', {
          completed_at: completedAt,
          reply_fingerprint: fingerprint,
          resolved_target_url: sendResult.resolvedTargetUrl,
          resolved_target_type: sendResult.resolvedTargetType,
          resolved_target_title: sendResult.resolvedTargetTitle
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', { replied_at: completedAt });
        this.interactionRepo.recordInteraction({
          steamId: task.target_steam_id,
          profileUrl: task.target_profile_url,
          isReplied: true
        });
        this.circuitBreaker.recordSuccess(task.target_steam_id, task.task_id, task.attempt_count);
      } else if (
        sendResult.status === 'MODERATION_PENDING' ||
        sendResult.confirmationStatus === 'SENT_MODERATION_PENDING'
      ) {
        this.logger.warn('SEND_VERIFY_MODERATION_PENDING', {
          taskId: task.task_id,
          targetProfileUrl: sendResult.resolvedTargetUrl || task.target_profile_url,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count,
          message: sendResult.message,
          reason: 'MODERATION_PENDING_NEVER_RETRY'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
          reply_fingerprint: fingerprint,
          resolved_target_url: sendResult.resolvedTargetUrl,
          resolved_target_type: sendResult.resolvedTargetType,
          resolved_target_title: sendResult.resolvedTargetTitle
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'submitted_moderation_pending', {
          error_message: 'Reply submitted but awaiting Steam automated content check'
        });
      } else if (
        sendResult.confirmationStatus === 'TARGET_REJECTION_CONFIRMED' ||
        sendResult.status === 'TARGET_REJECTED' ||
        sendResult.status === 'PERMISSION_DENIED'
      ) {
        this.logger.warn('SEND_TARGET_REJECTED', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count + 1,
          message: sendResult.message,
          reason: 'TARGET_REJECTION_CONFIRMED_NEVER_RETRY'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: task.attempt_count + 1 });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
          error_message: sendResult.message || 'TARGET_REJECTION_CONFIRMED: Target profile comments restricted'
        });
      } else if (sendResult.errorCode === 'REGION_BLOCKED') {
        // Deterministic Valve GeoIP block (e.g. "讨论区在您的地区不可用。").
        // Do NOT mark UNCERTAIN, do NOT waste 10min resending, and do NOT trip transportCircuitBreaker.
        this.logger.error('SEND_REGION_BLOCKED', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count + 1,
          message: sendResult.message,
          reason: 'STEAM_REGION_BLOCKED_NEVER_RETRY'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: task.attempt_count + 1 });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
          error_message:
            sendResult.message ||
            'STEAM_REGION_BLOCKED: Steam 源站拒绝了当前地区出口 IP 的留言请求（讨论区在您的地区不可用）'
        });
      } else if (sendResult.status === 'RATE_LIMITED' || sendResult.failureClass === 'RATE_LIMIT') {
        // Global Steam rate limit: requeue with 3-5m backoff without tripping transport or comment circuit breakers.
        // Increment attempt_count so RETRY_PRECHECK verifies target profile before any subsequent POST.
        const nextAttemptCount = task.attempt_count + 1;
        const cooldownMs = (180 + Math.random() * 120) * 1000;
        const nextScheduledAt = new Date(Date.now() + cooldownMs).toISOString();
        this.steamRateLimitCooldownUntil = Date.now() + 180 * 1000;

        if (nextAttemptCount < 12) {
          this.replyTasksRepo.updateStatus(task.task_id, 'waiting', {
            attempt_count: nextAttemptCount,
            scheduled_at: nextScheduledAt,
            reply_fingerprint: fingerprint
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting', {
            error_message: sendResult.message || 'Steam rate limit cooldown'
          });
          this.logger.warn('RATE_LIMIT_REQUEUE_SCHEDULED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: nextAttemptCount,
            scheduledAt: nextScheduledAt,
            cooldownSeconds: Math.round(cooldownMs / 1000)
          });
        } else {
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: nextAttemptCount });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: sendResult.message || 'RATE_LIMITED: Exceeded max cooldown requeue attempts'
          });
        }
        break;
      } else if (sendResult.status === 'SESSION_INVALID') {
        // Pause task into waiting_for_login without failing or incrementing retry count
        this.replyTasksRepo.updateStatus(task.task_id, 'waiting_for_login');
        this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting_for_login', {
          error_message: sendResult.message || 'Paused: Steam login required'
        });
        this.transitionSessionState('waiting_for_login');
        break;
      } else if (
        sendResult.failureClass === 'TRANSPORT_POST_ATTEMPTED_UNKNOWN' ||
        sendResult.confirmationStatus === 'SEND_RESULT_UNCERTAIN' ||
        sendResult.status === 'UNCERTAIN'
      ) {
        this.transportCircuitBreaker.recordFailure();
        this.logger.warn('REPLY_STATE_UNCERTAIN', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          targetSteamId: task.target_steam_id,
          attemptCount: task.attempt_count,
          message: sendResult.message,
          reason: 'SEND_RESULT_UNCERTAIN_NEVER_RETRY'
        });
        const now = new Date().toISOString();
        this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state', {
          reply_fingerprint: fingerprint,
          uncertain_verify_count: 0,
          uncertain_last_checked_at: now,
          resolved_target_url: sendResult.resolvedTargetUrl,
          resolved_target_type: sendResult.resolvedTargetType,
          resolved_target_title: sendResult.resolvedTargetTitle
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'uncertain_send_state', {
          error_message: 'Send state uncertain; auto-resend blocked for safety'
        });
      } else if (sendResult.confirmationStatus === 'CONFIRMED_NOT_SENT') {
        // Safe Retry Type A: postAttempted === false, max 3 total attempts
        const newAttempts = task.attempt_count + 1;
        if (newAttempts < 3) {
          // 1st fail: 2~4 min; 2nd fail: 5~10 min
          const delayMs = newAttempts === 1
            ? (120 + Math.random() * 120) * 1000
            : (300 + Math.random() * 300) * 1000;
          const nextScheduledAt = new Date(Date.now() + delayMs).toISOString();

          this.replyTasksRepo.updateStatus(task.task_id, 'waiting', {
            attempt_count: newAttempts,
            scheduled_at: nextScheduledAt
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting', {
            error_message: sendResult.message
          });
          this.logger.info('RETRY_SCHEDULED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: newAttempts,
            retryType: 'CONFIRMED_NOT_SENT',
            scheduledAt: nextScheduledAt,
            delaySeconds: Math.round(delayMs / 1000),
            reason: sendResult.message
          });
        } else {
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: newAttempts });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: sendResult.message || 'CONFIRMED_NOT_SENT: Exceeded max 3 attempts'
          });
        }
      } else if (sendResult.confirmationStatus === 'TRANSIENT_COMMENT_REJECTION') {
        // Safe Retry Type B: postAttempted === true, verified open profile, max 1 retry only!
        this.circuitBreaker.recordTransientRejection(task.target_steam_id, task.task_id, task.attempt_count);

        if (task.attempt_count === 0) {
          // Exactly 1 retry allowed
          const delayMs = (300 + Math.random() * 300) * 1000; // 5~10 min + jitter
          const nextScheduledAt = new Date(Date.now() + delayMs).toISOString();

          this.replyTasksRepo.updateStatus(task.task_id, 'waiting', {
            attempt_count: 1,
            scheduled_at: nextScheduledAt
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting', {
            error_message: sendResult.message
          });
          this.logger.info('RETRY_SCHEDULED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: 1,
            retryType: 'TRANSIENT_COMMENT_REJECTION',
            scheduledAt: nextScheduledAt,
            delaySeconds: Math.round(delayMs / 1000),
            reason: 'TRANSIENT_REJECTION_INITIAL_POST'
          });
        } else {
          // Already retried once, strictly terminate!
          this.logger.warn('RETRY_STOPPED_TRANSIENT_MAX_REACHED', {
            taskId: task.task_id,
            targetSteamId: task.target_steam_id,
            attemptCount: task.attempt_count + 1,
            reason: 'TRANSIENT_MAX_1_RETRY_REACHED'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: task.attempt_count + 1 });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: 'TRANSIENT_COMMENT_REJECTION: Exceeded max 1 retry limit to prevent duplicates'
          });
        }
      } else if (sendResult.postAttempted) {
        // Unexpected failure after POST was attempted: enter safe UNCERTAIN recovery instead of blind fail/retry
        this.logger.warn('REPLY_POST_ATTEMPTED_FALLBACK_UNCERTAIN', {
          taskId: task.task_id,
          status: sendResult.status,
          message: sendResult.message
        });
        const now = new Date().toISOString();
        this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state', {
          reply_fingerprint: fingerprint,
          uncertain_verify_count: 0,
          uncertain_last_checked_at: now,
          resolved_target_url: sendResult.resolvedTargetUrl,
          resolved_target_type: sendResult.resolvedTargetType,
          resolved_target_title: sendResult.resolvedTargetTitle
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'uncertain_send_state', {
          error_message: sendResult.message || 'Post attempted with unexpected response; verifying safely'
        });
      } else {
        // Fallback for unexpected pre-send errors
        this.replyTasksRepo.updateStatus(task.task_id, 'failed', { attempt_count: task.attempt_count + 1 });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
          error_message: sendResult.message || 'Comment send failed'
        });
      }

      if (isHalfOpenProbe) {
        if (this.circuitBreaker.isClosed()) {
          // Probe succeeded! Circuit is now CLOSED and Steam send path is verified healthy.
          // Reset probe flag so remaining ready tasks can proceed in this cycle (subject to rate limit).
          isHalfOpenProbe = false;
        } else {
          // Probe did not close circuit (failed or deferred). Stop dispatch loop for this cycle.
          break;
        }
      }
    }
  }

  private async dispatchHolidayStep(): Promise<void> {
    if (!this.holidayEngine.isWithinSendWindow()) {
      return;
    }

    // Plan any unscheduled holiday greetings for today
    this.holidayEngine.planHolidayGreetingsForToday();

    // Respect session state and global circuit breakers before dispatching holiday greetings
    if (this.sessionState === 'waiting_for_login') return;
    if (this.circuitBreaker.isOpen() || this.transportCircuitBreaker.isOpen()) return;
    if (this.steamRateLimitCooldownUntil > Date.now()) return;

    // Query pending scheduled greetings
    const nowIso = new Date().toISOString();
    const pending = this.holidayRepo.getPendingScheduled(nowIso);

    for (const h of pending) {
      if (!this.isRunning || this.config.EMERGENCY_STOP) break;
      if (this.circuitBreaker.isOpen() || this.transportCircuitBreaker.isOpen()) break;

      const rateCheck = this.rateLimiter.canSendReply();
      if (!rateCheck.allowed) break;

      if (this.config.DRY_RUN) {
        this.logger.info('DRY_RUN_HOLIDAY_SIMULATED', { profileUrl: h.profile_url, message: h.message });
        this.holidayRepo.markSent(h.id!);
        continue;
      }

      // Live send holiday greeting (passing targetSteamId so vanity resolution isn't needlessly repeated)
      const sendResult = await this.commentSender.sendReply(h.profile_url, h.message, h.steam_id);
      if (sendResult.status === 'SUCCESS' || sendResult.status === 'ALREADY_SENT') {
        this.holidayRepo.markSent(h.id!);
      } else if (sendResult.status === 'MODERATION_PENDING') {
        this.holidayRepo.markStatus(h.id!, 'submitted_moderation_pending', sendResult.message);
      } else if (sendResult.status === 'UNCERTAIN') {
        this.holidayRepo.markStatus(h.id!, 'uncertain_send_state', sendResult.message);
      } else if (sendResult.status === 'SESSION_INVALID') {
        this.transitionSessionState('waiting_for_login');
        break;
      } else if (sendResult.status === 'RATE_LIMITED') {
        this.steamRateLimitCooldownUntil = Date.now() + 10 * 60 * 1000;
        break;
      } else {
        // Terminal failure (TARGET_REJECTED / PERMISSION_DENIED / FAILED) so holiday message NEVER infinite-loops!
        this.holidayRepo.markStatus(h.id!, 'failed', sendResult.message || sendResult.status);
      }
    }
  }

  /**
   * Gently dispatches at most ONE due dormant-friend outreach task per poll cycle.
   * Strictly lower priority than real-time replies, shares RateLimiter & CircuitBreakers,
   * respects DRY_RUN / EMERGENCY_STOP, and inherits restricted-profile artwork redirect.
   */
  public async dispatchOutreachStep(): Promise<{ dispatched: boolean; status?: string; taskId?: string }> {
    if (!this.outreachRepo) return { dispatched: false };
    if (this.effectiveBotMode === 'DISABLED' || this.config.EMERGENCY_STOP) return { dispatched: false };
    if (this.sessionState === 'waiting_for_login') return { dispatched: false };
    if (this.circuitBreaker.isOpen() || this.transportCircuitBreaker.isOpen()) return { dispatched: false };
    if (Date.now() < this.steamRateLimitCooldownUntil) return { dispatched: false };

    // Always prioritize real-time comment replies over batch outreach
    if (this.delayQueue.getReadyTasks().length > 0) {
      return { dispatched: false, status: 'DEFERRED_REALTIME_PRIORITY' };
    }

    const nowIso = new Date().toISOString();
    const task = this.outreachRepo.getNextDueTask(nowIso);
    if (!task) return { dispatched: false };

    // Safety check: cancel immediately if user was blacklisted after campaign creation
    if (this.interactionRepo && this.interactionRepo.isBlacklisted(task.steam_id)) {
      this.outreachRepo.updateTaskStatus(task.task_id, 'cancelled', {
        errorMessage: 'USER_BLACKLISTED'
      });
      this.outreachRepo.syncCampaignCompletion(task.campaign_id);
      return { dispatched: false, status: 'CANCELLED_BLACKLISTED', taskId: task.task_id };
    }

    // Shared anti-ban hourly/daily budget check
    const rateCheck = this.rateLimiter.canSendReply();
    if (!rateCheck.allowed) {
      this.logger.info('OUTREACH_RATE_LIMIT_DEFER', {
        taskId: task.task_id,
        reason: rateCheck.reason
      });
      return { dispatched: false, status: 'RATE_LIMITED', taskId: task.task_id };
    }

    // DRY_RUN simulation
    if (this.config.DRY_RUN) {
      const sentAt = new Date().toISOString();
      this.logger.info('DRY_RUN_OUTREACH_SIMULATED', {
        taskId: task.task_id,
        campaignId: task.campaign_id,
        steamId: task.steam_id,
        profileUrl: task.profile_url,
        messageText: task.message_text
      });
      this.outreachRepo.updateTaskStatus(task.task_id, 'sent', {
        sentAt,
        resolvedTargetUrl: task.profile_url,
        resolvedTargetType: 'profile'
      });
      this.interactionRepo.markOutreachContacted(task.steam_id, sentAt);
      this.outreachRepo.syncCampaignCompletion(task.campaign_id);
      return { dispatched: true, status: 'DRY_RUN_SENT', taskId: task.task_id };
    }

    // Live send via CommentSender (automatically uses restricted-profile PublishedFile redirect when needed!)
    this.outreachRepo.updateTaskStatus(task.task_id, 'sending');
    const sendResult = await this.commentSender.sendReply(task.profile_url, task.message_text, task.steam_id);
    const doneAt = new Date().toISOString();

    if (sendResult.status === 'SUCCESS' || sendResult.status === 'ALREADY_SENT') {
      this.transportCircuitBreaker.recordSuccess();
      this.outreachRepo.updateTaskStatus(task.task_id, 'sent', {
        sentAt: doneAt,
        errorMessage: null,
        resolvedTargetUrl: sendResult.resolvedTargetUrl || task.profile_url,
        resolvedTargetType: sendResult.resolvedTargetType || 'profile',
        resolvedTargetTitle: sendResult.resolvedTargetTitle
      });
      this.interactionRepo.markOutreachContacted(task.steam_id, doneAt);
      this.logger.info('OUTREACH_TASK_SENT', {
        taskId: task.task_id,
        campaignId: task.campaign_id,
        steamId: task.steam_id,
        displayName: task.display_name,
        resolvedTargetType: sendResult.resolvedTargetType || 'profile',
        resolvedTargetUrl: sendResult.resolvedTargetUrl || task.profile_url
      });
    } else if (
      sendResult.status === 'MODERATION_PENDING' ||
      sendResult.confirmationStatus === 'SENT_MODERATION_PENDING'
    ) {
      this.outreachRepo.updateTaskStatus(task.task_id, 'submitted_moderation_pending', {
        sentAt: doneAt,
        errorMessage: sendResult.message || 'Submitted and awaiting Steam content moderation',
        resolvedTargetUrl: sendResult.resolvedTargetUrl || task.profile_url,
        resolvedTargetType: sendResult.resolvedTargetType || 'profile',
        resolvedTargetTitle: sendResult.resolvedTargetTitle
      });
      this.interactionRepo.markOutreachContacted(task.steam_id, doneAt);
    } else if (sendResult.status === 'SESSION_INVALID') {
      this.outreachRepo.updateTaskStatus(task.task_id, 'scheduled', {
        errorMessage: sendResult.message || 'Paused: Steam login required'
      });
      this.transitionSessionState('waiting_for_login');
    } else if (sendResult.status === 'RATE_LIMITED' || sendResult.failureClass === 'RATE_LIMIT') {
      this.steamRateLimitCooldownUntil = Date.now() + 5 * 60 * 1000;
      const deferredAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      this.outreachRepo.updateTaskStatus(task.task_id, 'scheduled', {
        scheduledAt: deferredAt,
        errorMessage: sendResult.message || 'Deferred 5m due to Steam rate limit'
      });
    } else if (
      sendResult.status === 'UNCERTAIN' ||
      sendResult.confirmationStatus === 'SEND_RESULT_UNCERTAIN' ||
      sendResult.failureClass === 'TRANSPORT_POST_ATTEMPTED_UNKNOWN'
    ) {
      this.outreachRepo.updateTaskStatus(task.task_id, 'uncertain_send_state', {
        errorMessage: sendResult.message || 'Uncertain send state; auto-resend blocked',
        resolvedTargetUrl: sendResult.resolvedTargetUrl,
        resolvedTargetType: sendResult.resolvedTargetType,
        resolvedTargetTitle: sendResult.resolvedTargetTitle
      });
    } else {
      this.outreachRepo.updateTaskStatus(task.task_id, 'failed', {
        errorMessage: sendResult.message || sendResult.status
      });
    }

    this.outreachRepo.syncCampaignCompletion(task.campaign_id);
    return { dispatched: true, status: sendResult.status, taskId: task.task_id };
  }

  private isBrowserBusyForRecovery(): boolean {
    if (this.isInteractiveLoginActive) return true;
    if (this.config.EMERGENCY_STOP) return true;
    if (this.browserManager && typeof this.browserManager.isBrowserClosing === 'function' && this.browserManager.isBrowserClosing()) {
      return true;
    }
    return false;
  }

  public async runCrashRecovery(): Promise<void> {
    if (this.isBrowserBusyForRecovery()) {
      this.logger.info('CRASH_RECOVERY_DEFERRED_BUSY', {
        isInteractiveLoginActive: this.isInteractiveLoginActive,
        sessionState: this.sessionState
      });
      return;
    }

    const unfinishedSendingTasks = this.replyTasksRepo.getUnfinishedSendingTasks();
    if (unfinishedSendingTasks.length === 0) return;

    this.logger.info('CRASH_RECOVERY_STARTED', { count: unfinishedSendingTasks.length });

    for (const task of unfinishedSendingTasks) {
      if (this.isBrowserBusyForRecovery()) {
        this.logger.info('CRASH_RECOVERY_LOOP_PAUSED_BUSY', {
          taskId: task.task_id,
          isInteractiveLoginActive: this.isInteractiveLoginActive
        });
        break;
      }

      this.logger.info('RECOVERY_VERIFYING_TARGET', { target: task.target_profile_url });

      // Query target profile to see if the comment was already posted
      let check: string;
      try {
        check = await this.commentSender.checkTargetProfileForExistingComment(
          task.resolved_target_url || task.target_profile_url,
          task.reply_text
        );
      } catch (checkErr: any) {
        const isLifecycle = checkErr?.isLifecycleError ||
          checkErr.message?.includes('closed') ||
          checkErr.message?.includes('Protocol error') ||
          checkErr.message?.includes('unavailable') ||
          checkErr.name === 'BrowserLifecycleError';

        this.logger.warn('CRASH_RECOVERY_DEFERRED_BROWSER_LIFECYCLE', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          error: checkErr.message
        });

        if (isLifecycle || this.isBrowserBusyForRecovery()) {
          break; // Defer remaining crash recovery tasks until browser/session is ready
        }
        continue;
      }

      if (check === 'FOUND') {
        this.logger.info('RECOVERY_CONFIRMED_ALREADY_SENT', { taskId: task.task_id });
        this.replyTasksRepo.updateStatus(task.task_id, 'replied', { completed_at: new Date().toISOString() });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', { replied_at: new Date().toISOString() });
      } else if (check === 'MODERATION_PENDING') {
        this.logger.info('RECOVERY_CONFIRMED_MODERATION_PENDING', { taskId: task.task_id });
        this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending');
        this.commentsRepo.updateStatus(task.steam_comment_id, 'submitted_moderation_pending', {
          error_message: 'Reply confirmed in Steam moderation queue before crash'
        });
      } else {
        // NOT_FOUND or UNCERTAIN on crash recovery:
        // A crash occurred while sending. We cannot guarantee whether Steam received the POST before crashing.
        // Therefore, strictly transition to uncertain_send_state and block automatic resend for safety!
        this.logger.warn('RECOVERY_STATE_UNCERTAIN', {
          taskId: task.task_id,
          checkResult: check,
          reason: 'Crash occurred during active send. Auto-resend blocked to eliminate duplicate comment risk.'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state');
        this.commentsRepo.updateStatus(task.steam_comment_id, 'uncertain_send_state', {
          error_message: 'Crash occurred during send; auto-resend blocked for idempotency safety'
        });
      }
    }
  }

  public async runUncertainStateRecoveryStep(): Promise<void> {
    if (this.isBrowserBusyForRecovery()) {
      this.logger.info('UNCERTAIN_RECOVERY_DEFERRED_BUSY', {
        isInteractiveLoginActive: this.isInteractiveLoginActive,
        sessionState: this.sessionState
      });
      return;
    }

    const totalUncertain = this.replyTasksRepo.getUncertainTasksCount();
    const cooldownCutoffIso = new Date(Date.now() - 180 * 1000).toISOString();
    // Bounded budget: batch limit 3 eligible tasks per cycle directly in SQL to prevent poll starvation
    const uncertainTasks = this.replyTasksRepo.getUncertainTasks(3, cooldownCutoffIso);
    if (uncertainTasks.length === 0) return;

    this.logger.info('UNCERTAIN_RECOVERY_STARTED', { count: uncertainTasks.length, totalPending: totalUncertain });

    for (const task of uncertainTasks) {
      if (this.isBrowserBusyForRecovery()) {
        this.logger.info('UNCERTAIN_RECOVERY_PAUSED_BUSY', {
          taskId: task.task_id,
          isInteractiveLoginActive: this.isInteractiveLoginActive
        });
        break;
      }

      // Task-level cooldown: at least 3 minutes (180s) between verification checks
      if (task.uncertain_last_checked_at) {
        const lastChecked = new Date(task.uncertain_last_checked_at).getTime();
        const elapsed = Date.now() - lastChecked;
        if (elapsed < 180 * 1000) {
          this.logger.info('UNCERTAIN_TASK_IN_COOLDOWN', {
            taskId: task.task_id,
            remainingSeconds: Math.round((180 * 1000 - elapsed) / 1000)
          });
          continue;
        }
      }

      const now = new Date().toISOString();
      const cachedSession = (this.sessionManager && typeof this.sessionManager.getCachedSessionInfo === 'function')
        ? this.sessionManager.getCachedSessionInfo()
        : null;
      const ourSteamId = cachedSession?.steamId64;

      this.logger.info('UNCERTAIN_RECOVERY_CHECKING', {
        taskId: task.task_id,
        targetProfileUrl: task.target_profile_url,
        verifyCount: task.uncertain_verify_count || 0
      });

      // 1. Multi-factor deep check target profile (up to 2 additional pages)
      let check: string;
      try {
        check = await this.commentSender.checkTargetProfileForExistingComment(
          task.resolved_target_url || task.target_profile_url,
          task.reply_text,
          {
            maxExtraPages: 2,
            ourSteamId: ourSteamId || undefined,
            targetSteamId: task.target_steam_id,
            expectedFingerprint: task.reply_fingerprint,
            startedAt: task.started_at || task.scheduled_at
          }
        );
      } catch (checkErr: any) {
        const isLifecycle = checkErr?.isLifecycleError ||
          checkErr.message?.includes('closed') ||
          checkErr.message?.includes('Protocol error') ||
          checkErr.message?.includes('unavailable') ||
          checkErr.name === 'BrowserLifecycleError';

        this.logger.warn('UNCERTAIN_RECOVERY_DEFERRED_BROWSER_LIFECYCLE', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          error: checkErr.message
        });

        // On verification network failure / timeout: strictly update last_checked_at and stay in DELAYED_RECHECK
        // But if browser lifecycle error (browser closed/busy), do not update last_checked_at so it resumes immediately once browser is active
        if (!isLifecycle) {
          this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state', {
            uncertain_last_checked_at: now
          });
        }

        if (isLifecycle || this.isBrowserBusyForRecovery()) {
          break; // Defer remaining uncertain tasks until browser/session is ready
        }
        continue;
      }

      if (check === 'FOUND') {
        // Confirmed existing: update to replied and DO NOT resend
        this.logger.info('UNCERTAIN_RECOVERY_RESOLVED_ALREADY_REPLIED', { taskId: task.task_id });
        const completedAt = new Date().toISOString();
        this.replyTasksRepo.updateStatus(task.task_id, 'replied', { completed_at: completedAt, uncertain_last_checked_at: now });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', { replied_at: completedAt });
        this.interactionRepo.recordInteraction({
          steamId: task.target_steam_id,
          profileUrl: task.target_profile_url,
          isReplied: true
        });
      } else if (check === 'MODERATION_PENDING') {
        // Confirmed under moderation: reset counters cleanly and ABSOLUTELY DO NOT resend
        this.logger.info('UNCERTAIN_RECOVERY_RESOLVED_MODERATION_PENDING', { taskId: task.task_id });
        this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
          uncertain_verify_count: 0,
          moderation_not_found_count: 0,
          uncertain_last_checked_at: now
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'submitted_moderation_pending', {
          error_message: 'Reply confirmed in Steam automated content check moderation'
        });
      } else if (check === 'RESTRICTED') {
        this.logger.warn('UNCERTAIN_RECOVERY_TARGET_RESTRICTED', {
          taskId: task.task_id,
          targetSteamId: task.target_steam_id,
          reason: 'Target profile comment section is restricted; closing task without resend'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'failed', { uncertain_last_checked_at: now });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
          error_message: 'TARGET_REJECTION_CONFIRMED: Target profile comment section is restricted'
        });
      } else if (check === 'UNCERTAIN') {
        // Verification result uncertain: NEVER treat as CONFIRMED_NOT_SENT, NEVER trigger resend!
        this.logger.warn('UNCERTAIN_VERIFICATION_UNCERTAIN_MAINTAINED', {
          taskId: task.task_id,
          reason: 'Verification network check uncertain. Delayed recheck maintained; resend strictly blocked.'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state', {
          uncertain_last_checked_at: now
        });
      } else {
        // check === 'NOT_FOUND': Clean spaced inspection
        const currentVerifyCount = task.uncertain_verify_count || 0;
        const newVerifyCount = currentVerifyCount + 1;

        if (newVerifyCount < 2) {
          // Phase 1 complete: 1st clean inspection passed. Defer to 2nd spaced inspection in >= 3 min before SAFE_TO_RESEND.
          this.logger.info('UNCERTAIN_FIRST_VERIFICATION_PASSED', {
            taskId: task.task_id,
            verifyCount: newVerifyCount,
            reason: '1st clean inspection passed (NOT_FOUND). Deferring to 2nd spaced inspection in >= 3 min before considering SAFE_TO_RESEND.'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'uncertain_send_state', {
            uncertain_verify_count: newVerifyCount,
            uncertain_last_checked_at: now
          });
        } else {
          // Phase 2 complete: Two clean spaced inspections confirmed NOT_FOUND!
          const currentResendCount = task.uncertain_resend_count || 0;

          if (currentResendCount === 0) {
            // High confidence dual-verification consistent: SAFE_TO_RESEND (Max 1 safe resend allowed)
            this.logger.warn('SAFE_TO_RESEND_VERIFIED', {
              taskId: task.task_id,
              targetSteamId: task.target_steam_id,
              verifyCount: newVerifyCount,
              reason: 'High confidence dual-verification consistent: reply absent on profile. Enqueuing for exactly 1 safe resend.'
            });

            this.replyTasksRepo.updateStatus(task.task_id, 'waiting', {
              uncertain_verify_count: newVerifyCount,
              uncertain_resend_count: 1,
              uncertain_last_checked_at: now,
              attempt_count: task.attempt_count + 1,
              scheduled_at: now
            });
            this.commentsRepo.updateStatus(task.steam_comment_id, 'waiting', {
              error_message: 'High confidence dual-verification passed; re-enqueued for 1 safe resend'
            });
          } else {
            // Already resent once! Strictly forbid 3rd POST! Permanent terminal state.
            this.logger.error('UNCERTAIN_FINAL_FAILURE', {
              taskId: task.task_id,
              targetSteamId: task.target_steam_id,
              resendCount: currentResendCount,
              reason: 'Maximum 1 resend limit reached for UNCERTAIN task. Permanent stop to prevent duplicate comments.'
            });

            this.replyTasksRepo.updateStatus(task.task_id, 'failed', {
              uncertain_verify_count: newVerifyCount,
              uncertain_last_checked_at: now
            });
            this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
              error_message: 'UNCERTAIN_MAX_RESEND_REACHED: Strictly terminated after 1 resend attempt'
            });
          }
        }
      }
    }
  }

  public async runModerationPendingRecoveryStep(): Promise<void> {
    if (this.isBrowserBusyForRecovery()) {
      this.logger.info('MODERATION_RECOVERY_DEFERRED_BUSY', {
        isInteractiveLoginActive: this.isInteractiveLoginActive,
        sessionState: this.sessionState
      });
      return;
    }

    const totalMod = this.replyTasksRepo.getModerationPendingTasksCount();
    // Bounded budget: batch limit 3 per cycle directly in SQL with 10-minute cooldown cutoff filter to prevent Head-of-Line starvation
    const cooldownCutoffIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const modTasks = this.replyTasksRepo.getModerationPendingTasks(3, cooldownCutoffIso);
    if (modTasks.length === 0) return;

    this.logger.info('MODERATION_RECOVERY_STARTED', { count: modTasks.length, totalPending: totalMod });

    for (const task of modTasks) {
      if (this.isBrowserBusyForRecovery()) {
        this.logger.info('MODERATION_RECOVERY_PAUSED_BUSY', {
          taskId: task.task_id,
          isInteractiveLoginActive: this.isInteractiveLoginActive
        });
        break;
      }

      // Task-level cooldown: 10 minutes between checks
      if (task.uncertain_last_checked_at) {
        const lastChecked = new Date(task.uncertain_last_checked_at).getTime();
        const elapsed = Date.now() - lastChecked;
        if (elapsed < 10 * 60 * 1000) {
          this.logger.info('MODERATION_TASK_IN_COOLDOWN', {
            taskId: task.task_id,
            remainingSeconds: Math.round((10 * 60 * 1000 - elapsed) / 1000)
          });
          continue;
        }
      }

      const now = new Date().toISOString();
      const cachedSession = (this.sessionManager && typeof this.sessionManager.getCachedSessionInfo === 'function')
        ? this.sessionManager.getCachedSessionInfo()
        : null;
      const ourSteamId = cachedSession?.steamId64;

      this.logger.info('MODERATION_RECOVERY_CHECKING', {
        taskId: task.task_id,
        targetProfileUrl: task.resolved_target_url || task.target_profile_url
      });

      let check: string;
      try {
        check = await this.commentSender.checkTargetProfileForExistingComment(
          task.resolved_target_url || task.target_profile_url,
          task.reply_text,
          {
            maxExtraPages: 2,
            ourSteamId: ourSteamId || undefined,
            targetSteamId: task.target_steam_id,
            expectedFingerprint: task.reply_fingerprint,
            startedAt: task.started_at || task.scheduled_at
          }
        );
      } catch (checkErr: any) {
        const isLifecycle = checkErr?.isLifecycleError ||
          checkErr.message?.includes('closed') ||
          checkErr.message?.includes('Protocol error') ||
          checkErr.message?.includes('unavailable') ||
          checkErr.name === 'BrowserLifecycleError';

        this.logger.warn('MODERATION_RECOVERY_DEFERRED_BROWSER_LIFECYCLE', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          error: checkErr.message
        });

        if (!isLifecycle) {
          this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
            uncertain_last_checked_at: now
          });
        }

        if (isLifecycle || this.isBrowserBusyForRecovery()) {
          break; // Defer remaining moderation recovery tasks until browser/session is ready
        }
        continue;
      }

      if (check === 'FOUND') {
        this.logger.info('SEND_VERIFIED', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          reason: 'Moderation pending resolved and reply verified on target profile'
        });
        const completedAt = new Date().toISOString();
        this.replyTasksRepo.updateStatus(task.task_id, 'replied', { completed_at: completedAt, uncertain_last_checked_at: now });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'replied', { replied_at: completedAt });
        this.interactionRepo.recordInteraction({
          steamId: task.target_steam_id,
          profileUrl: task.target_profile_url,
          isReplied: true
        });
      } else if (check === 'MODERATION_PENDING') {
        this.logger.info('STEAM_MODERATION_PENDING', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url,
          status: 'STILL_PENDING'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
          uncertain_verify_count: 0,
          moderation_not_found_count: 0,
          uncertain_last_checked_at: now
        });
      } else if (check === 'RESTRICTED') {
        this.logger.warn('MODERATION_RECOVERY_TARGET_RESTRICTED', {
          taskId: task.task_id,
          targetProfileUrl: task.target_profile_url
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'failed', {
          uncertain_last_checked_at: now
        });
        this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
          error_message: 'TARGET_REJECTION_CONFIRMED: Target profile comment section is restricted'
        });
      } else if (check === 'NOT_FOUND') {
        const nextNotFoundCount =
          Math.max(task.moderation_not_found_count || 0, task.uncertain_verify_count || 0) + 1;
        const originIso = task.started_at || task.scheduled_at;
        const ageMs = originIso ? Math.max(0, Date.now() - new Date(originIso).getTime()) : 0;
        const staleModerationThresholdMs = 6 * 60 * 60 * 1000; // 6 hours

        if (nextNotFoundCount >= 3 && ageMs >= staleModerationThresholdMs) {
          this.logger.warn('MODERATION_RECOVERY_EXPIRED_NOT_FOUND', {
            taskId: task.task_id,
            targetProfileUrl: task.target_profile_url,
            notFoundChecks: nextNotFoundCount,
            ageHours: Math.round((ageMs / 3600000) * 10) / 10,
            reason: 'Reply never appeared on target profile after >=3 clean checks over >=6h (rejected by Steam moderation or never posted)'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'failed', {
            moderation_not_found_count: nextNotFoundCount,
            uncertain_verify_count: nextNotFoundCount,
            uncertain_last_checked_at: now
          });
          this.commentsRepo.updateStatus(task.steam_comment_id, 'failed', {
            error_message: 'MODERATION_NOT_FOUND_EXPIRED: Reply never appeared on target profile after repeated checks (rejected by moderation or never submitted)'
          });
        } else {
          // Maintain submitted_moderation_pending without resending until verified or stale threshold reached
          this.logger.info('MODERATION_RECOVERY_MAINTAINED', {
            taskId: task.task_id,
            checkResult: 'NOT_FOUND',
            notFoundChecks: nextNotFoundCount,
            ageMinutes: Math.round(ageMs / 60000),
            status: 'STILL_IN_MODERATION'
          });
          this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
            moderation_not_found_count: nextNotFoundCount,
            uncertain_verify_count: nextNotFoundCount,
            uncertain_last_checked_at: now
          });
        }
      } else {
        // UNCERTAIN (network/check glitch): maintain submitted_moderation_pending without incrementing NOT_FOUND count
        this.logger.info('MODERATION_RECOVERY_MAINTAINED', {
          taskId: task.task_id,
          checkResult: check,
          status: 'STILL_IN_MODERATION'
        });
        this.replyTasksRepo.updateStatus(task.task_id, 'submitted_moderation_pending', {
          uncertain_last_checked_at: now
        });
      }
    }
  }

  public printPeriodicStats(): void {
    const tz = this.config.TIMEZONE;
    const todayStr = getZonedDateKey(tz);
    const holidayReplies = this.holidayRepo ? this.holidayRepo.getCountSentToday(todayStr) : 0;
    const todayStats = this.commentsRepo.getStatsToday(holidayReplies, tz);
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const uptimeSec = Math.floor((Date.now() - this.startTime) / 1000);

    Banner.print({
      mode: this.config.HEADLESS ? 'HEADLESS' : 'VISIBLE',
      steamProfile: this.config.STEAM_PROFILE_URL,
      aiModel: this.config.DEEPSEEK_MODEL,
      checkRange: `${this.config.CHECK_INTERVAL_MIN_SECONDS}~${this.config.CHECK_INTERVAL_MAX_SECONDS} sec`,
      dryRun: this.config.DRY_RUN,
      repliesToday: todayStats.totalReplies,
      localReplies: todayStats.localReplies,
      aiReplies: todayStats.aiReplies,
      aiSavedRequests: todayStats.localReplies,
      spamCount: todayStats.spamCount,
      holidayReplies: holidayReplies,
      visualExpressionReplies: todayStats.visualExpressionReplies,
      visualExpressionSaved: todayStats.visualExpressionSaved,
      memoryMb: memMb,
      uptimeStr: Banner.formatUptime(uptimeSec),
      status: this.config.EMERGENCY_STOP ? 'EMERGENCY_STOPPED' : this.config.BOT_ENABLED ? 'RUNNING' : 'PAUSED'
    });

    // Structured Queue Diagnostics logging for runtime observability
    const oldestPending = this.replyTasksRepo.getOldestPendingTask();
    const circuitState = this.circuitBreaker.getState();
    const farFutureIso = new Date(Date.now() + 86400000 * 365).toISOString();
    const pendingCount = typeof this.replyTasksRepo.getPendingScheduledTasksCount === 'function'
      ? this.replyTasksRepo.getPendingScheduledTasksCount()
      : this.replyTasksRepo.getPendingScheduledTasks(farFutureIso).length;

    this.logger.info('QUEUE_RUN_DIAGNOSTICS', {
      circuitBreakerState: circuitState,
      pendingTasksCount: pendingCount,
      oldestPendingTaskAt: oldestPending ? oldestPending.scheduled_at : null,
      lastSendAttemptAt: this.lastSendResult ? this.lastSendResult.timestamp : null,
      lastSendStatus: this.lastSendResult ? this.lastSendResult.status : null
    });
  }

  private async runPeriodicMaintenanceStep(): Promise<void> {
    if (this.isInteractiveLoginActive) return;
    if (this.browserManager && typeof this.browserManager.isBrowserClosing === 'function' && this.browserManager.isBrowserClosing()) {
      return;
    }

    // Cleanup any stray tabs left open between cycles (only if no active page is mid-operation)
    if (
      this.browserManager &&
      this.browserManager.getOpenPagesCount() > 1 &&
      typeof this.browserManager.cleanupStrayPages === 'function' &&
      (typeof (this.browserManager as any).hasActivePages !== 'function' || !(this.browserManager as any).hasActivePages())
    ) {
      await this.browserManager.cleanupStrayPages().catch(() => {});
    }

    // Preventive periodic Chromium restart (6h) to shed V8/renderer heap accumulation
    if (
      this.browserManager &&
      typeof this.browserManager.isContextActive === 'function' &&
      typeof this.browserManager.getContextAgeMs === 'function' &&
      this.browserManager.isContextActive() &&
      this.browserManager.getContextAgeMs() >= this.BROWSER_RECYCLE_MS
    ) {
      const ageMs = this.browserManager.getContextAgeMs();
      this.logger.info('PREVENTIVE_BROWSER_CONTEXT_RECYCLE', {
        contextAgeMs: ageMs,
        maxAgeMs: this.BROWSER_RECYCLE_MS
      });
      await this.browserManager.resetContext().catch((err: any) => {
        this.logger.warn('PREVENTIVE_BROWSER_RECYCLE_FAILED', { error: err?.message || String(err) });
      });
    }

    // Periodic WAL checkpoint, log retention cleanup, and temp dir pruning every 30 minutes
    const now = Date.now();
    if (now - this.lastMaintenanceAt < 30 * 60 * 1000) {
      return;
    }
    this.lastMaintenanceAt = now;

    if (this.db && typeof (this.db as any).checkpointWal === 'function') {
      try {
        (this.db as any).checkpointWal();
      } catch {}
    }

    if (this.logger && typeof (this.logger as any).cleanOldLogs === 'function') {
      try {
        (this.logger as any).cleanOldLogs(30);
      } catch {}
    }

    try {
      const tempDir = getPlaywrightTempDir();
      if (fs.existsSync(tempDir)) {
        const expireCutoffMs = now - 24 * 60 * 60 * 1000;
        for (const entry of fs.readdirSync(tempDir)) {
          const fullPath = path.join(tempDir, entry);
          try {
            const stat = fs.statSync(fullPath);
            if (stat.mtimeMs < expireCutoffMs) {
              fs.rmSync(fullPath, { recursive: true, force: true });
            }
          } catch {
            // Skip locked or vanishing temp entries
          }
        }
      }
    } catch {
      // Ignore temp cleanup errors
    }
  }

  public getStatusSummary() {
    const runtimeState = RuntimeControl.load(this.config.BOT_ENABLED, this.config.EMERGENCY_STOP, this.botMode);
    const tz = this.config.TIMEZONE;
    const todayStr = getZonedDateKey(tz);
    const holidayReplies = this.holidayRepo ? this.holidayRepo.getCountSentToday(todayStr) : 0;
    const todayStats = this.commentsRepo.getStatsToday(holidayReplies, tz);
    const farFutureIso = new Date(Date.now() + 86400000 * 365).toISOString();
    const pendingCount = typeof this.replyTasksRepo.getPendingScheduledTasksCount === 'function'
      ? this.replyTasksRepo.getPendingScheduledTasksCount()
      : this.replyTasksRepo.getPendingScheduledTasks(farFutureIso).length;
    const uncertainCount = this.replyTasksRepo.getUncertainTasksCount();
    const moderationPendingCount = this.replyTasksRepo.getModerationPendingTasksCount();
    const waitingForLoginCount = this.replyTasksRepo.getWaitingForLoginTasksCount();
    const failedTodayCount =
      typeof this.replyTasksRepo.getFailedTasksTodayCount === 'function'
        ? this.replyTasksRepo.getFailedTasksTodayCount(tz)
        : 0;
    const incomingModerationPendingCount =
      typeof this.commentsRepo.getPendingModerationIncomingComments === 'function'
        ? this.commentsRepo.getPendingModerationIncomingComments(24, 50).length
        : 0;
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const uptimeSec = Math.floor((Date.now() - this.startTime) / 1000);
    const accountName = this.sessionManager ? this.sessionManager.getCachedSessionInfo().accountName : null;
    const oldestPending = this.replyTasksRepo.getOldestPendingTask();
    const circuitState = this.circuitBreaker.getState();
    const cooldownUntil = this.circuitBreaker.getCooldownUntil();

    return {
      isRunning: this.isRunning,
      botMode: this.botMode,
      lifecycleState: this.lifecycleState,
      browserState: this.getBrowserState(),
      transportEngine: this.isUsingHttpEngine() ? 'http' : 'browser',
      transportModeConfigured: this.config.TRANSPORT_MODE || 'auto',
      httpAuth: this.authStore ? this.authStore.getTokenStatus() : null,
      lastError: this.lastError,
      botEnabled: runtimeState.botEnabled,
      emergencyStop: runtimeState.emergencyStop,
      sessionState: this.sessionState,
      accountName: accountName,
      isInteractiveLoginActive: this.isInteractiveLoginActive,
      lastPolledAt: this.lastPolledAt,
      nextPolledAt: this.isRunning && this.nextPollExpectedAt ? this.nextPollExpectedAt : null,
      pollTiming: {
        lastPollDurationMs: this.lastPollDurationMs
      },
      pollLag: {
        detected: this.lastPollLagDetected,
        lagSeconds: this.lastPollLagSeconds
      },
      catchup: {
        lastCatchupCommentsCount: this.lastCatchupCommentsCount,
        limitExceeded: this.commentMonitor.catchupLimitExceeded
      },
      lastSendResult: this.lastSendResult,
      uptimeSeconds: uptimeSec,
      memoryMb: memMb,
      circuitBreaker: {
        state: circuitState,
        cooldownUntil: cooldownUntil ? new Date(cooldownUntil).toISOString() : null,
        remainingSeconds: cooldownUntil ? Math.max(0, Math.round((cooldownUntil - Date.now()) / 1000)) : 0
      },
      transportCircuitBreaker: this.transportCircuitBreaker.getState(),
      queueDiagnostics: {
        pendingTasksCount: pendingCount,
        uncertainTasksCount: uncertainCount,
        moderationPendingCount,
        oldestPendingTaskAt: oldestPending ? oldestPending.scheduled_at : null,
        lastSendAttemptAt: this.lastSendResult ? this.lastSendResult.timestamp : null,
        lastSendStatus: this.lastSendResult ? this.lastSendResult.status : null
      },
      config: {
        profileUrl: this.config.STEAM_PROFILE_URL,
        aiModel: this.config.DEEPSEEK_MODEL,
        dryRun: this.config.DRY_RUN,
        headless: this.config.HEADLESS,
        steamAcceleratorEnabled: Boolean(this.config.STEAM_ACCELERATOR_ENABLED),
        clashSubEnabled: Boolean(this.config.CLASH_SUB_ENABLED),
        monitorOwnProfile: this.config.MONITOR_OWN_PROFILE !== false,
        redirectRestrictedProfileToSharedfile: this.config.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE !== false,
        redirectRequireSameOwner: this.config.REDIRECT_REQUIRE_SAME_OWNER !== false
      },
      monitoredBoardsCount: this.monitoredBoardsRepo ? this.monitoredBoardsRepo.listEnabled().length : 0,
      outreachPendingCount: this.outreachRepo ? this.outreachRepo.getPendingCount() : 0,
      accelerator: this.localAccelerator
        ? {
            ...this.localAccelerator.getStatus(),
            configuredEnabled: Boolean(this.config.STEAM_ACCELERATOR_ENABLED)
          }
        : null,
      clashSubscription: this.clashSubscriptionManager
        ? {
            ...this.clashSubscriptionManager.getStatus(),
            configuredEnabled: Boolean(this.config.CLASH_SUB_ENABLED)
          }
        : null,
      stats: {
        totalReplies: todayStats.totalReplies,
        localReplies: todayStats.localReplies,
        aiReplies: todayStats.aiReplies,
        spamCount: todayStats.spamCount,
        visualExpressionReplies: todayStats.visualExpressionReplies,
        holidayReplies: holidayReplies,
        pendingTasks: pendingCount,
        uncertainTasks: uncertainCount,
        moderationPendingTasks: moderationPendingCount,
        waitingForLoginTasks: waitingForLoginCount,
        failedTasks: failedTodayCount,
        incomingModerationPending: incomingModerationPendingCount,
        visualExpressionSaved: todayStats.visualExpressionSaved || 0,
        circuitBreakerState: circuitState,
        oldestPendingTaskAt: oldestPending ? oldestPending.scheduled_at : null,
        lastSendAttemptAt: this.lastSendResult ? this.lastSendResult.timestamp : null
      }
    };
  }
}

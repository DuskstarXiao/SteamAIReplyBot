import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { loadConfig } from '../../src/config/env';
import { TimeGreeting } from '../../src/reply/timeGreeting';
import { SteamNetworkDiagnostics } from '../../src/steam/networkDiagnostics';
import { AppDatabase } from '../../src/db/database';
import { runMigrations } from '../../src/db/migrations';
import { CommentsRepository } from '../../src/db/repositories/comments';
import { ReplyTasksRepository } from '../../src/db/repositories/replyTasks';
import { MonitorStateRepository } from '../../src/db/repositories/monitorState';
import { Logger } from '../../src/utils/logger';
import { HealthMonitor } from '../../src/utils/health';
import { TemplateEngine } from '../../src/rules/templateEngine';
import { VisualReplyLibrary } from '../../src/reply/visualLibrary';
import { SteamCommentTransport } from '../../src/steam/transport/steamCommentTransport';
import { SteamSendErrorClassifier } from '../../src/steam/transport/steamSendErrorClassifier';
import { SteamBrowserManager } from '../../src/steam/browser';
import { SteamSessionManager } from '../../src/steam/session';
import { CommentMonitor } from '../../src/steam/commentMonitor';
import { CommentSender } from '../../src/steam/commentSender';
import { TaskScheduler } from '../../src/scheduler/taskScheduler';
import { ApiRouter } from '../../src/server/apiRouter';
import { BotConfig } from '../../src/config/schema';

function extractZipTextEntries(zipBuf: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compMethod = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zipBuf.slice(nameStart, nameStart + nameLen).toString('utf8');
    if (dataStart + compSize <= zipBuf.length) {
      const payload = zipBuf.slice(dataStart, dataStart + compSize);
      if (compMethod === 0) {
        result[name] = payload.toString('utf8');
      } else if (compMethod === 8) {
        result[name] = zlib.inflateRawSync(payload).toString('utf8');
      }
    }
    offset = dataStart + compSize;
  }
  return result;
}

export async function runLongRunStabilityAndRecoveryTests(): Promise<void> {
  console.log('====================================================');
  console.log('  Running Suite 32: Long-Run Stability & Recovery Tests');
  console.log('====================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'steamreply-suite32-'));
  const prevDataDir = process.env.STEAM_AI_REPLYBOT_DATA_DIR;
  process.env.STEAM_AI_REPLYBOT_DATA_DIR = tmpRoot;
  fs.mkdirSync(path.join(tmpRoot, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'config'), { recursive: true });

  const testDbPath = path.join(tmpRoot, 'suite32.db');
  const db = new AppDatabase(testDbPath);
  runMigrations(db);

  const commentsRepo = new CommentsRepository(db);
  const replyTasksRepo = new ReplyTasksRepository(db);
  const monitorStateRepo = new MonitorStateRepository(db);
  const logger = new Logger('suite32', { quiet: true });

  const baseConfig: BotConfig = {
    STEAM_PROFILE_URL: 'https://steamcommunity.com/profiles/76561198000000999/',
    BOT_ENABLED: true,
    BOT_MODE: 'AI_ENHANCED',
    EMERGENCY_STOP: false,
    DRY_RUN: false,
    HEADLESS: true,
    BROWSER_MODE: 'AUTO',
    DEEPSEEK_API_KEY: 'test-key',
    DEEPSEEK_MODEL: 'deepseek-chat',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1',
    CHECK_INTERVAL_MIN_SECONDS: 60,
    CHECK_INTERVAL_MAX_SECONDS: 120,
    MIN_REPLY_DELAY_SECONDS: 0,
    MAX_REPLY_DELAY_SECONDS: 0,
    MAX_REPLIES_PER_HOUR: 20,
    MAX_REPLIES_PER_DAY: 100,
    MAX_HOLIDAY_MESSAGES_PER_DAY: 5,
    HOLIDAY_ACTIVE_DAYS: 30,
    HOLIDAY_SEND_START: '09:00',
    HOLIDAY_SEND_END: '22:00',
    DEFAULT_LANGUAGE: 'zh',
    TIMEZONE: 'Asia/Shanghai',
    AI_REQUEST_DELAY_MS: 0,
    MEMORY_WARNING_MB: 450,
    MEMORY_CRITICAL_MB: 700
  };

  function clearDb(): void {
    db.exec('DELETE FROM reply_tasks; DELETE FROM comments; DELETE FROM comment_monitor_state;');
  }

  try {
    // -------------------------------------------------------------------------
    // Test 1: Transport POST_TIMEOUT & Non-JSON HTML Error Classification -> UNCERTAIN boundary
    // -------------------------------------------------------------------------
    console.log('--- Test 1: Transport POST_TIMEOUT & HTML non-JSON classification ---');
    const htmlTransient = SteamSendErrorClassifier.classify({
      httpStatus: 200,
      rawJson: { parseError: true, preview: '<html><body>502 Bad Gateway</body></html>' },
      rawResponseText: '<html><body>502 Bad Gateway</body></html>',
      networkError: null,
      sessionIdFound: true
    });
    assert.strictEqual(htmlTransient.status, 'STEAM_TRANSIENT_ERROR', 'Non-login HTML parseError must classify as STEAM_TRANSIENT_ERROR');

    const htmlLogin = SteamSendErrorClassifier.classify({
      httpStatus: 200,
      rawJson: { parseError: true, preview: '<html><a href="/login/">Sign in</a></html>' },
      rawResponseText: '<html><a href="/login/">Sign in</a></html>',
      networkError: null,
      sessionIdFound: true
    });
    assert.strictEqual(htmlLogin.status, 'POTENTIAL_SESSION_INVALID', 'Login HTML parseError must trigger POTENTIAL_SESSION_INVALID recheck');

    const transport = new SteamCommentTransport(logger);
    const timeoutMockPage: any = {
      evaluate: async () => ({
        httpStatus: 0,
        networkError: 'POST_TIMEOUT: Steam comment POST aborted after 20000ms',
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      })
    };
    const timeoutRaw = await transport.postComment(timeoutMockPage, {
      targetSteamId64: '76561198000000001',
      commentText: 'Hello!',
      timeoutMs: 5000
    });
    assert.ok(timeoutRaw.networkError && timeoutRaw.networkError.includes('POST_TIMEOUT'));

    const timeoutSender = new CommentSender(
      {
        openEphemeralPage: async () => ({
          goto: async () => {},
          url: () => 'https://steamcommunity.com/profiles/76561198000000001/',
          content: async () => '<html>g_steamID = "76561198000000999"; g_sessionID = "sess";</html>',
          evaluate: async (_fn: any, arg?: any) => {
            if (arg && arg.targetId) {
              return {
                httpStatus: 0,
                networkError: 'POST_TIMEOUT: Steam comment POST aborted after 20000ms',
                rawJson: null,
                rawResponseText: '',
                sessionIdFound: true
              };
            }
            return {
              sessionId: 's1',
              steamId: '76561198000000999',
              accountPulldown: 'BotUser',
              hasLoginCookieInDoc: true
            };
          },
          waitForSelector: async () => null,
          waitForTimeout: async () => {},
          close: async () => {},
          context: () => ({ cookies: async () => [{ name: 'sessionid', value: 's1' }, { name: 'steamLoginSecure', value: '76561198000000999%7C%7Ctok12345' }] })
        })
      } as any,
      baseConfig.STEAM_PROFILE_URL,
      logger
    );
    (timeoutSender as any).verifier = {
      checkTargetDomRestricted: async () => false,
      verifyOnTargetProfile: async () => 'NOT_FOUND',
      setBotSteamId: () => {}
    };
    const timeoutSendRes = await timeoutSender.sendReply(
      'https://steamcommunity.com/profiles/76561198000000001/',
      'Test timeout reply',
      '76561198000000001'
    );
    assert.strictEqual(timeoutSendRes.status, 'UNCERTAIN', 'POST_TIMEOUT must yield UNCERTAIN');
    assert.strictEqual(timeoutSendRes.confirmationStatus, 'SEND_RESULT_UNCERTAIN', 'Must set SEND_RESULT_UNCERTAIN');
    console.log('  -> Test 1 Passed.');

    // -------------------------------------------------------------------------
    // Test 2: Browser openEphemeralPage transparent recovery & Monitor Lifecycle Reset
    // -------------------------------------------------------------------------
    console.log('--- Test 2: Browser openEphemeralPage dead-context recovery & TaskScheduler resetContext ---');
    const bm = new SteamBrowserManager(logger, { headless: true });
    let contextCalls = 0;
    const healthyFakePage = { isClosed: () => false, close: async () => {} };
    const deadContext = {
      newPage: async () => { throw new Error('Target page, context or browser has been closed'); },
      close: async () => {},
      pages: () => []
    };
    const healthyContext = {
      newPage: async () => healthyFakePage,
      close: async () => {},
      pages: () => [healthyFakePage]
    };
    (bm as any).browserContext = deadContext;
    (bm as any).getContext = async () => {
      contextCalls++;
      const ctx = contextCalls === 1 ? deadContext : healthyContext;
      (bm as any).browserContext = ctx;
      return ctx;
    };
    const recoveredPage = await bm.openEphemeralPage();
    assert.strictEqual(recoveredPage, healthyFakePage, 'openEphemeralPage must recover transparently when context closes');
    assert.strictEqual(contextCalls, 2, 'Should call getContext twice (initial + single recovery)');
    (bm as any).browserContext = null;

    clearDb();
    commentsRepo.insert({
      steam_comment_id: 'comment_seed',
      commenter_steam_id: '76561198000000002',
      commenter_name: 'Seed',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000002/',
      content: 'Seed comment',
      language: 'zh',
      classification: 'warm_social',
      classification_confidence: 1,
      reply_source: 'LOCAL_TEMPLATE',
      reply: 'hi',
      status: 'replied',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      replied_at: new Date().toISOString()
    });
    const schedulerForLifecycle = new TaskScheduler(baseConfig, db, logger);
    let resetContextCalled = false;
    (schedulerForLifecycle as any).browserManager.resetContext = async () => { resetContextCalled = true; };
    (schedulerForLifecycle as any).browserManager.openEphemeralPage = async () => {
      const err: any = new Error('Browser context closed during page creation');
      err.isLifecycleError = true;
      err.name = 'BrowserLifecycleError';
      throw err;
    };
    await (schedulerForLifecycle as any).scanCommentsStep();
    assert.strictEqual(resetContextCalled, true, 'scanCommentsStep must trigger resetContext on BrowserLifecycleError');
    console.log('  -> Test 2 Passed.');

    // -------------------------------------------------------------------------
    // Test 3: checkSessionHealth never hijacks active pages & GET /api/session cache
    // -------------------------------------------------------------------------
    console.log('--- Test 3: Session check isolation (never steals active tab) & GET /api/session cache ---');
    let activeTabGotoCalls = 0;
    let ephemeralOpened = 0;
    let ephemeralClosed = 0;
    const activeForeignPage = {
      isClosed: () => false,
      goto: async () => { activeTabGotoCalls++; },
      url: () => 'https://steamcommunity.com/profiles/76561198000000888/'
    };
    const isolatedCheckPage = {
      isClosed: () => false,
      goto: async () => {},
      url: () => 'https://steamcommunity.com/profiles/76561198000000999/',
      content: async () => '<html>var g_steamID = "76561198000000999"; var g_sessionID = "abc"; <a class="user_avatar">BotUser</a></html>',
      evaluate: async () => ({
        gSteamId: '76561198000000999',
        accountPulldown: 'BotUser',
        isLoginButtonVisible: false,
        hasUserAvatar: true
      }),
      close: async () => { ephemeralClosed++; }
    };
    const sessionBm: any = {
      getContext: async () => ({
        pages: () => [activeForeignPage],
        cookies: async () => [
          { name: 'sessionid', value: 'abc123' },
          { name: 'steamLoginSecure', value: '76561198000000999%7C%7Ctoken1234567890' }
        ]
      }),
      openEphemeralPage: async () => {
        ephemeralOpened++;
        return isolatedCheckPage;
      }
    };
    const sm = new SteamSessionManager(sessionBm, logger);
    const liveHealth = await sm.checkSessionHealth();
    assert.strictEqual(liveHealth.valid, true);
    assert.strictEqual(activeTabGotoCalls, 0, 'checkSessionHealth must NEVER hijack or navigate active ctx.pages()[0]');
    assert.strictEqual(ephemeralOpened, 1, 'checkSessionHealth must open an isolated ephemeral page');
    assert.strictEqual(ephemeralClosed, 1, 'checkSessionHealth must close the ephemeral page');

    let healthCheckCalls = 0;
    const apiRouter = new ApiRouter({
      db,
      config: baseConfig,
      logger,
      scheduler: {
        sessionManager: {
          getCachedHealthSnapshot: () => liveHealth,
          checkSessionHealth: async () => {
            healthCheckCalls++;
            return liveHealth;
          }
        },
        getStatusSummary: () => ({ isRunning: true, lifecycleState: 'WAITING' })
      } as any
    });
    const passiveSessionRes = await apiRouter.handleRequest(new URL('http://127.0.0.1/api/session'), 'GET');
    assert.strictEqual(passiveSessionRes.status, 200);
    assert.strictEqual(passiveSessionRes.data.health.steamId64, '76561198000000999');
    assert.strictEqual(healthCheckCalls, 0, 'Passive GET /api/session must use cached snapshot without opening Chromium');

    const forcedSessionRes = await apiRouter.handleRequest(new URL('http://127.0.0.1/api/session?refresh=1'), 'GET');
    assert.strictEqual(forcedSessionRes.status, 200);
    assert.strictEqual(healthCheckCalls, 1, 'GET /api/session?refresh=1 must perform live check');
    console.log('  -> Test 3 Passed.');

    // -------------------------------------------------------------------------
    // Test 4: checkTargetProfileForExistingComment honors maxExtraPages: 2
    // -------------------------------------------------------------------------
    console.log('--- Test 4: checkTargetProfileForExistingComment maxExtraPages bound ---');
    const origTriggerNextPage = CommentMonitor.triggerNextPage;
    let triggerCount = 0;
    CommentMonitor.triggerNextPage = async () => {
      triggerCount++;
      return true;
    };
    try {
      const boundSender = new CommentSender(
        {
          openEphemeralPage: async () => ({
            goto: async () => {},
            waitForSelector: async () => null,
            $$eval: async () => [],
            close: async () => {}
          })
        } as any,
        baseConfig.STEAM_PROFILE_URL,
        logger
      );
      (boundSender as any).verifier = {
        checkTargetDomRestricted: async () => false,
        verifyCommentInPage: async () => 'NOT_FOUND',
        setBotSteamId: () => {}
      };
      const checkRes = await boundSender.checkTargetProfileForExistingComment(
        'https://steamcommunity.com/profiles/76561198000000005/',
        'nonexistent',
        { maxExtraPages: 2 }
      );
      assert.strictEqual(checkRes, 'NOT_FOUND');
      assert.strictEqual(triggerCount, 2, 'maxExtraPages: 2 must stop after exactly 2 pagination triggers (3 total pages)');
    } finally {
      CommentMonitor.triggerNextPage = origTriggerNextPage;
    }
    console.log('  -> Test 4 Passed.');

    // -------------------------------------------------------------------------
    // Test 5: getUncertainTasks(3, cutoffIso) eliminates Head-of-Line Blocking
    // -------------------------------------------------------------------------
    console.log('--- Test 5: Uncertain recovery SQL cooldown filter prevents Head-of-Line blocking ---');
    clearDb();
    const recentChecked = new Date(Date.now() - 20 * 1000).toISOString();
    const eligibleOld = new Date(Date.now() - 600 * 1000).toISOString();
    for (let i = 1; i <= 3; i++) {
      replyTasksRepo.insert({
        task_id: `unc_cool_${i}`,
        steam_comment_id: `c_unc_${i}`,
        target_steam_id: `7656119800000010${i}`,
        target_profile_url: `https://steamcommunity.com/profiles/7656119800000010${i}/`,
        reply_text: `Reply ${i}`,
        status: 'uncertain_send_state',
        attempt_count: 0,
        scheduled_at: recentChecked,
        uncertain_last_checked_at: recentChecked,
        created_at: recentChecked
      });
    }
    replyTasksRepo.insert({
      task_id: 'unc_eligible_4',
      steam_comment_id: 'c_unc_4',
      target_steam_id: '76561198000000104',
      target_profile_url: 'https://steamcommunity.com/profiles/76561198000000104/',
      reply_text: 'Reply 4',
      status: 'uncertain_send_state',
      attempt_count: 0,
      scheduled_at: eligibleOld,
      uncertain_last_checked_at: eligibleOld,
      created_at: eligibleOld
    });
    const cutoffIso = new Date(Date.now() - 180 * 1000).toISOString();
    const picked = replyTasksRepo.getUncertainTasks(3, cutoffIso);
    assert.strictEqual(picked.length, 1, 'Must skip the 3 in-cooldown tasks and select the eligible 4th task');
    assert.strictEqual(picked[0].task_id, 'unc_eligible_4');
    console.log('  -> Test 5 Passed.');

    // -------------------------------------------------------------------------
    // Test 6: scanCommentsStep holds lastSeenCommentId when lastFetchComplete === false
    // -------------------------------------------------------------------------
    console.log('--- Test 6: Incomplete fetch holds lastSeenCommentId cursor safely ---');
    clearDb();
    commentsRepo.insert({
      steam_comment_id: 'comment_100',
      commenter_steam_id: '76561198000000200',
      commenter_name: 'OldUser',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000200/',
      content: 'Old baseline',
      language: 'en',
      classification: 'warm_social',
      classification_confidence: 1,
      reply_source: 'LOCAL_TEMPLATE',
      reply: 'hi',
      status: 'replied',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      replied_at: new Date().toISOString()
    });
    monitorStateRepo.setLastSeenCommentId('comment_100');

    const schedCursor = new TaskScheduler(baseConfig, db, logger);
    let cycleFetchNum = 0;
    (schedCursor as any).commentMonitor = {
      lastFetchComplete: false,
      lastFetchError: null,
      lastCatchupStats: { fetchedCount: 1, pageCount: 1, oldestId: 'comment_200', newestId: 'comment_200' },
      catchupLimitExceeded: false,
      isSessionValid: () => true,
      fetchComments: async () => {
        cycleFetchNum++;
        if (cycleFetchNum === 1) {
          (schedCursor as any).commentMonitor.lastFetchComplete = false;
          return [{
            commentId: 'comment_200',
            commenterName: 'User200',
            commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000201/',
            commenterSteamId: '76561198000000201',
            content: 'hello there',
            timestampStr: 'now'
          }];
        }
        (schedCursor as any).commentMonitor.lastFetchComplete = true;
        return [
          {
            commentId: 'comment_201',
            commenterName: 'User201',
            commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000202/',
            commenterSteamId: '76561198000000202',
            content: 'good night',
            timestampStr: 'now'
          },
          {
            commentId: 'comment_200',
            commenterName: 'User200',
            commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000201/',
            commenterSteamId: '76561198000000201',
            content: 'hello there',
            timestampStr: 'now'
          },
          {
            commentId: 'comment_150',
            commenterName: 'User150',
            commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000203/',
            commenterSteamId: '76561198000000203',
            content: 'good morning',
            timestampStr: 'now'
          }
        ];
      }
    };

    await (schedCursor as any).scanCommentsStep();
    assert.strictEqual(monitorStateRepo.getLastSeenCommentId(), 'comment_100', 'Cursor must NOT advance past gap on incomplete fetch');
    assert.ok(commentsRepo.findByCommentId('comment_200'), 'New comment_200 must still be persisted');

    await (schedCursor as any).scanCommentsStep();
    assert.strictEqual(monitorStateRepo.getLastSeenCommentId(), 'comment_201', 'Cursor must advance once complete fetch succeeds');
    assert.ok(commentsRepo.findByCommentId('comment_150'), 'Gap comment_150 must be recovered on subsequent complete fetch');
    console.log('  -> Test 6 Passed.');

    // -------------------------------------------------------------------------
    // Test 7: Deferred RATE_LIMITED/CLASSIFICATION_FAILED recovery & dispatch RATE_LIMITED requeue
    // -------------------------------------------------------------------------
    console.log('--- Test 7: Deferred recovery & dispatch RATE_LIMITED requeue without permanent loss ---');
    clearDb();
    const nowIso = new Date().toISOString();
    commentsRepo.insert({
      steam_comment_id: 'def_rl_1',
      commenter_steam_id: '76561198000000301',
      commenter_name: 'RLUser',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000301/',
      content: 'What is your favorite CS2 map and why?',
      language: 'en',
      classification: 'unknown',
      classification_confidence: 0,
      reply_source: 'NONE',
      reply: '',
      status: 'skipped',
      created_at: nowIso,
      updated_at: nowIso,
      error_message: 'RATE_LIMITED'
    });
    commentsRepo.insert({
      steam_comment_id: 'def_ai_2',
      commenter_steam_id: '76561198000000302',
      commenter_name: 'AIUser',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000302/',
      content: 'Have you played anything fun lately on Steam?',
      language: 'en',
      classification: 'unknown',
      classification_confidence: 0,
      reply_source: 'NONE',
      reply: '',
      status: 'skipped',
      created_at: nowIso,
      updated_at: nowIso,
      error_message: 'CLASSIFICATION_FAILED'
    });

    const schedRecovery = new TaskScheduler(baseConfig, db, logger);
    (schedRecovery as any).isRunning = true;
    (schedRecovery as any).deepseek = {
      generateReply: async (content: string) => {
        if (content.includes('CS2')) {
          return { reply: 'Mirage all the way!', category: 'game_chat', language: 'en', confidence: 0.9, learnablePhrases: [] };
        }
        return null; // Simulate persistent AI failure for def_ai_2 -> must fallback to LOCAL_TEMPLATE!
      }
    };
    await (schedRecovery as any).recoverDeferredCommentsStep();

    const rlRecovered = commentsRepo.findByCommentId('def_rl_1');
    const aiFallback = commentsRepo.findByCommentId('def_ai_2');
    assert.strictEqual(rlRecovered?.status, 'waiting', 'RATE_LIMITED skipped comment must recover into waiting');
    assert.strictEqual(rlRecovered?.reply_source, 'DEEPSEEK');
    assert.strictEqual(aiFallback?.status, 'waiting', '2nd CLASSIFICATION_FAILED must fallback to local template & queue');
    assert.strictEqual(aiFallback?.reply_source, 'LOCAL_TEMPLATE');

    // Part B: Dispatch step RATE_LIMITED response requeues with cooldown instead of failing
    clearDb();
    commentsRepo.insert({
      steam_comment_id: 'c_send_rl',
      commenter_steam_id: '76561198000000303',
      commenter_name: 'TargetRL',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000303/',
      content: 'hi',
      language: 'en',
      classification: 'warm_social',
      classification_confidence: 1,
      reply_source: 'LOCAL_TEMPLATE',
      reply: 'hello!',
      status: 'waiting',
      created_at: nowIso,
      updated_at: nowIso
    });
    const pastIso = new Date(Date.now() - 5000).toISOString();
    replyTasksRepo.insert({
      task_id: 'task_send_rl',
      steam_comment_id: 'c_send_rl',
      target_steam_id: '76561198000000303',
      target_profile_url: 'https://steamcommunity.com/profiles/76561198000000303/',
      reply_text: 'hello!',
      status: 'waiting',
      attempt_count: 0,
      scheduled_at: pastIso,
      created_at: pastIso
    });

    (schedRecovery as any).sessionState = 'authenticated';
    let sendCalls = 0;
    (schedRecovery as any).commentSender = {
      sendReply: async () => {
        sendCalls++;
        return {
          status: 'RATE_LIMITED',
          confirmationStatus: 'SEND_RESULT_UNCERTAIN',
          failureClass: 'RATE_LIMIT',
          postAttempted: true,
          message: 'You have been posting too frequently'
        };
      }
    };
    await (schedRecovery as any).dispatchPendingRepliesStep();
    const requeuedTask = replyTasksRepo.findByTaskId('task_send_rl');
    assert.strictEqual(requeuedTask?.status, 'waiting', 'RATE_LIMITED send must requeue as waiting, never failed');
    assert.strictEqual(requeuedTask?.attempt_count, 1, 'attempt_count must increment so RETRY_PRECHECK runs before next POST');
    assert.ok(new Date(requeuedTask!.scheduled_at).getTime() > Date.now() + 60000, 'Must schedule 3-5m cooldown backoff');
    assert.strictEqual(schedRecovery.transportCircuitBreaker.getState(), 'CLOSED', 'RATE_LIMITED must keep transport breaker CLOSED');
    assert.strictEqual((schedRecovery.transportCircuitBreaker as any).consecutiveFailures, 0, 'RATE_LIMITED must not increment consecutiveFailures');

    await (schedRecovery as any).dispatchPendingRepliesStep();
    assert.strictEqual(sendCalls, 1, 'Global steamRateLimitCooldownUntil must pause subsequent dispatch attempts');
    console.log('  -> Test 7 Passed.');

    // -------------------------------------------------------------------------
    // Test 8: Bounded LRU maps & HealthMonitor Chromium RSS thresholds
    // -------------------------------------------------------------------------
    console.log('--- Test 8: Bounded LRU user maps (<= 1000) & Chromium RSS HealthMonitor ---');
    const engine = new TemplateEngine(path.join(tmpRoot, 'nonexistent-templates.json'));
    (engine as any).templates = { warm_social: { zh: ['你好呀', '感谢来踩', '祝开心'] } };
    for (let i = 0; i < 1200; i++) {
      engine.getReply('warm_social', 'zh', `765611980000${String(i).padStart(5, '0')}`);
    }
    assert.ok((engine as any).userRecentReplies.size <= 1000, `TemplateEngine map size must stay <= 1000, got ${(engine as any).userRecentReplies.size}`);

    const vlib = new VisualReplyLibrary(path.join(tmpRoot, 'visual-replies'));
    let lastPicked: any = null;
    for (let i = 0; i < 1200; i++) {
      lastPicked = vlib.select({ type: 'kaomoji', complement: true }, { commenterSteamId: `765611980001${String(i).padStart(5, '0')}` });
    }
    assert.ok(lastPicked !== null, 'VisualReplyLibrary.select must return an item');
    assert.strictEqual((vlib as any).userRecentSelections.size, 1000, `VisualReplyLibrary map size must cap at 1000`);

    const hm = new HealthMonitor(logger, 99999, 99999);
    assert.strictEqual(hm.checkHealth(0, 650).status, 'WARNING', 'Chromium RSS 650MB must trigger WARNING');
    assert.strictEqual(hm.checkHealth(0, 950).status, 'CRITICAL', 'Chromium RSS 950MB must trigger CRITICAL');
    console.log('  -> Test 8 Passed.');

    // -------------------------------------------------------------------------
    // Test 9: buildDiagnosticsZip SQL/Log fix & POST /api/bot/resume ERROR recovery
    // -------------------------------------------------------------------------
    console.log('--- Test 9: Diagnostics ZIP SQL JOIN + YYYY-MM-DD.log & ERROR resumeBot recovery ---');
    const todayLogName = `${new Date().toISOString().substring(0, 10)}.log`;
    fs.writeFileSync(path.join(tmpRoot, 'logs', todayLogName), '[INFO] DIAGNOSTIC_MARKER_LINE_OK\n', 'utf8');

    let resumeCalled = 0;
    const errRouter = new ApiRouter({
      db,
      config: baseConfig,
      logger,
      scheduler: {
        lifecycleState: 'ERROR',
        isRunning: false,
        botMode: 'AI_ENHANCED',
        lastError: 'Simulated browser crash',
        resumeBot: async () => {
          resumeCalled++;
          return { success: true, message: 'Recovered' };
        },
        getBrowserState: () => 'ACTIVE',
        getStatusSummary: () => ({ isRunning: true, lifecycleState: 'WAITING' })
      } as any
    });

    const resumeRes = await errRouter.handleRequest(new URL('http://127.0.0.1/api/bot/resume'), 'POST');
    assert.strictEqual(resumeRes.status, 200);
    assert.strictEqual(resumeCalled, 1, 'POST /api/bot/resume from ERROR state must invoke resumeBot()');

    const zipBuf = await errRouter.buildDiagnosticsZip();
    const zipEntries = extractZipTextEntries(zipBuf);
    assert.ok(zipEntries['tasks-diagnostics.json'], 'ZIP must include tasks-diagnostics.json');
    const parsedTasks = JSON.parse(zipEntries['tasks-diagnostics.json']);
    assert.ok(Array.isArray(parsedTasks), 'tasks-diagnostics.json must be an array without SQL error');
    assert.strictEqual(parsedTasks[0].task_id, 'task_send_rl');
    assert.ok('error_message' in parsedTasks[0], 'Joined query must include comments.error_message');
    assert.ok(
      zipEntries['logs-recent.txt'] && zipEntries['logs-recent.txt'].includes('DIAGNOSTIC_MARKER_LINE_OK'),
      'logs-recent.txt must include daily YYYY-MM-DD.log content'
    );
    console.log('  -> Test 9 Passed.');

    // -------------------------------------------------------------------------
    // Test 10: Isolated Proxy config, Network Probe, Lang TimeGreeting & Modern Material Audit
    // -------------------------------------------------------------------------
    console.log('--- Test 10: Proxy routing config, network probe, EN/JA greetings & modern templates ---');
    const prevProxy = process.env.STEAM_PROXY_SERVER;
    const prevTimeout = process.env.STEAM_TIMEOUT_MS;
    process.env.STEAM_PROXY_SERVER = 'http://user1:secretpass@127.0.0.1:7890';
    process.env.STEAM_TIMEOUT_MS = '45000';
    try {
      const loadedCfg = loadConfig(path.join(tmpRoot, 'config', 'nonexistent.json'));
      assert.strictEqual(loadedCfg.PROXY_SERVER, 'http://user1:secretpass@127.0.0.1:7890');
      assert.strictEqual(loadedCfg.PROXY_BYPASS, '127.0.0.1,localhost,*.deepseek.com');
      assert.strictEqual(loadedCfg.STEAM_TIMEOUT_MS, 45000);
    } finally {
      if (prevProxy === undefined) delete process.env.STEAM_PROXY_SERVER;
      else process.env.STEAM_PROXY_SERVER = prevProxy;
      if (prevTimeout === undefined) delete process.env.STEAM_TIMEOUT_MS;
      else process.env.STEAM_TIMEOUT_MS = prevTimeout;
    }

    const proxyBm = new SteamBrowserManager(logger, {
      headless: true,
      proxyServer: 'http://user:pass123@127.0.0.1:7890',
      hostResolverRules: 'MAP steamcommunity.com 127.0.0.1'
    });
    const netOpts = proxyBm.getNetworkOptions();
    assert.ok(!netOpts.proxyServer.includes('pass123'), 'getNetworkOptions must mask proxy credentials');
    assert.strictEqual(netOpts.hostResolverRules, 'MAP steamcommunity.com 127.0.0.1');

    // Local CONNECT server probe test
    const connectServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    connectServer.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => connectServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = connectServer.address() as any;
      const proxyProbe = await SteamNetworkDiagnostics.probeProxyToSteam(`http://127.0.0.1:${addr.port}`);
      assert.strictEqual(proxyProbe.reachable, true, 'probeProxyToSteam must verify HTTP CONNECT tunnel');
    } finally {
      await new Promise<void>((resolve) => connectServer.close(() => resolve()));
    }

    // Config API masking & live browser network propagation
    let propagatedProxy = '';
    const proxyCfg: BotConfig = { ...baseConfig, PROXY_SERVER: 'http://127.0.0.1:7890', PROXY_PASSWORD: 'super-secret-proxy-pw' };
    const cfgRouter = new ApiRouter({
      db,
      config: proxyCfg,
      logger,
      scheduler: {
        browserManager: {
          updateNetworkOptions: (opts: any) => { propagatedProxy = opts.proxyServer || ''; }
        }
      } as any
    });
    const getCfgRes = await cfgRouter.handleRequest(new URL('http://127.0.0.1/api/config'), 'GET');
    assert.strictEqual(getCfgRes.data.config.PROXY_PASSWORD, '****', 'GET /api/config must mask PROXY_PASSWORD');

    await cfgRouter.handleRequest(new URL('http://127.0.0.1/api/config'), 'POST', {
      PROXY_SERVER: 'socks5://127.0.0.1:1080',
      PROXY_PASSWORD: '****'
    });
    assert.strictEqual(proxyCfg.PROXY_PASSWORD, 'super-secret-proxy-pw', 'Masked PROXY_PASSWORD must not overwrite real secret');
    assert.strictEqual(propagatedProxy, 'socks5://127.0.0.1:1080', 'POST /api/config must update browserManager network options');

    // Language-aware greetings
    const afternoonDate = new Date(2026, 8, 13, 15, 0, 0);
    const enGreeting = TimeGreeting.generate({ nickname: 'Alex', date: afternoonDate, language: 'en' });
    assert.ok(enGreeting.startsWith('Alex, ') && !/[\u4E00-\u9FFF]/.test(enGreeting), `EN greeting must be English, got: ${enGreeting}`);
    const jaGreeting = engine.getTimeGreetingReply('Miku', afternoonDate, 'steam_ja_1', 'ja');
    assert.ok(jaGreeting.includes('Mikuさん、') && !jaGreeting.includes('下午好'), `JA greeting must be Japanese, got: ${jaGreeting}`);

    // Modern visual library audit (0 outdated clichés)
    const modernVisDir = path.join(tmpRoot, 'modern-vis-check');
    const modernLib = new VisualReplyLibrary(modernVisDir);
    const modernItems = modernLib.getAllItems();
    assert.ok(modernItems.length >= 10, 'Modern seeded visual library must contain rich items across categories');
    for (const item of modernItems) {
      assert.ok(!/来踩|回踩|踩踩|脚印|暖贴|:cozyghost:/.test(item.content), `Outdated cliché found in seeded item ${item.id}: ${item.content}`);
    }
    console.log('  -> Test 10 Passed.');

    // -------------------------------------------------------------------------
    // Test 11: Auth/Dashboard consistency, TLS error classification & immediate proxy apply
    // -------------------------------------------------------------------------
    console.log('--- Test 11: Session split-brain guard, net/cert classification & immediate proxy restart ---');

    // 11a: CommentMonitor network failure leaves hasSessionCheckResult=false so scheduler stays waiting_for_login
    const failMonitorBm: any = {
      openEphemeralPage: async () => ({
        goto: async () => { throw new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID'); },
        close: async () => {}
      })
    };
    const netFailMonitor = new CommentMonitor(failMonitorBm, baseConfig.STEAM_PROFILE_URL, logger);
    const schedAuthGuard = new TaskScheduler(baseConfig, db, logger);
    schedAuthGuard.transitionSessionState('waiting_for_login');
    (schedAuthGuard as any).commentMonitor = netFailMonitor;
    await (schedAuthGuard as any).scanCommentsStep();
    assert.strictEqual(netFailMonitor.hasSessionCheckResult, false, 'Failed fetchComments must not mark session as checked');
    assert.strictEqual(schedAuthGuard.getSessionState(), 'waiting_for_login', 'Failed fetchComments must NEVER falsely flip Dashboard to authenticated');

    // 11b: checkLightweightSession must NOT accept stale steamLoginSecure cookie when g_steamID is false
    const staleCookiePage: any = {
      context: () => ({
        cookies: async () => [
          { name: 'steamLoginSecure', value: '76561198000000999%7C%7CstaleExpiredJwt123456' },
          { name: 'sessionid', value: 'sess_stale_1' }
        ]
      }),
      evaluate: async () => ({
        sessionId: 'sess_stale_1',
        steamId: null,
        accountPulldown: null,
        hasLoginCookieInDoc: true
      })
    };
    const staleLightCheck = await SteamSessionManager.checkLightweightSession(staleCookiePage);
    assert.strictEqual(staleLightCheck.valid, false, 'Stale cookie with g_steamID=false must not report valid=true');
    assert.strictEqual(staleLightCheck.reason, 'ANONYMOUS_SESSION_STALE_COOKIE_MISMATCH');

    // 11c: checkSessionHealth classifies network/cert errors as HEALTH_CHECK_UNAVAILABLE (not SESSION_INVALID)
    const certErrSm = new SteamSessionManager({
      getContext: async () => ({
        cookies: async () => [{ name: 'steamLoginSecure', value: '76561198000000999%7C%7Ctoken1234567890' }]
      }),
      openEphemeralPage: async () => ({
        goto: async () => { throw new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://steamcommunity.com/my'); },
        close: async () => {}
      })
    } as any, logger);
    const certHealth = await certErrSm.checkSessionHealth();
    assert.strictEqual(certHealth.valid, false);
    assert.strictEqual(certHealth.status, 'HEALTH_CHECK_UNAVAILABLE', 'TLS/network failure must map to HEALTH_CHECK_UNAVAILABLE');
    assert.strictEqual(certHealth.hasSteamLoginSecure, true, 'Unavailable health check must preserve detected cookie state');

    // 11d: POST /api/session/check synchronizes scheduler sessionState cleanly
    const syncSched = new TaskScheduler(baseConfig, db, logger);
    syncSched.transitionSessionState('waiting_for_login');
    (syncSched as any).sessionManager = {
      checkSessionHealth: async () => ({
        valid: true,
        status: 'SESSION_VALID',
        steamId64: '76561198000000999',
        accountName: 'SyncedUser',
        profileUrl: 'https://steamcommunity.com/profiles/76561198000000999',
        hasSessionIdCookie: true,
        hasSteamLoginSecure: true,
        redirectedToLogin: false,
        checkedAt: new Date().toISOString()
      })
    };
    const syncRouter = new ApiRouter({ db, config: { ...baseConfig }, logger, scheduler: syncSched });
    const recheckRes = await syncRouter.handleRequest(new URL('http://127.0.0.1/api/session/check'), 'POST');
    assert.strictEqual(recheckRes.status, 200);
    assert.strictEqual(syncSched.getSessionState(), 'resumed', 'POST /api/session/check must synchronize scheduler sessionState to resumed');

    // 11e: POST /api/config normalizes bare host:port proxy & restarts active browser immediately; POST /api/network/check tests live override
    const connectServer2 = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    connectServer2.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => connectServer2.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port2 = (connectServer2.address() as any).port;
      let contextResetCount = 0;
      const liveProxyCfg: BotConfig = { ...baseConfig, PROXY_SERVER: '' };
      const realBm = new SteamBrowserManager(logger, { headless: true });
      const origReset = realBm.resetContext.bind(realBm);
      (realBm as any).isContextActive = () => true;
      (realBm as any).resetContext = async () => { contextResetCount++; };

      const liveNetRouter = new ApiRouter({
        db,
        config: liveProxyCfg,
        logger,
        scheduler: { browserManager: realBm } as any
      });

      // Unsaved override test via POST /api/network/check (using bare host:port without http://)
      const unsavedProbeRes = await liveNetRouter.handleRequest(
        new URL('http://127.0.0.1/api/network/check'),
        'POST',
        { PROXY_SERVER: `127.0.0.1:${port2}` }
      );
      assert.strictEqual(unsavedProbeRes.status, 200);
      assert.strictEqual(unsavedProbeRes.data.report.steamProxy.reachable, true, 'POST /api/network/check must normalize and probe unsaved bare host:port proxy');

      // Save bare host:port proxy -> normalizes + restarts active browser context
      const saveProxyRes = await liveNetRouter.handleRequest(
        new URL('http://127.0.0.1/api/config'),
        'POST',
        { PROXY_SERVER: `127.0.0.1:${port2}` }
      );
      assert.strictEqual(saveProxyRes.status, 200);
      assert.strictEqual(liveProxyCfg.PROXY_SERVER, `http://127.0.0.1:${port2}`);
      assert.strictEqual(saveProxyRes.data.browserRestarted, true, 'Saving changed proxy while browser is active must restart context immediately');
      assert.strictEqual(contextResetCount, 1);
      void origReset;
    } finally {
      await new Promise<void>((resolve) => connectServer2.close(() => resolve()));
    }
    console.log('  -> Test 11 Passed.');

    // -------------------------------------------------------------------------
    // Test 12: Active-page protection, mid-goto recovery, coalesced reset, & tasks baseline info
    // -------------------------------------------------------------------------
    console.log('--- Test 12: Active page protection, mid-goto closed recovery & /api/tasks + /api/bot/scan-now ---');

    // 12a: cleanupStrayPages must protect active tracked pages while closing orphaned stray tabs
    const protectBm = new SteamBrowserManager(logger, { headless: true });
    let closedActiveCount = 0;
    let closedStrayCount = 0;
    const activePageMock: any = {
      isClosed: () => false,
      url: () => 'https://steamcommunity.com/my',
      once: () => {},
      close: async () => { closedActiveCount++; }
    };
    const strayPageMock: any = {
      isClosed: () => false,
      url: () => 'https://steamcommunity.com/stray-tab',
      close: async () => { closedStrayCount++; }
    };
    const blankPageMock: any = {
      isClosed: () => false,
      url: () => 'about:blank',
      close: async () => {}
    };
    (protectBm as any).browserContext = {
      pages: () => [blankPageMock, activePageMock, strayPageMock],
      newPage: async () => activePageMock,
      browser: () => ({ isConnected: () => true })
    };
    await protectBm.openEphemeralPage();
    assert.strictEqual(protectBm.hasActivePages(), true);
    await protectBm.cleanupStrayPages();
    assert.strictEqual(closedActiveCount, 0, 'cleanupStrayPages must NEVER close active tracked page');
    assert.strictEqual(closedStrayCount, 1, 'cleanupStrayPages must close untracked stray tab');

    // 12b: Coalesced resetContext
    let getCtxCount = 0;
    let closeCtxCount = 0;
    (protectBm as any).close = async () => { closeCtxCount++; await new Promise(r => setTimeout(r, 30)); };
    (protectBm as any).getContext = async () => { getCtxCount++; return {}; };
    await Promise.all([protectBm.resetContext(), protectBm.resetContext()]);
    assert.strictEqual(closeCtxCount, 1, 'Concurrent resetContext calls must coalesce into one reset');
    assert.strictEqual(getCtxCount, 1);

    // 12c: checkSessionHealth recovers once when page.goto throws Target page, context or browser has been closed
    let recoverCalls = 0;
    let openCalls = 0;
    const recoveringSm = new SteamSessionManager({
      isBrowserClosing: () => false,
      resetContext: async () => { recoverCalls++; },
      getContext: async () => ({
        cookies: async () => [
          { name: 'sessionid', value: 'sess_ok' },
          { name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtRecovery' }
        ]
      }),
      openEphemeralPage: async () => {
        openCalls++;
        if (openCalls === 1) {
          return {
            goto: async () => { throw new Error('page.goto: Target page, context or browser has been closed'); },
            close: async () => {}
          };
        }
        return {
          url: () => 'https://steamcommunity.com/id/recovered/',
          goto: async () => {},
          evaluate: async () => ({
            gSteamId: '76561198000000999',
            accountPulldown: 'RecoveredUser',
            isLoginButtonVisible: false,
            hasUserAvatar: true
          }),
          close: async () => {}
        };
      }
    } as any, logger);
    const recHealth = await recoveringSm.checkSessionHealth();
    assert.strictEqual(recoverCalls, 1, 'checkSessionHealth must attempt 1 resetContext recovery when goto hits closed target');
    assert.strictEqual(recHealth.valid, true, 'Recovered session check must succeed');
    assert.strictEqual(recHealth.status, 'SESSION_VALID');

    // 12d: CommentMonitor.fetchComments recovers once when goto hits closed target
    let monRecoverCalls = 0;
    let monOpenCalls = 0;
    const recMonitor = new CommentMonitor({
      isBrowserClosing: () => false,
      resetContext: async () => { monRecoverCalls++; },
      openEphemeralPage: async () => {
        monOpenCalls++;
        if (monOpenCalls === 1) {
          return {
            context: () => ({}),
            goto: async () => { throw new Error('page.goto: Target page, context or browser has been closed'); },
            close: async () => {}
          };
        }
        return {
          url: () => 'https://steamcommunity.com/profiles/76561198000000999/',
          context: () => ({
            cookies: async () => [{ name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtRecovery' }]
          }),
          goto: async () => {},
          waitForSelector: async () => null,
          $$eval: async () => [],
          evaluate: async (fn: any) => {
            const s = fn.toString();
            if (s.includes('g_steamID')) {
              return { sessionId: 'sess_ok', steamId: '76561198000000999', accountPulldown: 'RecoveredUser', hasLoginCookieInDoc: true };
            }
            return [];
          },
          waitForTimeout: async () => {},
          close: async () => {}
        };
      }
    } as any, baseConfig.STEAM_PROFILE_URL, logger);
    await recMonitor.fetchComments();
    assert.strictEqual(monRecoverCalls, 1, 'CommentMonitor must attempt 1 resetContext recovery on mid-goto closed target');
    assert.strictEqual(recMonitor.lastFetchComplete, true, 'Recovered fetchComments must complete cleanly');
    assert.strictEqual(recMonitor.hasSessionCheckResult, true);

    // 12e: /api/bot/scan-now + /api/tasks baseline summary + /api/session/check guard during active login
    let immediatePollCount = 0;
    let hijackedLoginCheck = 0;
    const tasksRouter = new ApiRouter({
      db,
      config: { ...baseConfig },
      logger,
      scheduler: {
        isInteractiveLoginActive: false,
        requestImmediatePoll: () => { immediatePollCount++; },
        getStatusSummary: () => ({ sessionState: 'resumed', lastPolledAt: '2026-11-22T07:00:00Z', lastError: null }),
        sessionManager: {
          getCachedHealthSnapshot: () => null,
          checkSessionHealth: async () => { hijackedLoginCheck++; return recHealth; }
        }
      } as any
    });
    const scanNowRes = await tasksRouter.handleRequest(new URL('http://127.0.0.1/api/bot/scan-now'), 'POST');
    assert.strictEqual(scanNowRes.status, 200);
    assert.strictEqual(immediatePollCount, 1, 'POST /api/bot/scan-now must trigger immediate scheduler poll');

    const tasksRes = await tasksRouter.handleRequest(new URL('http://127.0.0.1/api/tasks?status=all'), 'GET');
    assert.strictEqual(tasksRes.status, 200);
    assert.strictEqual(typeof tasksRes.data.totalCommentsCount, 'number', 'GET /api/tasks must include totalCommentsCount');

    const recentCmtRes = await tasksRouter.handleRequest(new URL('http://127.0.0.1/api/tasks?status=recent_comments'), 'GET');
    assert.strictEqual(recentCmtRes.status, 200);
    assert.ok(Array.isArray(recentCmtRes.data.tasks), 'GET /api/tasks?status=recent_comments must return array');

    const builtLogPresPath = path.resolve(__dirname, '../../dist/ui/logPresentation.js');
    assert.ok(fs.existsSync(builtLogPresPath), 'dist/ui/logPresentation.js must exist after build');
    const builtLogPres = fs.readFileSync(builtLogPresPath, 'utf8');
    assert.ok(
      !builtLogPres.includes('\nmodule.exports.') || builtLogPres.includes("typeof module !== 'undefined'"),
      'dist/ui/logPresentation.js must guard module.exports for browser compatibility'
    );

    (tasksRouter as any).ctx.scheduler.isInteractiveLoginActive = true;
    const guardedCheckRes = await tasksRouter.handleRequest(new URL('http://127.0.0.1/api/session/check'), 'POST');
    assert.strictEqual(guardedCheckRes.status, 200);
    assert.strictEqual(hijackedLoginCheck, 0, 'POST /api/session/check must not touch browser during interactive login');
    assert.strictEqual(guardedCheckRes.data.health.reason, 'INTERACTIVE_LOGIN_IN_PROGRESS');
    console.log('  -> Test 12 Passed.');

    // -------------------------------------------------------------------------
    // Test 13: CDN-timeout fast HTML fallback when steamcommunity.com committed but secondary CDN hangs
    // -------------------------------------------------------------------------
    console.log('--- Test 13: CDN-timeout fast HTML fallback in checkSessionHealth & CommentMonitor ---');
    const cdnBm = new SteamBrowserManager(logger, { headless: true });
    let cdnAttempt = 0;
    (cdnBm as any).getContext = async () => ({
      cookies: async () => [
        { name: 'sessionid', value: 'sess_cdn_ok' },
        { name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtCdnOk' }
      ]
    });
    (cdnBm as any).openEphemeralPage = async () => {
      cdnAttempt++;
      if (cdnAttempt === 1) {
        return {
          url: () => 'https://steamcommunity.com/id/cdnuser/',
          goto: async () => { throw new Error('page.goto: Timeout 35000ms exceeded'); },
          close: async () => {}
        };
      }
      return {
        url: () => 'https://steamcommunity.com/id/cdnuser/',
        goto: async () => {},
        evaluate: async () => ({
          gSteamId: '76561198000000999',
          accountPulldown: 'CdnUser',
          isLoginButtonVisible: false,
          hasUserAvatar: true
        }),
        close: async () => {}
      };
    };
    const cdnSm = new SteamSessionManager(cdnBm, logger);
    const cdnHealth = await cdnSm.checkSessionHealth();
    assert.strictEqual(cdnBm.isFastHtmlFallbackEnabled(), true, 'Timeout with committed Steam URL must activate fast HTML fallback');
    assert.strictEqual(cdnHealth.valid, true, 'Retry after activating fast HTML fallback must succeed');
    console.log('  -> Test 13 Passed.');

    console.log('\n[Suite 32] All Long-Run Stability & Recovery tests passed cleanly!');
  } finally {
    try { db.close(); } catch {}
    if (prevDataDir === undefined) {
      delete process.env.STEAM_AI_REPLYBOT_DATA_DIR;
    } else {
      process.env.STEAM_AI_REPLYBOT_DATA_DIR = prevDataDir;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

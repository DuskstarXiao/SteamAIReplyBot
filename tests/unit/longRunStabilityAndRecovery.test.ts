import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import * as zlib from 'zlib';
import { loadConfig } from '../../src/config/env';
import { TimeGreeting } from '../../src/reply/timeGreeting';
import { SteamNetworkDiagnostics } from '../../src/steam/networkDiagnostics';
import {
  SteamLocalAccelerator,
  classifySteamRoute,
  isSteamRegionSensitivePath,
  isUsablePublicIpv4,
  isUsablePublicIpv6,
  parseCustomIpList
} from '../../src/steam/localAccelerator';
import {
  ClashSubscriptionManager,
  maskSubscriptionUrl,
  parseSubscriptionUserinfo,
  validateSubscriptionContent
} from '../../src/steam/clashSubscriptionManager';
import { AppDatabase } from '../../src/db/database';
import { runMigrations } from '../../src/db/migrations';
import { CommentsRepository } from '../../src/db/repositories/comments';
import { ReplyTasksRepository } from '../../src/db/repositories/replyTasks';
import { MonitorStateRepository } from '../../src/db/repositories/monitorState';
import { Logger } from '../../src/utils/logger';
import { HealthMonitor } from '../../src/utils/health';
import { TemplateEngine } from '../../src/rules/templateEngine';
import { LocalClassifier } from '../../src/rules/classifier';
import { VisualExpressionDetector } from '../../src/rules/visualExpressionDetector';
import { VisualReplyLibrary } from '../../src/reply/visualLibrary';
import { SteamCommentTransport } from '../../src/steam/transport/steamCommentTransport';
import { SteamSendErrorClassifier } from '../../src/steam/transport/steamSendErrorClassifier';
import { SteamSendVerifier } from '../../src/steam/transport/steamSendVerifier';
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

    // -------------------------------------------------------------------------
    // Test 14: Foreign moderation comment must NOT trigger false MOD_PENDING,
    //          incoming STEAM_MODERATION_PENDING must re-check past cursor,
    //          and Steam emoticon art + evening greeting + long joke paragraph must classify accurately
    // -------------------------------------------------------------------------
    console.log('--- Test 14: Verifier foreign-mod guard, incoming moderation recheck & classifier accuracy ---');
    const verifier = new SteamSendVerifier('https://steamcommunity.com/id/mybot/', logger, '76561198000000999');
    const modNoticeZh = '此留言正在等待我们的自动内容检查系统分析。在我们证实其内容无害（例如并非试图窃取信息的钓鱼站点链接）之前，留言将暂时隐藏。';
    const foreignModPage = {
      $: async () => null,
      $$eval: async () => [
        {
          id: 'comment_567051865431324940',
          author: 'OtherUser',
          profileUrl: 'https://steamcommunity.com/profiles/76561198000000426',
          rawMini: '1706032698',
          dataTimestamp: null,
          text: modNoticeZh,
          fullText: `OtherUser ${modNoticeZh}`
        }
      ],
      $eval: async () => `Comments OtherUser ${modNoticeZh}`,
      evaluate: async () => `Page body ${modNoticeZh}`
    };
    const foreignModVerifyRes = await verifier.verifyCommentInPage(foreignModPage, {
      expectedText: '✨ +rep 感谢留言，祝游戏愉快～',
      botSteamId: '76561198000000999',
      botProfileUrl: 'https://steamcommunity.com/id/mybot/',
      postAttemptedAt: Date.now()
    });
    assert.strictEqual(
      foreignModVerifyRes,
      'NOT_FOUND',
      'Another user moderated comment must NEVER cause false MODERATION_PENDING for bot reply'
    );

    // 14b: Classifier & VisualExpressionDetector fixes
    const classifier = new LocalClassifier(new TemplateEngine());
    const eveRes = classifier.classify('晚上好~！', '76561198000000101');
    assert.strictEqual(eveRes.category, 'greeting', '"晚上好~！" must classify locally as greeting');
    assert.strictEqual(eveRes.replySource, 'LOCAL_RULE');

    const longJoke = '反差不是原罪，看着刺激的话一边兴奋一边羞耻，其实是你的真实需求得到了满足，你平时精致优雅，高冷矜持，但是家庭工作压力大，不被理解的时候难受吧';
    const longJokeRes = classifier.classify(longJoke, '76561198000000102');
    assert.strictEqual(longJokeRes.category, 'unknown', 'Long discussion paragraph containing "精致" must NOT be misclassified as compliment');
    assert.strictEqual(longJokeRes.replySource, 'DEEPSEEK');

    const shortComp = classifier.classify('主页好精致，超好看！', '76561198000000103');
    assert.strictEqual(shortComp.category, 'compliment', 'Explicit short profile compliment must still match compliment locally');

    const emoticonArt = '⠀⠀⠀⠀:abz1::nrhombuz::ncubez::abz4:\n⠀⠀⠀⠀:nrhombuz:\n⠀⠀⠀⠀:ncubez:\n:abz1::ncubez::nrhombuz:';
    const visEval = VisualExpressionDetector.detect(emoticonArt);
    assert.strictEqual(visEval.hasSignificantNaturalLanguage, false, 'Pure Steam :emoticon: art must not count emote names as English prose');
    const emoteRes = classifier.classify(emoticonArt, '76561198000000104');
    assert.strictEqual(emoteRes.category, 'steam_emoticon', 'Pure Steam :emoticon: art must classify locally as steam_emoticon');
    assert.strictEqual(emoteRes.replySource, 'LOCAL_RULE');

    // 14c: CommentMonitor retains explicitly tracked incoming STEAM_MODERATION_PENDING comments even at/past cursor
    const pendingModId = 'comment_mod_incoming_501';
    const newerId = 'comment_newer_502';
    const mockRecheckMonitor = new CommentMonitor(
      {
        openEphemeralPage: async () => ({
          url: () => 'https://steamcommunity.com/profiles/76561198000000999/',
          context: () => ({
            cookies: async () => [{ name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwt' }]
          }),
          goto: async () => {},
          waitForSelector: async () => null,
          $$eval: async () => [
            {
              commentId: newerId,
              commenterName: 'NewFriend',
              commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000502',
              commenterSteamId: '76561198000000502',
              content: 'hello',
              timestampStr: 'now'
            },
            {
              commentId: pendingModId,
              commenterName: 'MockVisitor',
              commenterProfileUrl: 'https://steamcommunity.com/id/target_user_01',
              commenterSteamId: '76561198000000751',
              content: emoticonArt,
              timestampStr: '1 hour ago'
            }
          ],
          evaluate: async (fn: any) => {
            if (fn.toString().includes('g_steamID')) {
              return { sessionId: 'sess_ok', steamId: '76561198000000999', accountPulldown: 'BotUser', hasLoginCookieInDoc: true };
            }
            return [];
          },
          close: async () => {}
        })
      } as any,
      baseConfig.STEAM_PROFILE_URL,
      logger
    );
    const recheckedComments = await mockRecheckMonitor.fetchComments(newerId, 500, {
      includeCommentIds: [pendingModId]
    });
    assert.strictEqual(recheckedComments.length, 1, 'Pending incoming moderation comment must be returned even after cursor advanced past it');
    assert.strictEqual(recheckedComments[0].commentId, pendingModId);
    console.log('  -> Test 14 Passed.');

    // -------------------------------------------------------------------------
    // Test 15: Matching UA generation, HTTP 406 DOM fallback & Logger key preservation
    // -------------------------------------------------------------------------
    console.log('--- Test 15: Browser UA consistency, HTTP 406 DOM fallback & Logger sanitizer ---');
    const edgeUa = SteamBrowserManager.resolveMatchingUserAgent('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
    assert.ok(edgeUa.includes('Edg/'), `Edge UA must include Edg/ brand to match Sec-CH-UA: ${edgeUa}`);
    assert.ok(!edgeUa.includes('HeadlessChrome'), `UA must never contain HeadlessChrome: ${edgeUa}`);
    const chromeUa = SteamBrowserManager.resolveMatchingUserAgent('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    assert.ok(chromeUa.includes('Chrome/') && !chromeUa.includes('Edg/'), `Chrome UA must use Chrome brand: ${chromeUa}`);

    // 15b: CommentSender attempts single DOM fallback when HTTP 406 is returned
    let domFilledText = '';
    let domClickedSubmit = false;
    let verifyCallsAfter406 = 0;
    const sender406Bm = {
      openEphemeralPage: async (opts?: any) => {
        assert.strictEqual(opts?.allowScripts, true, 'sendReplyViaHybrid must request allowScripts=true');
        return {
          url: () => 'https://steamcommunity.com/profiles/76561198000000516',
          goto: async () => {},
          $eval: async () => false,
          waitForSelector: async (sel: string) => {
            if (sel.includes('textarea')) {
              return {
                click: async () => {},
                fill: async (txt: string) => { domFilledText = txt; }
              };
            }
            if (sel.includes('submit')) {
              return {
                click: async () => { domClickedSubmit = true; }
              };
            }
            return null;
          },
          waitForTimeout: async () => {},
          evaluate: async (fn: any) => {
            const s = fn.toString();
            if (s.includes('g_steamID')) {
              return { sessionId: 'sess_406', steamId: '76561198000000999', accountPulldown: 'BotUser', hasLoginCookieInDoc: true };
            }
            return {
              httpStatus: 406,
              networkError: null,
              rawJson: { parseError: true, preview: 'Unknown Client' },
              rawResponseText: 'Unknown Client',
              sessionIdFound: true,
              responseHeaders: { server: 'test-edge' }
            };
          },
          close: async () => {}
        };
      }
    } as any;
    const sender406 = new CommentSender(sender406Bm, baseConfig.STEAM_PROFILE_URL, logger);
    (sender406 as any).verifier = {
      setBotSteamId: () => {},
      checkTargetDomRestricted: async () => false,
      verifyOnTargetProfile: async () => {
        verifyCallsAfter406++;
        return domClickedSubmit ? 'FOUND' : 'NOT_FOUND';
      }
    };
    const res406 = await sender406.sendReply(
      'https://steamcommunity.com/profiles/76561198000000516',
      '晚上好呀！',
      '76561198000000516'
    );
    assert.strictEqual(domFilledText, '晚上好呀！', 'HTTP 406 fallback must fill target textarea');
    assert.strictEqual(domClickedSubmit, true, 'HTTP 406 fallback must click submit');
    assert.strictEqual(verifyCallsAfter406, 1, 'HTTP 406 fallback must verify on target profile');
    assert.strictEqual(res406.status, 'SUCCESS', 'Verified DOM fallback after HTTP 406 must return SUCCESS');

    // 15c: Logger sanitizer must not corrupt JSON key name "PROXY_PASSWORD" while masking secret values
    const sanitizedKeys = (logger as any).sanitize('{"keys":["PROXY_USERNAME","PROXY_PASSWORD","BROWSER_HOST_RESOLVER_RULES"]}');
    assert.strictEqual(
      sanitizedKeys,
      '{"keys":["PROXY_USERNAME","PROXY_PASSWORD","BROWSER_HOST_RESOLVER_RULES"]}',
      'Logger sanitize must not corrupt PROXY_PASSWORD key name in arrays'
    );
    const sanitizedSecret = (logger as any).sanitize('{"PROXY_PASSWORD":"mySuperSecret123"}');
    assert.ok(!sanitizedSecret.includes('mySuperSecret123'), 'Logger sanitize must mask actual password value');
    assert.ok(sanitizedSecret.includes('***MASKED***'), 'Logger sanitize must insert mask marker');
    console.log('  -> Test 15 Passed.');

    // -------------------------------------------------------------------------
    // Test 16: Kestrel/WattToolkit HTTP 406 minimal-header fallback, explicit proxy rejection & fast-HTML verification
    // -------------------------------------------------------------------------
    console.log('--- Test 16: Kestrel HTTP 406 fallback, explicit proxy rejection & fast-HTML verification ---');

    // 16a: Prototype headers return HTTP 406 ("Kestrel, WattToolkit"), minimal_fetch succeeds -> SUCCESS
    let headerModesTried: string[] = [];
    const sender406MinBm = {
      isFastHtmlFallbackEnabled: () => false,
      enableFastHtmlFallback: () => {},
      openEphemeralPage: async () => ({
        url: () => 'https://steamcommunity.com/profiles/76561198000000516',
        goto: async () => {},
        $eval: async () => false,
        waitForSelector: async () => null,
        waitForTimeout: async () => {},
        evaluate: async (fn: any, arg?: any) => {
          const s = fn.toString();
          if (s.includes('g_steamID')) {
            return { sessionId: 'sess_min', steamId: '76561198000000999', accountPulldown: 'BotUser', hasLoginCookieInDoc: true };
          }
          const mode = arg?.reqHeaderMode || 'steam_prototype';
          headerModesTried.push(mode);
          if (mode === 'minimal_fetch') {
            return {
              httpStatus: 200,
              networkError: null,
              rawJson: { success: true, comments_html: '<div id="comment_999001">新周快乐~</div>' },
              rawResponseText: '{"success":true}',
              sessionIdFound: true,
              responseHeaders: { server: 'nginx, WattToolkit' }
            };
          }
          return {
            httpStatus: 406,
            networkError: null,
            rawJson: { parseError: true, preview: 'Unknown Client' },
            rawResponseText: 'Unknown Client',
            sessionIdFound: true,
            responseHeaders: { server: 'Kestrel, WattToolkit' }
          };
        },
        close: async () => {}
      })
    } as any;
    const sender406Min = new CommentSender(sender406MinBm, baseConfig.STEAM_PROFILE_URL, logger);
    (sender406Min as any).verifier = {
      setBotSteamId: () => {},
      checkTargetDomRestricted: async () => false,
      verifyOnTargetProfile: async () => 'FOUND'
    };
    const minFallbackRes = await sender406Min.sendReply(
      'https://steamcommunity.com/profiles/76561198000000516',
      '新周快乐～',
      '76561198000000516'
    );
    assert.deepStrictEqual(headerModesTried, ['steam_prototype', 'minimal_fetch'], 'Must retry once with minimal_fetch on HTTP 406');
    assert.strictEqual(minFallbackRes.status, 'SUCCESS', 'Successful minimal_fetch + verify must return SUCCESS');

    // 16b: Kestrel/WattToolkit returns HTTP 406 on both header modes & DOM unavailable -> CONFIRMED_NOT_SENT (NOT UNCERTAIN!)
    const sender406ProxyBm = {
      isFastHtmlFallbackEnabled: () => true,
      enableFastHtmlFallback: () => {},
      openEphemeralPage: async () => ({
        url: () => 'https://steamcommunity.com/profiles/76561198000000516',
        goto: async () => {},
        $eval: async () => false,
        waitForSelector: async () => null,
        waitForTimeout: async () => {},
        evaluate: async (fn: any) => {
          const s = fn.toString();
          if (s.includes('g_steamID')) {
            return { sessionId: 'sess_kestrel', steamId: '76561198000000999', accountPulldown: 'BotUser', hasLoginCookieInDoc: true };
          }
          if (s.includes('readyState')) {
            return { readyState: 'interactive', url: 'https://steamcommunity.com/profiles/76561198000000516', hasCommentArea: false, hasRestricted: false, hasCommentThreadsObj: false, bodyLen: 500 };
          }
          return {
            httpStatus: 406,
            networkError: null,
            rawJson: { parseError: true, preview: 'Unknown Client' },
            rawResponseText: 'Unknown Client',
            sessionIdFound: true,
            responseHeaders: { server: 'Kestrel, WattToolkit' }
          };
        },
        close: async () => {}
      })
    } as any;
    const sender406Proxy = new CommentSender(sender406ProxyBm, baseConfig.STEAM_PROFILE_URL, logger);
    (sender406Proxy as any).verifier = {
      setBotSteamId: () => {},
      checkTargetDomRestricted: async () => false,
      verifyOnTargetProfile: async () => 'NOT_FOUND'
    };
    const proxy406Res = await sender406Proxy.sendReply(
      'https://steamcommunity.com/profiles/76561198000000516',
      '新周快乐～这周也要顺顺利利',
      '76561198000000516'
    );
    assert.strictEqual(proxy406Res.status, 'FAILED_RETRYABLE', 'Kestrel proxy 406 must NOT trap in UNCERTAIN');
    assert.strictEqual(proxy406Res.confirmationStatus, 'CONFIRMED_NOT_SENT', 'Kestrel proxy 406 must classify as CONFIRMED_NOT_SENT');
    assert.strictEqual(proxy406Res.errorCode, 'PROXY_REJECTED_HTTP_406', 'Must expose explicit PROXY_REJECTED_HTTP_406 errorCode');
    assert.ok(proxy406Res.message && proxy406Res.message.includes('Kestrel, WattToolkit'), 'Error message must explicitly name Kestrel, WattToolkit');
    const lastTransDiag = sender406Proxy.getLastTransportDiagnostic();
    assert.ok(lastTransDiag && lastTransDiag.isProxyIntercepted406 === true, 'Transport diagnostic must flag isProxyIntercepted406');

    // 16c: SteamSendVerifier fast-HTML fallback on CDN timeout + normalized punctuation/emoticon matching
    let verifierFastEnabled = false;
    let verifierOpenedFastPage = false;
    const fastVerifyBm = {
      isFastHtmlFallbackEnabled: () => verifierFastEnabled,
      enableFastHtmlFallback: () => { verifierFastEnabled = true; },
      openEphemeralPage: async () => {
        verifierOpenedFastPage = true;
        return {
          url: () => 'https://steamcommunity.com/profiles/76561198000000516',
          goto: async () => {},
          waitForSelector: async () => {},
          $: async () => null,
          $$eval: async () => [
            {
              id: 'comment_888101',
              author: 'BotUser',
              profileUrl: 'https://steamcommunity.com/id/mybot/',
              rawMini: '76561198000000999',
              dataTimestamp: Math.floor(Date.now() / 1000),
              text: '新周快乐~这周也要顺顺利利 :abz1:',
              fullText: 'BotUser 新周快乐~这周也要顺顺利利 :abz1:'
            }
          ],
          close: async () => {}
        };
      }
    };
    const slowPrimaryPage = {
      url: () => 'https://steamcommunity.com/profiles/76561198000000516',
      waitForTimeout: async () => {},
      goto: async () => { throw new Error('page.goto: Timeout 20000ms exceeded'); }
    };
    const fastVerifier = new SteamSendVerifier('https://steamcommunity.com/id/mybot/', logger, '76561198000000999');
    const fastVerifyRes = await fastVerifier.verifyOnTargetProfile(
      slowPrimaryPage,
      'https://steamcommunity.com/profiles/76561198000000516',
      {
        expectedText: '新周快乐～这周也要顺顺利利 :abz1:',
        botSteamId: '76561198000000999',
        botProfileUrl: 'https://steamcommunity.com/id/mybot/',
        postAttemptedAt: Date.now()
      },
      undefined,
      fastVerifyBm
    );
    assert.strictEqual(verifierFastEnabled, true, 'CDN timeout during verifyOnTargetProfile must enable fastHtmlFallback');
    assert.strictEqual(verifierOpenedFastPage, true, 'Must retry verification on fast-HTML ephemeral page');
    assert.strictEqual(fastVerifyRes, 'FOUND', 'Normalized tilde + emoticon reply must be confirmed FOUND via fast HTML');
    const verifySnap = fastVerifier.getLastVerifyDiagnostic();
    assert.ok(verifySnap && verifySnap.usedFastHtmlFallback === true && verifySnap.commentsCount === 1, 'Verify diagnostic snapshot must be recorded');
    console.log('  -> Test 16 Passed.');

    // -------------------------------------------------------------------------
    // Test 17: Stale moderation expiry, UNCERTAIN RESTRICTED handling & upgraded diagnostics ZIP
    // -------------------------------------------------------------------------
    console.log('--- Test 17: Stale moderation expiry, UNCERTAIN RESTRICTED & upgraded diagnostics ZIP ---');

    // 17a: Stale (>6h) submitted_moderation_pending expires to failed after 3 clean NOT_FOUND checks
    const staleOriginIso = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
    commentsRepo.insert({
      steam_comment_id: 'comment_stale_mod_99',
      commenter_steam_id: '76561198000000888',
      commenter_name: 'StaleModUser',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000888',
      content: 'hello stale mod',
      status: 'submitted_moderation_pending',
      created_at: staleOriginIso,
      updated_at: staleOriginIso
    });
    replyTasksRepo.insert({
      task_id: 'task_stale_mod_99',
      steam_comment_id: 'comment_stale_mod_99',
      target_steam_id: '76561198000000888',
      target_profile_url: 'https://steamcommunity.com/profiles/76561198000000888',
      reply_text: 'Stale reply',
      status: 'submitted_moderation_pending',
      scheduled_at: staleOriginIso,
      started_at: staleOriginIso,
      attempt_count: 1,
      created_at: staleOriginIso
    });
    replyTasksRepo.updateStatus('task_stale_mod_99', 'submitted_moderation_pending', {
      uncertain_verify_count: 2,
      uncertain_last_checked_at: new Date(Date.now() - 20 * 60 * 1000).toISOString()
    });
    const modExpireScheduler = new TaskScheduler(baseConfig, db, logger);
    (modExpireScheduler as any).commentSender = {
      checkTargetProfileForExistingComment: async () => 'NOT_FOUND'
    };
    await modExpireScheduler.runModerationPendingRecoveryStep();
    const expiredModTask = replyTasksRepo.findByTaskId('task_stale_mod_99');
    assert.strictEqual(expiredModTask?.status, 'failed', 'Stale >=6h moderation task must expire to failed on 3rd clean NOT_FOUND');

    // 17b: UNCERTAIN recovery receiving RESTRICTED closes task cleanly without resending
    commentsRepo.insert({
      steam_comment_id: 'comment_unc_rest_100',
      commenter_steam_id: '76561198000000777',
      commenter_name: 'RestrictedUser',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000777',
      content: 'hello restricted',
      status: 'uncertain_send_state',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    replyTasksRepo.insert({
      task_id: 'task_unc_rest_100',
      steam_comment_id: 'comment_unc_rest_100',
      target_steam_id: '76561198000000777',
      target_profile_url: 'https://steamcommunity.com/profiles/76561198000000777',
      reply_text: 'Restricted reply',
      status: 'uncertain_send_state',
      scheduled_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      attempt_count: 1,
      created_at: new Date().toISOString()
    });
    replyTasksRepo.updateStatus('task_unc_rest_100', 'uncertain_send_state', {
      uncertain_last_checked_at: null
    });
    let receivedStartedAt: string | undefined;
    (modExpireScheduler as any).commentSender = {
      checkTargetProfileForExistingComment: async (_url: string, _text: string, opts: any) => {
        receivedStartedAt = opts?.startedAt;
        return 'RESTRICTED';
      }
    };
    await modExpireScheduler.runUncertainStateRecoveryStep();
    assert.ok(Boolean(receivedStartedAt), 'runUncertainStateRecoveryStep must pass startedAt into target profile check');
    const restrictedTask = replyTasksRepo.findByTaskId('task_unc_rest_100');
    assert.strictEqual(restrictedTask?.status, 'failed', 'RESTRICTED target profile must terminate UNCERTAIN task cleanly');

    // 17c: Upgraded diagnostics ZIP contains multi-day logs, logs-key-events.txt, recent-comments.json, network-probe.json & redacted config
    const yesterdayLogName = `${new Date(Date.now() - 86400000).toISOString().substring(0, 10)}.log`;
    fs.writeFileSync(
      path.join(tmpRoot, 'logs', yesterdayLogName),
      '[2026-11-22T12:00:00Z] [WARN] [SEND_TRANSIENT_ERROR] {"httpStatus":406}\n[2026-11-22T12:01:00Z] [INFO] [NEXT_POLL_SCHEDULED] {"delaySeconds":120}\n',
      'utf8'
    );
    const diagRouter = new ApiRouter({
      db,
      config: { ...baseConfig, PROXY_SERVER: 'http://alice:TopSecret99@127.0.0.1:7890', PROXY_PASSWORD: 'TopSecret99' },
      logger,
      scheduler: {
        getStatusSummary: () => ({ isRunning: true, lifecycleState: 'WAITING' }),
        browserManager: {
          getOpenPagesCount: () => 1,
          getChromiumMemoryMb: async () => 120,
          getContextAgeMs: () => 5000,
          getChromiumPid: () => null,
          isFastHtmlFallbackEnabled: () => true,
          getSelectedBrowserInfo: () => ({ browserName: 'Microsoft Edge', executablePath: 'msedge.exe' }),
          getNetworkOptions: () => ({ proxyServer: 'http://***@127.0.0.1:7890', proxyBypass: 'localhost', hasCredentials: true, hostResolverRules: '' })
        },
        healthMonitor: { checkHealth: () => ({ status: 'NORMAL' }) },
        commentSender: {
          getLastTransportDiagnostic: () => lastTransDiag,
          getLastVerifyDiagnostic: () => verifySnap
        },
        sessionManager: {
          getCachedHealthSnapshot: () => ({ valid: true, status: 'SESSION_VALID' })
        }
      } as any
    });
    const upgradedZip = await diagRouter.buildDiagnosticsZip();
    const upEntries = extractZipTextEntries(upgradedZip);
    assert.ok(upEntries['logs-key-events.txt'], 'Upgraded ZIP must include logs-key-events.txt');
    assert.ok(upEntries['logs-key-events.txt'].includes('SEND_TRANSIENT_ERROR'), 'logs-key-events.txt must retain SEND warnings from yesterday');
    assert.ok(!upEntries['logs-key-events.txt'].includes('NEXT_POLL_SCHEDULED'), 'logs-key-events.txt must filter out noisy idle poll lines');
    assert.ok(upEntries['logs-recent.txt'].includes(yesterdayLogName) && upEntries['logs-recent.txt'].includes(todayLogName), 'logs-recent.txt must include multi-day logs');
    assert.ok(upEntries['recent-comments.json'], 'Upgraded ZIP must include recent-comments.json');
    assert.ok(upEntries['network-probe.json'], 'Upgraded ZIP must include network-probe.json');
    const netProbeParsed = JSON.parse(upEntries['network-probe.json']);
    assert.strictEqual(netProbeParsed.lastTransportDiagnostic.isProxyIntercepted406, true, 'network-probe.json must embed lastTransportDiagnostic');
    assert.strictEqual(netProbeParsed.lastVerifyDiagnostic.result, 'FOUND', 'network-probe.json must embed lastVerifyDiagnostic');
    assert.ok(!upEntries['config-summary.json'].includes('TopSecret99'), 'config-summary.json must NEVER leak proxy password');
    assert.ok(upEntries['config-summary.json'].includes('http://***@127.0.0.1:7890'), 'config-summary.json must preserve masked PROXY_SERVER');
    console.log('  -> Test 17 Passed.');

    // -------------------------------------------------------------------------
    // Test 18: Built-in SteamLocalAccelerator (X.509 SAN + SPKI pin, empty-SNI MITM, failover, passthrough, API toggle)
    // -------------------------------------------------------------------------
    console.log('--- Test 18: Built-in SteamLocalAccelerator & one-click API toggle ---');

    // 18a: Domain routing & IP validation
    assert.strictEqual(classifySteamRoute('steamcommunity.com'), 'akamai');
    assert.strictEqual(classifySteamRoute('login.steampowered.com'), 'akamai');
    assert.strictEqual(classifySteamRoute('community.akamai.steamstatic.com'), 'akamai');
    assert.strictEqual(classifySteamRoute('steamuserimages-a.akamaihd.net'), 'akamai');
    assert.strictEqual(classifySteamRoute('community.fastly.steamstatic.com'), 'fastly');
    assert.strictEqual(classifySteamRoute('api.deepseek.com'), 'passthrough');
    assert.strictEqual(isUsablePublicIpv4('23.206.203.178'), true);
    assert.strictEqual(isUsablePublicIpv4('127.0.0.1'), false);
    assert.strictEqual(isUsablePublicIpv4('192.168.1.1'), false);
    assert.deepStrictEqual(parseCustomIpList('23.206.203.178, 127.0.0.1, invalid, 23.49.104.59'), [
      '23.206.203.178',
      '23.49.104.59'
    ]);

    // 18b: Pure Node.js ASN.1 X.509 v3 SAN certificate & SPKI SHA-256 hash
    const certGenAccel = new SteamLocalAccelerator(logger);
    const leafPem = certGenAccel.getLeafCertPem('steamcommunity.com');
    const parsedCert = new crypto.X509Certificate(leafPem);
    assert.ok(parsedCert.subject.includes('CN=steamcommunity.com'), 'Leaf cert CN must match hostname');
    assert.ok(parsedCert.subjectAltName && parsedCert.subjectAltName.includes('DNS:steamcommunity.com'), 'Leaf cert SAN must include hostname');
    const derivedSpki = crypto
      .createHash('sha256')
      .update(parsedCert.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64');
    assert.strictEqual(certGenAccel.getSpkiPin(), derivedSpki, 'getSpkiPin must match actual leaf cert SPKI SHA-256');

    // 18c: Live CONNECT MITM + empty-SNI forwarding + failover on 403 AkamaiGHost + no-retry on POST + TCP passthrough
    const mockUpstreamKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const mockUpstreamPrivPem = mockUpstreamKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const mockUpstreamPubSpki = mockUpstreamKeyPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    // Reuse accelerator's self-signed SAN builder via a tiny temporary instance or helper cert
    const upstreamCertHelper = new SteamLocalAccelerator(logger);
    const upstreamCertPem = upstreamCertHelper.getLeafCertPem('a248.e.akamai.net');
    const upstreamPrivPem = (upstreamCertHelper as any).leafPrivatePem as string;
    void mockUpstreamPrivPem;
    void mockUpstreamPubSpki;

    let badUpstreamHits = 0;
    let goodUpstreamHits = 0;
    let observedSniOnGood: string | undefined = 'UNSET';
    let observedPostBody = '';
    let observedHostHeader = '';

    const badAkamaiSrv = https.createServer({ key: upstreamPrivPem, cert: upstreamCertPem }, (req, res) => {
      badUpstreamHits++;
      res.writeHead(403, { Server: 'AkamaiGHost', 'Content-Type': 'text/plain' });
      res.end('Blocked by bad edge');
    });
    const goodAkamaiSrv = https.createServer({ key: upstreamPrivPem, cert: upstreamCertPem }, (req, res) => {
      goodUpstreamHits++;
      observedSniOnGood = (req.socket as tls.TLSSocket).servername;
      observedHostHeader = String(req.headers.host || '');
      let bodyStr = '';
      req.on('data', (c) => (bodyStr += c.toString('utf8')));
      req.on('end', () => {
        if (req.method === 'POST') observedPostBody = bodyStr;
        res.writeHead(200, { Server: 'nginx', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, body: bodyStr }));
      });
    });
    const passthroughTcpSrv = net.createServer((sock) => {
      sock.once('data', (buf) => {
        sock.end(Buffer.concat([Buffer.from('ECHO:'), buf]));
      });
    });

    await new Promise<void>((r) => badAkamaiSrv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => goodAkamaiSrv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => passthroughTcpSrv.listen(0, '127.0.0.1', r));
    const badPort = (badAkamaiSrv.address() as net.AddressInfo).port;
    const goodPort = (goodAkamaiSrv.address() as net.AddressInfo).port;
    const passPort = (passthroughTcpSrv.address() as net.AddressInfo).port;

    const testAccel = new SteamLocalAccelerator(logger, {
      testOverrides: {
        skipDohDiscovery: true,
        upstreamRejectUnauthorized: false,
        akamaiEndpoints: [
          { host: '127.0.0.1', port: badPort, latencyMs: 10, supportsStaticCdn: true },
          { host: '127.0.0.2', port: goodPort, latencyMs: 20, supportsStaticCdn: true }
        ]
      }
    });
    // Point second endpoint host to 127.0.0.1 (Windows loopback alias) after verifying distinct-host cooldown works:
    // Actually on Windows 127.0.0.2 also connects to 127.0.0.1 listener? No, listener is bound to 127.0.0.1 only!
    // Use IPv4 '127.0.0.1' on goodAkamaiSrv bound to '0.0.0.0' or test with distinct ports by patching excludeHosts?
    // Wait: let's bind goodAkamaiSrv to '127.0.0.2' if supported, OR simply re-listen goodAkamaiSrv on '127.0.0.2' with fallback!
    // Even simpler: testAccel picks endpoints by host; bind goodAkamaiSrv on '0.0.0.0' so 127.0.0.2 reaches it on Windows!
    await new Promise<void>((r) => goodAkamaiSrv.close(() => r()));
    await new Promise<void>((r) => goodAkamaiSrv.listen(0, '0.0.0.0', r));
    const goodPortAll = (goodAkamaiSrv.address() as net.AddressInfo).port;
    (testAccel as any).testOverrides.akamaiEndpoints = [
      { host: '127.0.0.1', port: badPort, latencyMs: 10, supportsStaticCdn: true },
      { host: '127.0.0.2', port: goodPortAll, latencyMs: 20, supportsStaticCdn: true }
    ];

    try {
      const startedStatus = await testAccel.start();
      assert.strictEqual(startedStatus.running, true);
      assert.ok(startedStatus.port && startedStatus.port > 0);

      // Helper to issue an HTTPS request through HTTP CONNECT to testAccel
      const sendThroughConnect = (method: string, reqPath: string, postBody?: string) =>
        new Promise<{ statusCode: number; serverHeader: string; body: string; leafSpki: string }>((resolve, reject) => {
          const connectReq = http.request({
            host: '127.0.0.1',
            port: startedStatus.port!,
            method: 'CONNECT',
            path: 'steamcommunity.com:443'
          });
          connectReq.on('connect', (res, sock) => {
            if (res.statusCode !== 200) {
              sock.destroy();
              return reject(new Error(`CONNECT failed: ${res.statusCode}`));
            }
            const tlsClient = tls.connect(
              {
                socket: sock,
                servername: 'steamcommunity.com',
                rejectUnauthorized: false
              },
              () => {
                const peerCert = tlsClient.getPeerCertificate(true);
                const spki = crypto
                  .createHash('sha256')
                  .update(new crypto.X509Certificate(peerCert.raw).publicKey.export({ type: 'spki', format: 'der' }))
                  .digest('base64');

                const lines = [
                  `${method} ${reqPath} HTTP/1.1`,
                  'Host: steamcommunity.com',
                  'Connection: close'
                ];
                if (postBody !== undefined) {
                  lines.push('Content-Type: application/x-www-form-urlencoded');
                  lines.push(`Content-Length: ${Buffer.byteLength(postBody)}`);
                }
                tlsClient.write(`${lines.join('\r\n')}\r\n\r\n${postBody || ''}`);
                let raw = '';
                tlsClient.on('data', (chunk) => (raw += chunk.toString('utf8')));
                tlsClient.on('end', () => {
                  const sep = raw.indexOf('\r\n\r\n');
                  const hdrBlock = sep >= 0 ? raw.slice(0, sep) : raw;
                  const bodyPart = sep >= 0 ? raw.slice(sep + 4) : '';
                  const statusMatch = hdrBlock.match(/^HTTP\/\d\.\d\s+(\d+)/);
                  const serverMatch = hdrBlock.match(/\r\nserver:\s*([^\r\n]+)/i);
                  resolve({
                    statusCode: statusMatch ? parseInt(statusMatch[1], 10) : 0,
                    serverHeader: serverMatch ? serverMatch[1].trim() : '',
                    body: bodyPart,
                    leafSpki: spki
                  });
                });
              }
            );
            tlsClient.on('error', reject);
          });
          connectReq.on('error', reject);
          connectReq.end();
        });

      // First GET hits badAkamaiSrv (403 AkamaiGHost) -> automatically fails over to goodAkamaiSrv (200 nginx)!
      const getResp = await sendThroughConnect('GET', '/id/testuser/');
      assert.strictEqual(getResp.statusCode, 200, 'GET must automatically failover past 403 AkamaiGHost to healthy endpoint');
      assert.strictEqual(getResp.serverHeader, 'nginx');
      assert.strictEqual(getResp.leafSpki, testAccel.getSpkiPin(), 'Presented MITM cert must match accelerator SPKI pin');
      assert.strictEqual(badUpstreamHits, 1, 'Bad primary endpoint should be hit once then cooled down');
      assert.strictEqual(goodUpstreamHits, 1, 'Healthy backup endpoint should serve failed-over GET');
      assert.ok(!observedSniOnGood, `Upstream Akamai TLS must send empty SNI, got: ${String(observedSniOnGood)}`);
      assert.strictEqual(observedHostHeader, 'steamcommunity.com', 'Host header must be preserved');

      // Second POST goes directly to goodAkamaiSrv (bad is cooled down) and forwards body intact
      const postResp = await sendThroughConnect('POST', '/comment/Profile/post/76561198000000999/-1/', 'comment=hello&sessionid=abc');
      assert.strictEqual(postResp.statusCode, 200, 'POST through accelerator must succeed cleanly');
      assert.strictEqual(observedPostBody, 'comment=hello&sessionid=abc', 'POST form body must reach upstream intact');
      assert.strictEqual(badUpstreamHits, 1, 'Cooled-down bad endpoint must NOT be hit on subsequent POST');

      // Transparent TCP passthrough for non-Steam host/port
      const passEcho = await new Promise<string>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: startedStatus.port!,
          method: 'CONNECT',
          path: `127.0.0.1:${passPort}`
        });
        req.on('connect', (res, sock) => {
          assert.strictEqual(res.statusCode, 200);
          sock.write('PING_DEEPSEEK');
          let out = '';
          sock.on('data', (c) => (out += c.toString('utf8')));
          sock.on('end', () => resolve(out));
          sock.on('error', reject);
        });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(passEcho, 'ECHO:PING_DEEPSEEK', 'Non-Steam CONNECT must pass through transparently without MITM');
    } finally {
      await testAccel.stop();
      await new Promise<void>((r) => badAkamaiSrv.close(() => r()));
      await new Promise<void>((r) => goodAkamaiSrv.close(() => r()));
      await new Promise<void>((r) => passthroughTcpSrv.close(() => r()));
    }

    // 18d: API toggle persists STEAM_ACCELERATOR_ENABLED, starts/stops localAccelerator, updates browserManager SPKI & proxy
    const isolatedCfgPath = path.join(tmpRoot, 'config', 'config.json');
    fs.mkdirSync(path.dirname(isolatedCfgPath), { recursive: true });
    fs.writeFileSync(isolatedCfgPath, JSON.stringify({ PROXY_SERVER: 'http://127.0.0.1:7890' }, null, 2), 'utf8');

    const toggleCfg: BotConfig = {
      ...baseConfig,
      PROXY_SERVER: 'http://127.0.0.1:7890',
      STEAM_ACCELERATOR_ENABLED: false
    };
    const toggleScheduler = new TaskScheduler(toggleCfg, db, logger);
    (toggleScheduler.localAccelerator as any).testOverrides = {
      skipDohDiscovery: true,
      akamaiEndpoints: [{ host: '23.206.203.178', port: 443, latencyMs: 120, supportsStaticCdn: true }]
    };
    const toggleRouter = new ApiRouter({ db, config: toggleCfg, logger, scheduler: toggleScheduler });
    try {
      const toggleOnRes = await toggleRouter.handleRequest(
        new URL('http://127.0.0.1/api/accelerator/toggle'),
        'POST',
        { enabled: true }
      );
      assert.strictEqual(toggleOnRes.status, 200);
      assert.strictEqual(toggleOnRes.data.enabled, true);
      assert.strictEqual(toggleScheduler.localAccelerator.isRunning(), true, 'Toggle ON must start localAccelerator');
      const netOptsOn = toggleScheduler.browserManager.getNetworkOptions();
      assert.strictEqual(netOptsOn.usingBuiltinAccelerator, true, 'BrowserManager must have SPKI pin active when accelerator is ON');
      assert.strictEqual(netOptsOn.proxyServer, toggleScheduler.localAccelerator.getProxyUrl(), 'BrowserManager proxy must point to localAccelerator');

      const persistedOn = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config', 'config.json'), 'utf8'));
      assert.strictEqual(persistedOn.STEAM_ACCELERATOR_ENABLED, true, 'Toggle ON must persist STEAM_ACCELERATOR_ENABLED=true');

      const statusRes = await toggleRouter.handleRequest(new URL('http://127.0.0.1/api/accelerator/status'), 'GET');
      assert.strictEqual(statusRes.status, 200);
      assert.strictEqual(statusRes.data.accelerator.running, true);

      const refreshRes = await toggleRouter.handleRequest(new URL('http://127.0.0.1/api/accelerator/refresh'), 'POST', {});
      assert.strictEqual(refreshRes.status, 200);
      assert.strictEqual(refreshRes.data.accelerator.activeAkamaiIp, '23.206.203.178');

      const toggleOffRes = await toggleRouter.handleRequest(
        new URL('http://127.0.0.1/api/accelerator/toggle'),
        'POST',
        { enabled: false }
      );
      assert.strictEqual(toggleOffRes.status, 200);
      assert.strictEqual(toggleOffRes.data.enabled, false);
      assert.strictEqual(toggleScheduler.localAccelerator.isRunning(), false, 'Toggle OFF must stop localAccelerator');
      const netOptsOff = toggleScheduler.browserManager.getNetworkOptions();
      assert.strictEqual(netOptsOff.usingBuiltinAccelerator, false, 'Toggle OFF must clear SPKI pin');
      assert.strictEqual(netOptsOff.proxyServer, 'http://127.0.0.1:7890', 'Toggle OFF must restore configured manual PROXY_SERVER');
    } finally {
      await toggleScheduler.localAccelerator.stop().catch(() => {});
    }
    console.log('  -> Test 18 Passed.');

    // -------------------------------------------------------------------------
    // Test 19: Dual-stack IPv6 priority routing, REGION_BLOCKED classification & slow-CDN timeout session recovery
    // -------------------------------------------------------------------------
    console.log('--- Test 19: IPv6 priority routing, REGION_BLOCKED & slow-CDN timeout recovery ---');

    // 19a: IPv6 validation, custom IP list dual-stack parsing & region-sensitive path detection
    assert.strictEqual(isUsablePublicIpv6('2600:1417:8400:2f::17ce:cbbc'), true);
    assert.strictEqual(isUsablePublicIpv6('[2600:1417:8400:2f::17ce:cbbc]'), true);
    assert.strictEqual(isUsablePublicIpv6('::1'), false);
    assert.strictEqual(isUsablePublicIpv6('fe80::1'), false);
    assert.strictEqual(isUsablePublicIpv6('fc00::1'), false);
    assert.strictEqual(isUsablePublicIpv6('23.206.203.178'), false);
    assert.deepStrictEqual(
      parseCustomIpList('23.206.203.178, [2600:1417:8400:2f::17ce:cbbc], ::1, fe80::1, 127.0.0.1'),
      ['23.206.203.178', '2600:1417:8400:2f::17ce:cbbc']
    );
    assert.strictEqual(isSteamRegionSensitivePath('/comment/Profile/post/76561198000000999/-1/'), true);
    assert.strictEqual(isSteamRegionSensitivePath('/app/730/discussions/0/12345/'), true);
    assert.strictEqual(isSteamRegionSensitivePath('/id/someone/'), false);

    // 19b: IPv6 priority routing for steamcommunity.com & /comment/Profile/post/
    let ipv6SupportedOnHost = true;
    const v6CertHelper = new SteamLocalAccelerator(logger);
    const v6CertPem = v6CertHelper.getLeafCertPem('a248.e.akamai.net');
    const v6PrivPem = (v6CertHelper as any).leafPrivatePem as string;
    let v4Hits = 0;
    let v6Hits = 0;
    let v6ObservedSni: string | undefined = 'UNSET';
    let v6ObservedBody = '';

    const mockV4Srv = https.createServer({ key: v6PrivPem, cert: v6CertPem }, (_req, res) => {
      v4Hits++;
      res.writeHead(200, { Server: 'nginx', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ route: 'ipv4' }));
    });
    const mockV6Srv = https.createServer({ key: v6PrivPem, cert: v6CertPem }, (req, res) => {
      v6Hits++;
      v6ObservedSni = (req.socket as tls.TLSSocket).servername;
      let b = '';
      req.on('data', (c) => (b += c.toString('utf8')));
      req.on('end', () => {
        if (req.method === 'POST') v6ObservedBody = b;
        res.writeHead(200, { Server: 'nginx', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ route: 'ipv6', success: true }));
      });
    });

    await new Promise<void>((r) => mockV4Srv.listen(0, '127.0.0.1', r));
    try {
      await new Promise<void>((resolve, reject) => {
        mockV6Srv.once('error', reject);
        mockV6Srv.listen(0, '::1', () => {
          mockV6Srv.removeListener('error', reject);
          resolve();
        });
      });
    } catch {
      ipv6SupportedOnHost = false;
    }

    if (ipv6SupportedOnHost) {
      const v4Port = (mockV4Srv.address() as net.AddressInfo).port;
      const v6Port = (mockV6Srv.address() as net.AddressInfo).port;
      const dualAccel = new SteamLocalAccelerator(logger, {
        testOverrides: {
          skipDohDiscovery: true,
          upstreamRejectUnauthorized: false,
          akamaiEndpoints: [{ host: '127.0.0.1', port: v4Port, family: 4, latencyMs: 15, supportsStaticCdn: true }],
          akamaiIpv6Endpoints: [{ host: '::1', port: v6Port, latencyMs: 12, supportsStaticCdn: true }]
        }
      });
      try {
        const st = await dualAccel.start();
        assert.strictEqual(st.ipv6Available, true, 'Status must report ipv6Available=true when IPv6 pool is healthy');
        assert.strictEqual(st.commentRouteMode, 'IPV6_DIRECT', 'Comment route mode must be IPV6_DIRECT');
        assert.strictEqual(st.activeAkamaiIpv6, '::1');
        assert.strictEqual(st.healthyAkamaiIpv6Count, 1);

        const probeSum = await dualAccel.probeThroughAccelerator(4000);
        assert.strictEqual(probeSum.reachable, true);
        assert.strictEqual(probeSum.ipv6Reachable, true, 'probeThroughAccelerator must confirm IPv6 reachability');
        assert.strictEqual(probeSum.commentRouteMode, 'IPV6_DIRECT');

        // Send POST /comment/Profile/post/... through CONNECT MITM -> must prefer IPv6 server!
        const v6PostBody = 'comment=hello_ipv6&sessionid=test123';
        const postOut = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
          const connectReq = http.request({
            host: '127.0.0.1',
            port: st.port!,
            method: 'CONNECT',
            path: 'steamcommunity.com:443'
          });
          connectReq.on('connect', (res, sock) => {
            if (res.statusCode !== 200) {
              sock.destroy();
              return reject(new Error(`CONNECT failed: ${res.statusCode}`));
            }
            const tlsClient = tls.connect(
              { socket: sock, servername: 'steamcommunity.com', rejectUnauthorized: false },
              () => {
                tlsClient.write(
                  `POST /comment/Profile/post/76561198000000999/-1/ HTTP/1.1\r\n` +
                    `Host: steamcommunity.com\r\n` +
                    `Content-Type: application/x-www-form-urlencoded\r\n` +
                    `Content-Length: ${Buffer.byteLength(v6PostBody)}\r\n` +
                    `Connection: close\r\n\r\n` +
                    v6PostBody
                );
                let raw = '';
                tlsClient.on('data', (c) => (raw += c.toString('utf8')));
                tlsClient.on('end', () => {
                  const sep = raw.indexOf('\r\n\r\n');
                  const hdr = sep >= 0 ? raw.slice(0, sep) : raw;
                  const body = sep >= 0 ? raw.slice(sep + 4) : '';
                  const m = hdr.match(/^HTTP\/\d\.\d\s+(\d+)/);
                  resolve({ statusCode: m ? parseInt(m[1], 10) : 0, body });
                });
              }
            );
            tlsClient.on('error', reject);
          });
          connectReq.on('error', reject);
          connectReq.end();
        });
        assert.strictEqual(postOut.statusCode, 200);
        assert.ok(postOut.body.includes('"route":"ipv6"'), 'Comment POST must route to IPv6 Akamai server when available');
        assert.strictEqual(v6ObservedBody, v6PostBody, 'IPv6 routed POST body must arrive intact');
        assert.ok(!v6ObservedSni, `IPv6 upstream TLS must send empty SNI, got: ${String(v6ObservedSni)}`);
        assert.ok(v6Hits >= 2, 'IPv6 server must handle both probe and comment POST');
        assert.strictEqual(v4Hits, 1, 'IPv4 server should only receive probe, not the IPv6-prioritized comment POST');
      } finally {
        await dualAccel.stop();
      }
    }
    await new Promise<void>((r) => mockV4Srv.close(() => r()));
    if (ipv6SupportedOnHost) {
      await new Promise<void>((r) => mockV6Srv.close(() => r()));
    }

    // 19c: REGION_BLOCKED classification in SteamSendErrorClassifier, CommentSender & TaskScheduler
    const regZh = SteamSendErrorClassifier.classify({
      httpStatus: 200,
      rawJson: { success: false, error: '讨论区在您的地区不可用。' },
      rawResponseText: '{"success":false,"error":"讨论区在您的地区不可用。"}',
      networkError: null,
      sessionIdFound: true
    });
    assert.strictEqual(regZh.status, 'REGION_BLOCKED', 'Chinese region block string must classify as REGION_BLOCKED');

    const regEn = SteamSendErrorClassifier.classify({
      httpStatus: 200,
      rawJson: { success: false, error: 'Discussions are not available in your region.' },
      rawResponseText: '{"success":false,"error":"Discussions are not available in your region."}',
      networkError: null,
      sessionIdFound: true
    });
    assert.strictEqual(regEn.status, 'REGION_BLOCKED', 'English region block string must classify as REGION_BLOCKED');

    const regPage = {
      url: () => 'https://steamcommunity.com/profiles/76561198000000516',
      context: () => ({
        cookies: async () => [
          { name: 'sessionid', value: 'sess_reg_ok' },
          { name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtReg' }
        ]
      }),
      goto: async () => {},
      evaluate: async () => ({
        sessionId: 'sess_reg_ok',
        steamId: '76561198000000999',
        accountPulldown: 'BotUser',
        hasLoginCookieInDoc: true
      }),
      close: async () => {}
    };
    const regSender = new CommentSender(
      {
        isFastHtmlFallbackEnabled: () => false,
        openEphemeralPage: async () => regPage
      } as any,
      'https://steamcommunity.com/profiles/76561198000000999',
      logger
    );
    (regSender as any).verifier = {
      setBotSteamId: () => {},
      checkTargetDomRestricted: async () => false
    };
    (regSender as any).transport = {
      postComment: async () => ({
        httpStatus: 200,
        rawJson: { success: false, error: '讨论区在您的地区不可用。' },
        rawResponseText: '{"success":false,"error":"讨论区在您的地区不可用。"}',
        networkError: null,
        sessionIdFound: true,
        responseHeaders: { server: 'nginx' }
      })
    };
    const regSendRes = await regSender.sendReply(
      'https://steamcommunity.com/profiles/76561198000000516',
      '谢谢留言呀~',
      '76561198000000516'
    );
    assert.strictEqual(regSendRes.status, 'FAILED');
    assert.strictEqual(regSendRes.confirmationStatus, 'CONFIRMED_NOT_SENT');
    assert.strictEqual(regSendRes.errorCode, 'REGION_BLOCKED');
    assert.ok(
      regSendRes.message && regSendRes.message.includes('STEAM_REGION_BLOCKED') && regSendRes.message.includes('IPv6'),
      'REGION_BLOCKED message must explain IPv6 / PROXY_SERVER remediation clearly'
    );

    // Verify TaskScheduler marks REGION_BLOCKED immediately as failed without UNCERTAIN loop or transportCircuitBreaker trip
    const regTaskId = `task_reg_${Date.now()}`;
    const regCmtId = `comment_reg_${Date.now()}`;
    const regScheduler = new TaskScheduler({ ...baseConfig, DRY_RUN: false }, db, logger);
    (regScheduler as any).isRunning = true;
    (regScheduler as any).sessionState = 'resumed';
    (regScheduler as any).commentSender = {
      sendReply: async () => regSendRes
    };
    const regNowIso = new Date().toISOString();
    commentsRepo.insert({
      steam_comment_id: regCmtId,
      commenter_name: 'RegUser',
      commenter_steam_id: '76561198000000516',
      commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000516',
      content: 'test region block',
      status: 'waiting',
      created_at: regNowIso,
      updated_at: regNowIso
    });
    replyTasksRepo.insert({
      task_id: regTaskId,
      steam_comment_id: regCmtId,
      target_profile_url: 'https://steamcommunity.com/profiles/76561198000000516',
      target_steam_id: '76561198000000516',
      reply_text: '谢谢留言呀~',
      scheduled_at: new Date(Date.now() - 5000).toISOString(),
      status: 'waiting',
      attempt_count: 0,
      created_at: regNowIso
    });
    const tbBefore = (regScheduler as any).transportCircuitBreaker.getState().consecutiveFailures;
    await (regScheduler as any).dispatchPendingRepliesStep();
    const regTaskAfter = db.getConnection().prepare('SELECT status, attempt_count FROM reply_tasks WHERE task_id = ?').get(regTaskId) as any;
    const regCmtAfter = db.getConnection().prepare('SELECT status, error_message FROM comments WHERE steam_comment_id = ?').get(regCmtId) as any;
    assert.strictEqual(regTaskAfter.status, 'failed', 'REGION_BLOCKED task must immediately become failed (never uncertain_send_state)');
    assert.strictEqual(regCmtAfter.status, 'failed');
    assert.ok(regCmtAfter.error_message && regCmtAfter.error_message.includes('STEAM_REGION_BLOCKED'));
    assert.strictEqual(
      (regScheduler as any).transportCircuitBreaker.getState().consecutiveFailures,
      tbBefore,
      'REGION_BLOCKED must NOT trip transportCircuitBreaker'
    );

    // 19d: SEND_GOTO_CDN_TIMEOUT_CONTINUE false SESSION_INVALID recovery via fast-HTML allowScripts=false reopen
    let timeoutOpenCalls = 0;
    const allowScriptsFlags: Array<boolean | undefined> = [];
    let fastHtmlEnabledCalls = 0;
    let stalledPageClosed = false;
    const timeoutRecoverySender = new CommentSender(
      {
        isFastHtmlFallbackEnabled: () => true,
        enableFastHtmlFallback: () => {
          fastHtmlEnabledCalls++;
        },
        openEphemeralPage: async (opts?: { allowScripts?: boolean }) => {
          timeoutOpenCalls++;
          allowScriptsFlags.push(opts?.allowScripts);
          if (timeoutOpenCalls === 1) {
            return {
              url: () => 'https://steamcommunity.com/profiles/76561198000000516',
              context: () => ({
                cookies: async () => [
                  { name: 'sessionid', value: 'sess_ok_timeout' },
                  { name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtTimeout' }
                ]
              }),
              goto: async () => {
                throw new Error('page.goto: Timeout 15000ms exceeded.');
              },
              // Inline g_steamID hadn't executed yet due to slow external CDN script
              evaluate: async () => ({
                sessionId: 'sess_ok_timeout',
                steamId: null,
                accountPulldown: null,
                hasLoginCookieInDoc: true
              }),
              close: async () => {
                stalledPageClosed = true;
              }
            };
          }
          return {
            url: () => 'https://steamcommunity.com/profiles/76561198000000516',
            context: () => ({
              cookies: async () => [
                { name: 'sessionid', value: 'sess_ok_timeout' },
                { name: 'steamLoginSecure', value: '76561198000000999%7C%7CvalidJwtTimeout' }
              ]
            }),
            goto: async () => {},
            evaluate: async () => ({
              sessionId: 'sess_ok_timeout',
              steamId: '76561198000000999',
              accountPulldown: 'RecoveredBot',
              hasLoginCookieInDoc: true
            }),
            close: async () => {}
          };
        }
      } as any,
      'https://steamcommunity.com/profiles/76561198000000999',
      logger
    );
    (timeoutRecoverySender as any).verifier = {
      setBotSteamId: () => {},
      checkTargetDomRestricted: async () => false,
      verifyCommentInPage: async () => 'FOUND'
    };
    (timeoutRecoverySender as any).transport = {
      postComment: async () => ({
        httpStatus: 200,
        rawJson: { success: true, comments_html: '<div id="comment_888999">ok</div>' },
        rawResponseText: '{"success":true}',
        networkError: null,
        sessionIdFound: true,
        responseHeaders: { server: 'nginx' }
      })
    };
    (timeoutRecoverySender as any).doVerifyOnTargetProfile = async () => 'FOUND';

    const recSendRes = await timeoutRecoverySender.sendReply(
      'https://steamcommunity.com/profiles/76561198000000516',
      '收到啦~',
      '76561198000000516'
    );
    assert.strictEqual(recSendRes.status, 'SUCCESS', 'Slow-CDN goto timeout with valid login cookie must recover and succeed (NOT false SESSION_INVALID)');
    assert.strictEqual(timeoutOpenCalls, 2, 'Must reopen page once with allowScripts: false');
    assert.deepStrictEqual(allowScriptsFlags, [true, false], '1st open uses allowScripts=true, recovery open uses allowScripts=false');
    assert.strictEqual(stalledPageClosed, true, 'Stalled timed-out page must be closed cleanly before reopening');
    assert.ok(fastHtmlEnabledCalls >= 1, 'Recovery must activate fastHtmlFallback');
    console.log('  -> Test 19 Passed.');

    // -------------------------------------------------------------------------
    // Test 20: Clash Subscription Manager (URL + Base64 import, Mihomo lifecycle, node switching, privacy masking)
    // -------------------------------------------------------------------------
    console.log('--- Test 20: Clash Subscription Manager & Mihomo Core Lifecycle ---');

    // 20a: URL masking, Subscription-Userinfo parser & format validator
    assert.strictEqual(
      maskSubscriptionUrl('https://sub.example.com/api/v1/subscribe?token=TopSecretSub999'),
      'https://sub.example.com/***'
    );
    const parsedUi = parseSubscriptionUserinfo('upload=1073741824; download=2147483648; total=10737418240; expire=1800000000');
    assert.ok(parsedUi && parsedUi.usedBytes === 3221225472 && parsedUi.usedPercent === 30 && parsedUi.expireTimestamp === 1800000000);

    assert.strictEqual(validateSubscriptionContent('<!DOCTYPE html><html><body>Login</body></html>').valid, false);
    assert.strictEqual(validateSubscriptionContent('proxy-providers:\n  a:\n    type: http').valid, false);
    assert.strictEqual(validateSubscriptionContent('proxies:\n  - name: JP').format, 'clash_yaml');
    const sampleRawUris = [
      'trojan://pass123@jp2.example.com:443#%F0%9F%87%AF%F0%9F%87%B5%20JP-Trojan',
      'vless://11111111-1111-1111-1111-111111111111@sg.example.com:443?security=tls&type=ws#%F0%9F%87%B8%F0%9F%87%AC%20SG-VLESS',
      'hysteria2://myauth@us.example.com:443?sni=us.example.com#%F0%9F%87%BA%F0%9F%87%B8%20US-HY2'
    ].join('\n');
    const sampleBase64 = Buffer.from(sampleRawUris, 'utf8').toString('base64');
    assert.strictEqual(validateSubscriptionContent(sampleBase64).format, 'base64_uri_list');
    assert.strictEqual(validateSubscriptionContent(sampleRawUris).format, 'uri_list');

    // 20b: Real Mihomo subscription import via local HTTP server + API routes + diagnostics privacy audit
    const sampleClashYaml = [
      'port: 7890',
      'mode: rule',
      'proxies:',
      '  - { name: "剩余流量：180GB", type: ss, server: 1.2.3.4, port: 443, cipher: aes-128-gcm, password: abc }',
      '  - { name: "🇯🇵 日本 01", type: trojan, server: jp.example.com, port: 443, password: pass }',
      '  - { name: "🇭🇰 香港 02", type: vless, server: hk.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, network: tcp }',
      'rules:',
      '  - MATCH,DIRECT'
    ].join('\n');

    let observedUa = '';
    const mockSubSrv = http.createServer((req, res) => {
      observedUa = String(req.headers['user-agent'] || '');
      res.writeHead(200, {
        'Content-Type': 'text/yaml; charset=utf-8',
        'Subscription-Userinfo': 'upload=1073741824; download=2147483648; total=10737418240; expire=1800000000'
      });
      res.end(sampleClashYaml);
    });
    await new Promise<void>((r) => mockSubSrv.listen(0, '127.0.0.1', r));
    const subSrvPort = (mockSubSrv.address() as net.AddressInfo).port;
    const secretSubUrl = `http://127.0.0.1:${subSrvPort}/api/v1/subscribe?token=SuperSecretClashToken777`;

    const clashCfg: BotConfig = {
      ...baseConfig,
      PROXY_SERVER: 'http://127.0.0.1:7899',
      STEAM_ACCELERATOR_ENABLED: false,
      CLASH_SUB_ENABLED: false,
      CLASH_SUB_URL: ''
    };
    const clashScheduler = new TaskScheduler(clashCfg, db, logger);
    clashScheduler.clashSubscriptionManager = new ClashSubscriptionManager(logger, {
      storageDir: path.join(tmpRoot, 'clash-sub-test'),
      skipInitialDelayTest: true
    });
    const clashRouter = new ApiRouter({ db, config: clashCfg, logger, scheduler: clashScheduler });

    try {
      assert.strictEqual(clashScheduler.clashSubscriptionManager.isBinaryAvailable(), true, 'Bundled mihomo.exe must be available');

      // Import from Clash URL
      const impRes = await clashRouter.handleRequest(
        new URL('http://127.0.0.1/api/clash/import'),
        'POST',
        { url: secretSubUrl, enable: true }
      );
      assert.strictEqual(impRes.status, 200, `Import must succeed, got: ${JSON.stringify(impRes.data)}`);
      assert.strictEqual(impRes.data.success, true);
      assert.strictEqual(impRes.data.clashSubscription.running, true);
      assert.strictEqual(impRes.data.clashSubscription.nodeCount, 3, 'Must parse all 3 YAML proxies');
      assert.strictEqual(impRes.data.clashSubscription.autoNodeCount, 2, 'Info entry "剩余流量：180GB" must be excluded from STEAM_AUTO');
      assert.strictEqual(impRes.data.clashSubscription.userinfo.usedPercent, 30);
      assert.ok(observedUa.toLowerCase().includes('clash'), `Subscription fetch must send Clash User-Agent, got: ${observedUa}`);

      const clashNetOpts = clashScheduler.browserManager.getNetworkOptions();
      assert.strictEqual(clashNetOpts.proxyServer, clashScheduler.clashSubscriptionManager.getProxyUrl(), 'BrowserManager must route through Mihomo loopback mixed-port');
      assert.strictEqual(clashNetOpts.usingBuiltinAccelerator, false, 'Clash mode must NOT use SPKI MITM pin');

      // Privacy check: GET /api/config & Diagnostics ZIP must NEVER leak subscription token
      const cfgGetRes = await clashRouter.handleRequest(new URL('http://127.0.0.1/api/config'), 'GET');
      assert.ok(!JSON.stringify(cfgGetRes.data).includes('SuperSecretClashToken777'), 'GET /api/config must mask CLASH_SUB_URL');
      const clashDiagZip = await clashRouter.buildDiagnosticsZip();
      const clashDiagEntries = extractZipTextEntries(clashDiagZip);
      assert.ok(!clashDiagEntries['config-summary.json'].includes('SuperSecretClashToken777'), 'Diagnostics config-summary.json must NEVER leak subscription URL token');
      assert.ok(!clashDiagEntries['network-probe.json'].includes('SuperSecretClashToken777'), 'Diagnostics network-probe.json must NEVER leak subscription URL token');

      // Live node selection via REST API
      const selRes = await clashRouter.handleRequest(
        new URL('http://127.0.0.1/api/clash/select'),
        'POST',
        { node: '🇭🇰 香港 02' }
      );
      assert.strictEqual(selRes.status, 200);
      assert.strictEqual(selRes.data.clashSubscription.selectedNode, '🇭🇰 香港 02');
      assert.strictEqual(selRes.data.clashSubscription.effectiveNode, '🇭🇰 香港 02');

      // Import Base64 URI list raw content
      const b64Res = await clashRouter.handleRequest(
        new URL('http://127.0.0.1/api/clash/import'),
        'POST',
        { rawContent: sampleBase64, enable: true }
      );
      assert.strictEqual(b64Res.status, 200);
      assert.strictEqual(b64Res.data.clashSubscription.running, true);
      assert.strictEqual(b64Res.data.clashSubscription.nodeCount, 3, 'Base64 URI list must parse all 3 nodes (trojan/vless/hy2)');

      // Toggle OFF -> stops Mihomo & restores manual PROXY_SERVER
      const offRes = await clashRouter.handleRequest(
        new URL('http://127.0.0.1/api/clash/toggle'),
        'POST',
        { enabled: false }
      );
      assert.strictEqual(offRes.status, 200);
      assert.strictEqual(clashScheduler.clashSubscriptionManager.isRunning(), false, 'Toggle OFF must terminate Mihomo cleanly');
      assert.strictEqual(clashScheduler.browserManager.getNetworkOptions().proxyServer, 'http://127.0.0.1:7899', 'Toggle OFF must restore configured PROXY_SERVER');
    } finally {
      await clashScheduler.clashSubscriptionManager.stop().catch(() => {});
      await new Promise<void>((r) => mockSubSrv.close(() => r()));
    }
    console.log('  -> Test 20 Passed.');

    // -------------------------------------------------------------------------
    // Test 21: Empty/Broken DOM Verify Guard & Official /comment/Profile/render/ API Verification
    // -------------------------------------------------------------------------
    console.log('--- Test 21: Empty-DOM VERIFY_FAILED guard & /comment/Profile/render/ API verification ---');

    // 21a: Broken profile HTML (commentsCount=0 & no comment container) MUST return VERIFY_FAILED (never NOT_FOUND)
    const brokenDomVerifier = new SteamSendVerifier('https://steamcommunity.com/id/mybot/', logger, '76561198000000999');
    const brokenDomPage = {
      url: () => 'https://steamcommunity.com/id/target_user_01/?_v=123',
      $: async () => null,
      $$eval: async () => [],
      $eval: async () => '',
      evaluate: async (fn: any) => {
        const s = fn.toString();
        if (s.includes('isDomProbe')) {
          return {
            isDomProbe: true,
            pageTitle: 'Steam Community :: Error',
            hasCommentContainer: false,
            totalCountHint: 0,
            isRestricted: false,
            bodyPreview: 'Sorry! An error was encountered while processing your request.'
          };
        }
        return '';
      }
    };
    const brokenRes = await brokenDomVerifier.verifyCommentInPage(brokenDomPage, {
      expectedText: 'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
      parsedCommentId: 'comment_574933513435910493',
      targetProfileUrl: 'https://steamcommunity.com/id/target_user_01'
    });
    assert.strictEqual(
      brokenRes,
      'VERIFY_FAILED',
      'Broken profile HTML without comment container MUST return VERIFY_FAILED (never NOT_FOUND) to prevent duplicate resends'
    );
    const brokenDiag = brokenDomVerifier.getLastVerifyDiagnostic();
    assert.strictEqual(brokenDiag?.hasCommentContainer, false);
    assert.ok(brokenDiag?.pageTitle?.includes('Error'));

    // 21b: verifyOnTargetProfile confirms FOUND via /comment/Profile/render/ even if HTML reload would fail
    let gotoCalledWhenApiFound = 0;
    const renderApiPage = {
      url: () => 'https://steamcommunity.com/id/target_user_01',
      waitForTimeout: async () => {},
      goto: async () => {
        gotoCalledWhenApiFound++;
        throw new Error('Should not need HTML reload when render API already confirmed FOUND');
      },
      evaluate: async (_fn: any, arg: any) => {
        if (arg && arg.steamId === '76561198000000751') {
          return {
            isRenderApiResult: true,
            ok: true,
            httpStatus: 200,
            totalCount: 13899,
            comments: [
              {
                id: 'comment_574933513435910493',
                author: 'BotUser',
                profileUrl: 'https://steamcommunity.com/id/mybot/',
                rawMini: '76561198000000999',
                dataTimestamp: Math.floor(Date.now() / 1000),
                text: 'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
                fullText: 'BotUser ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～'
              }
            ]
          };
        }
        return null;
      }
    };
    const apiVerifyRes = await brokenDomVerifier.verifyOnTargetProfile(renderApiPage, 'https://steamcommunity.com/id/target_user_01', {
      expectedText: 'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
      parsedCommentId: 'comment_574933513435910493',
      targetSteamId: '76561198000000751',
      botSteamId: '76561198000000999',
      botProfileUrl: 'https://steamcommunity.com/id/mybot/',
      postAttemptedAt: Date.now()
    });
    assert.strictEqual(apiVerifyRes, 'FOUND', 'Official /comment/Profile/render/ API must confirm posted comment immediately');
    assert.strictEqual(gotoCalledWhenApiFound, 0, 'Must short-circuit without slow 85KB HTML reload once render API confirms FOUND');
    assert.strictEqual(brokenDomVerifier.getLastVerifyDiagnostic()?.viaRenderApi, true);

    // 21c: checkTargetProfileForExistingComment uses render API fallback when profile HTML renders 0 comments
    const existingCheckSender = new CommentSender(
      {
        openEphemeralPage: async () => ({
          url: () => 'https://steamcommunity.com/id/target_user_01/',
          goto: async () => {},
          waitForSelector: async () => null,
          $: async () => null,
          $$eval: async () => [],
          $eval: async () => '',
          evaluate: async (fn: any, arg: any) => {
            if (arg && arg.steamId === '76561198000000751') {
              return {
                isRenderApiResult: true,
                ok: true,
                httpStatus: 200,
                totalCount: 13899,
                comments: [
                  {
                    id: 'comment_574933513435910493',
                    author: 'BotUser',
                    profileUrl: 'https://steamcommunity.com/id/mybot/',
                    rawMini: '76561198000000999',
                    dataTimestamp: Math.floor(Date.now() / 1000),
                    text: 'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
                    fullText: 'BotUser ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～'
                  }
                ]
              };
            }
            const s = fn.toString();
            if (s.includes('isDomProbe')) {
              return { isDomProbe: true, pageTitle: 'Empty', hasCommentContainer: false, totalCountHint: 0, isRestricted: false, bodyPreview: '' };
            }
            return '';
          },
          close: async () => {}
        })
      } as any,
      'https://steamcommunity.com/id/mybot/',
      logger
    );
    const existingRes = await existingCheckSender.checkTargetProfileForExistingComment(
      'https://steamcommunity.com/id/target_user_01',
      'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
      { targetSteamId: '76561198000000751', ourSteamId: '76561198000000999', postAttemptedAt: Date.now() }
    );
    assert.strictEqual(existingRes, 'FOUND', 'Existing comment check must recover via /comment/Profile/render/ when HTML has 0 comments');
    console.log('  -> Test 21 Passed.');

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

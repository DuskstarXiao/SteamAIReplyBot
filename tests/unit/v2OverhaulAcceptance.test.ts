const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

async function runV2OverhaulAcceptanceTests() {
  console.log('--- Running V2.0 Major Overhaul Acceptance Tests (Suite 33) ---');

  const { WebServer } = require('../../dist/server/webServer');
  const { AppDatabase } = require('../../dist/db/database');
  const { runMigrations } = require('../../dist/db/migrations');
  const { Logger } = require('../../dist/utils/logger');
  const { DEFAULT_CONFIG } = require('../../dist/config/schema');
  const { SteamAuthStore, decodeSteamJwtExp, parseSteamWebCookies } = require('../../dist/steam/steamAuthStore');
  const { SteamHttpClient, parseSteamCommentsHtml } = require('../../dist/steam/steamHttpClient');
  const { SteamSessionManager } = require('../../dist/steam/session');
  const { CommentMonitor } = require('../../dist/steam/commentMonitor');
  const { CommentSender } = require('../../dist/steam/commentSender');
  const { DeepSeekClient } = require('../../dist/ai/deepseek');
  const { AiLearner } = require('../../dist/ai/learner');
  const { LocalClassifier } = require('../../dist/rules/classifier');
  const { SpamFilter } = require('../../dist/rules/spamFilter');
  const { VisualReplyLibrary } = require('../../dist/reply/visualLibrary');
  const { ReplyStrategyEngine } = require('../../dist/reply/replyStrategy');
  const { NicknameResolver } = require('../../dist/reply/nicknameResolver');
  const { NicknameMemoryRepository } = require('../../dist/db/repositories/nicknameMemory');
  const { HolidayEngine } = require('../../dist/scheduler/holidayEngine');
  const { HolidayRepository } = require('../../dist/db/repositories/holiday');
  const { InteractionUsersRepository } = require('../../dist/db/repositories/interactionUsers');
  const { CommentsRepository } = require('../../dist/db/repositories/comments');
  const { ReplyTasksRepository } = require('../../dist/db/repositories/replyTasks');
  const { TaskScheduler } = require('../../dist/scheduler/taskScheduler');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-v2-test-'));
  const prevDataDir = process.env.STEAM_AI_REPLYBOT_DATA_DIR;
  const prevBotRoot = process.env.STEAM_BOT_ROOT;
  process.env.STEAM_AI_REPLYBOT_DATA_DIR = tmpRoot;
  process.env.STEAM_BOT_ROOT = tmpRoot;
  const dbPath = path.join(tmpRoot, 'v2.db');
  const db = new AppDatabase(dbPath);
  runMigrations(db);
  const logger = new Logger();

  try {
    // -------------------------------------------------------------------------
    // Test 1: WebServer Security (Host check, CSRF Origin check, Security Headers, No Wildcard CORS)
    // -------------------------------------------------------------------------
    console.log('--- Test 1: WebServer DNS rebinding, CSRF Origin & security headers ---');
    const cfg: any = {
      ...DEFAULT_CONFIG,
      STEAM_PROFILE_URL: 'https://steamcommunity.com/profiles/76561198000000100/',
      DEEPSEEK_API_KEY: 'sk-v2secret1234567890abcdef',
      PROXY_PASSWORD: 'v2-proxy-password'
    };
    const webServer = new WebServer({ db, config: cfg, logger });
    const port = await webServer.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1a. Security headers & no wildcard CORS
      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.strictEqual(statusRes.status, 200);
      assert.strictEqual(statusRes.headers.get('access-control-allow-origin'), null, 'Must NOT return wildcard CORS header');
      assert.strictEqual(statusRes.headers.get('x-frame-options'), 'DENY');
      assert.strictEqual(statusRes.headers.get('x-content-type-options'), 'nosniff');
      assert.ok((statusRes.headers.get('content-security-policy') || '').includes("default-src 'self'"));

      // 1b. Cross-origin POST blocked (CSRF)
      const csrfRes = await fetch(`${baseUrl}/api/bot/pause`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com' }
      });
      assert.strictEqual(csrfRes.status, 403, 'Cross-origin POST must be rejected with 403');

      // 1c. DNS rebinding Host header blocked via raw http.request
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/status',
            method: 'GET',
            headers: { Host: 'evil-rebind.example.com:3000' }
          },
          (res) => {
            res.resume();
            resolve(res.statusCode || 0);
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(rebindStatus, 403, 'Non-loopback Host header must be rejected with 403');

      // -----------------------------------------------------------------------
      // Test 2: POST /api/config masks secrets & validates bounds; visual traversal blocked
      // -----------------------------------------------------------------------
      console.log('--- Test 2: POST /api/config secret masking, validation & path traversal guard ---');
      const badCfgRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CHECK_INTERVAL_MIN_SECONDS: 500, CHECK_INTERVAL_MAX_SECONDS: 100 })
      });
      assert.strictEqual(badCfgRes.status, 400, 'Inverted min/max interval must return 400');

      const badUrlRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ STEAM_PROFILE_URL: 'javascript:alert(1)' })
      });
      assert.strictEqual(badUrlRes.status, 400, 'Non-Steam profile URL must return 400');

      const okCfgRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ TRANSPORT_MODE: 'http', TIMEZONE: 'Asia/Shanghai' })
      });
      assert.strictEqual(okCfgRes.status, 200);
      const okCfgJson = await okCfgRes.json();
      assert.ok(okCfgJson.updatedConfig.DEEPSEEK_API_KEY.includes('****'), 'POST /api/config response must mask DEEPSEEK_API_KEY');
      assert.ok(!JSON.stringify(okCfgJson).includes('v2secret1234567890'), 'Plaintext API key must never leak in POST response');
      assert.strictEqual(okCfgJson.updatedConfig.PROXY_PASSWORD, '****', 'POST /api/config response must mask PROXY_PASSWORD');

      // Visual reply path traversal rejected
      const badVisRes = await fetch(`${baseUrl}/api/visual-replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '../escape', type: 'custom', content: 'test' })
      });
      assert.strictEqual(badVisRes.status, 400, 'Path traversal item id must be rejected');

      // -----------------------------------------------------------------------
      // Test 7 (via live server): Operational task controls + Blacklist/Favorites + Phrases API
      // -----------------------------------------------------------------------
      console.log('--- Test 3: V2.0 Task Controls, Blacklist/Favorites & Phrases REST API ---');
      const commentsRepo = new CommentsRepository(db);
      const tasksRepo = new ReplyTasksRepository(db);
      const nowIso = new Date().toISOString();
      commentsRepo.insert({
        steam_comment_id: 'cmt_v2_ctrl_1',
        commenter_steam_id: '76561198000000555',
        commenter_name: 'CtrlTester',
        commenter_profile_url: 'https://steamcommunity.com/profiles/76561198000000555/',
        content: 'nice profile!',
        status: 'failed',
        created_at: nowIso,
        updated_at: nowIso
      });
      tasksRepo.insert({
        task_id: 'task_v2_ctrl_1',
        steam_comment_id: 'cmt_v2_ctrl_1',
        target_steam_id: '76561198000000555',
        target_profile_url: 'https://steamcommunity.com/profiles/76561198000000555/',
        reply_text: 'Original reply text',
        status: 'failed',
        scheduled_at: nowIso,
        attempt_count: 2,
        created_at: nowIso
      });

      const editRes = await fetch(`${baseUrl}/api/tasks/task_v2_ctrl_1/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ replyText: 'Edited friendly reply +rep!' })
      });
      assert.strictEqual(editRes.status, 200);
      assert.strictEqual(tasksRepo.findByTaskId('task_v2_ctrl_1')?.reply_text, 'Edited friendly reply +rep!');

      const retryRes = await fetch(`${baseUrl}/api/tasks/task_v2_ctrl_1/retry`, { method: 'POST' });
      assert.strictEqual(retryRes.status, 200);
      assert.strictEqual(tasksRepo.findByTaskId('task_v2_ctrl_1')?.status, 'waiting');
      assert.strictEqual(tasksRepo.findByTaskId('task_v2_ctrl_1')?.attempt_count, 0);

      const markRes = await fetch(`${baseUrl}/api/tasks/task_v2_ctrl_1/mark-replied`, { method: 'POST' });
      assert.strictEqual(markRes.status, 200);
      assert.strictEqual(tasksRepo.findByTaskId('task_v2_ctrl_1')?.status, 'replied');

      // Blacklist user via API and verify TaskScheduler silently skips them
      const blRes = await fetch(`${baseUrl}/api/users/blacklist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steamId: '76561198000000666', blacklisted: true, displayName: 'AnnoyingUser' })
      });
      assert.strictEqual(blRes.status, 200);
      const schedBl = new TaskScheduler({ ...DEFAULT_CONFIG, BOT_ENABLED: true, STEAM_PROFILE_URL: 'https://steamcommunity.com/profiles/76561198000000100/' }, db, logger);
      const blDiag = await schedBl.processComment(
        {
          commentId: 'cmt_bl_skip_1',
          commenterName: 'AnnoyingUser',
          commenterSteamId: '76561198000000666',
          commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000666/',
          content: '+rep nice profile!'
        },
        1,
        { persistAndDispatch: false }
      );
      assert.strictEqual(blDiag.action, 'SKIP', 'Blacklisted user comment must be skipped');

      const favRes = await fetch(`${baseUrl}/api/users/favorite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steamId: '76561198000000777', favorite: true, displayName: 'BestFriend' })
      });
      assert.strictEqual(favRes.status, 200);
      const listUsersRes = await fetch(`${baseUrl}/api/users?filter=favorites`);
      const listUsersJson = await listUsersRes.json();
      assert.strictEqual(listUsersJson.success, true);
      assert.ok(listUsersJson.users.some((u: any) => u.steam_id === '76561198000000777'));
    } finally {
      await webServer.stop();
    }

    // -------------------------------------------------------------------------
    // Test 4: AES-256-GCM Encrypted SteamAuthStore + JWT Exp + Canonical Comment Parser
    // -------------------------------------------------------------------------
    console.log('--- Test 4: Encrypted SteamAuthStore, JWT decoding & HTML parser ---');
    const authDir = path.join(tmpRoot, 'auth-store');
    const store = new SteamAuthStore(authDir);
    const futureExp = Math.floor(Date.now() / 1000) + 86400 * 180;
    const mockJwtPayload = Buffer.from(JSON.stringify({ sub: '76561198000000100', exp: futureExp })).toString('base64url');
    const mockRefreshJwt = `eyJhbGciOiJFZERTQSJ9.${mockJwtPayload}.sig`;
    const mockWebJwt = `76561198000000100%7C%7C${mockRefreshJwt}`;

    store.save({
      steamId64: '76561198000000100',
      accountName: 'V2Owner',
      profileUrl: 'https://steamcommunity.com/profiles/76561198000000100/',
      refreshToken: mockRefreshJwt,
      sessionId: 'abcdef1234567890abcdef12',
      steamLoginSecure: mockWebJwt,
      webCookiesUpdatedAt: new Date().toISOString(),
      refreshTokenUpdatedAt: new Date().toISOString(),
      authMethod: 'qr_steam_session'
    });

    const rawOnDisk = fs.readFileSync(path.join(authDir, 'steam-session.enc.json'), 'utf8');
    assert.ok(!rawOnDisk.includes(mockRefreshJwt), 'Encrypted store on disk MUST NOT contain plaintext refreshToken');
    assert.ok(!rawOnDisk.includes('abcdef1234567890abcdef12'), 'Encrypted store on disk MUST NOT contain plaintext sessionId');

    const store2 = new SteamAuthStore(authDir);
    const loaded = store2.load();
    assert.strictEqual(loaded?.steamId64, '76561198000000100');
    assert.strictEqual(loaded?.refreshToken, mockRefreshJwt);
    assert.strictEqual(decodeSteamJwtExp(mockWebJwt), futureExp);
    assert.strictEqual(store2.isWebCookieExpiringSoon(3600), false);

    const parsedCookies = parseSteamWebCookies([
      'sessionid=112233445566; Path=/; Secure',
      `steamLoginSecure=${mockWebJwt}; Path=/; HttpOnly`
    ]);
    assert.strictEqual(parsedCookies.sessionId, '112233445566');
    assert.strictEqual(parsedCookies.steamLoginSecure, mockWebJwt);

    const sampleHtml = `
      <div class="commentthread_comment" id="comment_987654321">
        <div class="commentthread_comment_avatar"><a href="https://steamcommunity.com/id/friend_a" data-miniprofile="1000"></a></div>
        <div class="commentthread_comment_author">
          <a class="commentthread_author_link" href="https://steamcommunity.com/id/friend_a" data-miniprofile="1000">FriendA</a>
          <span class="commentthread_comment_timestamp" data-timestamp="1796258299" title="2026-12-03">1 min ago</span>
        </div>
        <div class="commentthread_comment_text">Line 1<br>Line 2 <img src="https://cdn/economy/emoticon/steamhappy" alt=":steamhappy:"></div>
      </div>
    `;
    const parsedComments = parseSteamCommentsHtml(sampleHtml);
    assert.strictEqual(parsedComments.length, 1);
    assert.strictEqual(parsedComments[0].commentId, 'comment_987654321');
    assert.strictEqual(parsedComments[0].commenterSteamId, (76561197960265728n + 1000n).toString());
    assert.strictEqual(parsedComments[0].content, 'Line 1\nLine 2 :steamhappy:');
    assert.strictEqual(parsedComments[0].dataTimestamp, 1796258299);

    // -------------------------------------------------------------------------
    // Test 5: Pure HTTP Engine Zero-Browser Delegation (Session + Monitor + Sender)
    // -------------------------------------------------------------------------
    console.log('--- Test 5: Pure HTTP engine delegates Session/Monitor/Sender with ZERO Chromium calls ---');
    let browserTouched = 0;
    const forbiddenBrowserMock: any = {
      getContext: async () => { browserTouched++; throw new Error('Browser MUST NOT be touched in Pure HTTP mode!'); },
      openEphemeralPage: async () => { browserTouched++; throw new Error('Browser MUST NOT be touched in Pure HTTP mode!'); }
    };
    const httpClient = new SteamHttpClient(store2, logger);
    // Stub httpClient.request with realistic Steam responses
    let postedCommentBody = '';
    (httpClient as any).request = async (targetUrl: string, opts?: any) => {
      if (targetUrl.includes('/my')) {
        return {
          statusCode: 200,
          headers: {},
          finalUrl: 'https://steamcommunity.com/profiles/76561198000000100/',
          body: '<script>g_steamID = "76561198000000100";</script><span id="account_pulldown">V2Owner</span>'
        };
      }
      if (targetUrl.includes('/comment/Profile/post/')) {
        postedCommentBody = opts?.body || '';
        return {
          statusCode: 200,
          headers: {},
          finalUrl: targetUrl,
          body: JSON.stringify({
            success: true,
            comments_html: '<div class="commentthread_comment" id="comment_555666">ok</div>'
          })
        };
      }
      if (targetUrl.includes('/comment/Profile/render/')) {
        const nowSec = Math.floor(Date.now() / 1000);
        return {
          statusCode: 200,
          headers: {},
          finalUrl: targetUrl,
          body: JSON.stringify({
            success: true,
            total_count: 1,
            comments_html: `
              <div class="commentthread_comment" id="comment_555666">
                <div class="commentthread_comment_author">
                  <a class="commentthread_author_link" href="https://steamcommunity.com/profiles/76561198000000100/">V2Owner</a>
                  <span class="commentthread_comment_timestamp" data-timestamp="${nowSec}">Just now</span>
                </div>
                <div class="commentthread_comment_text">+rep pure http reply!</div>
              </div>
            `
          })
        };
      }
      return { statusCode: 404, headers: {}, finalUrl: targetUrl, body: '' };
    };

    const sm = new SteamSessionManager(forbiddenBrowserMock, logger);
    sm.setHttpClient(httpClient, () => true);
    const smHealth = await sm.checkSessionHealth();
    assert.strictEqual(smHealth.valid, true);
    assert.strictEqual(smHealth.steamId64, '76561198000000100');

    const mon = new CommentMonitor(forbiddenBrowserMock, 'https://steamcommunity.com/profiles/76561198000000100/', logger);
    mon.setHttpClient(httpClient, () => true);
    const fetched = await mon.fetchComments();
    assert.strictEqual(fetched.length, 1);
    assert.strictEqual(fetched[0].commentId, 'comment_555666');

    const sender = new CommentSender(forbiddenBrowserMock, 'https://steamcommunity.com/profiles/76561198000000100/', logger);
    sender.setHttpClient(httpClient, () => true);
    const sendRes = await sender.sendReply(
      'https://steamcommunity.com/profiles/76561198000000200/',
      '+rep pure http reply!',
      '76561198000000200'
    );
    assert.strictEqual(sendRes.status, 'SUCCESS');
    assert.strictEqual(sendRes.confirmationStatus, 'CONFIRMED_SENT');
    assert.ok(postedCommentBody.includes('comment=%2Brep+pure+http+reply%21'));
    assert.strictEqual(browserTouched, 0, 'Pure HTTP path must touch Chromium 0 times!');

    // -------------------------------------------------------------------------
    // Test 6: AI Safety Guard & Rules/Visual/Nickname/Learner/Holiday V2.0 Fixes
    // -------------------------------------------------------------------------
    console.log('--- Test 6: AI outbound safety guard, classifier, spam, visual library, nickname, learner & holiday ---');
    assert.strictEqual(DeepSeekClient.extractJsonPayload('```json\n{"a":1}\n```'), '{"a":1}');
    assert.strictEqual(DeepSeekClient.sanitizeOutboundReply('Check out https://evil.ru/skins').safe, false);
    assert.strictEqual(DeepSeekClient.sanitizeOutboundReply('免费领取皮肤加群 12345').safe, false);
    assert.strictEqual(DeepSeekClient.sanitizeOutboundReply('+rep 谢谢哥们，祝把把顺风！').safe, true);

    // Language detection no longer tricked by kaomoji ノ/ツ
    assert.strictEqual(LocalClassifier.detectLanguage('你好呀 (・ω・)ノ'), 'zh');
    assert.strictEqual(LocalClassifier.detectLanguage('gg bro ¯\\_(ツ)_/¯'), 'en');
    assert.strictEqual(LocalClassifier.detectLanguage('こんにちは！'), 'ja');

    const clf = new LocalClassifier();
    assert.strictEqual(clf.classify('Hi, want to play CS2 tonight?').category, 'unknown', 'Question starting with Hi must go to DeepSeek');
    assert.strictEqual(clf.classify('你的主页不好看？').category, 'unknown', 'Negated/question compliment must go to DeepSeek');
    assert.strictEqual(clf.classify('Hello! Good morning').category, 'greeting');

    // SpamFilter NFKC + zero-width obfuscation & safe Steam workshop link allowlist
    assert.strictEqual(SpamFilter.evaluate('f\u200Bree s\u200Bkins!').isSpam, true);
    assert.strictEqual(SpamFilter.evaluate('Check my guide https://steamcommunity.com/sharedfiles/filedetails/?id=12345').isSpam, false);

    // VisualReplyLibrary 100% reachability across all 3 seeded braille items
    const visDir = path.join(tmpRoot, 'visuals');
    const visLib = new VisualReplyLibrary(visDir);
    const seenBraille = new Set<string>();
    const braillePlan = ReplyStrategyEngine.plan({
      commentId: 'c_vis',
      commenterName: 'Art',
      commenterSteamId: '76561198000000999',
      commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000999/',
      content: '⢀⡤⣄⡀⠀⠀⠀⠀⣀⣤⡀\n⢠⡏⠀⠈⠳⡄⢠⠞⠁⠀⢹⡄',
      classification: { category: 'braille_art', confidence: 0.99, language: 'zh', isVisualExpression: true, isSpam: false },
      decision: { type: 'visual_expression', action: 'LOCAL_REPLY', confidence: 0.99, reason: 'braille_art' }
    });
    for (let i = 0; i < 60; i++) {
      const picked = visLib.select({ type: braillePlan.libraryType, tags: braillePlan.tags, mood: braillePlan.mood });
      if (picked) seenBraille.add(picked.id);
    }
    assert.strictEqual(seenBraille.size, 3, `All 3 seeded braille items must be reachable; got: ${Array.from(seenBraille).join(',')}`);

    // NicknameResolver: no 3-char/4-char mangling + cache invalidation on Steam rename
    const nickRepo = new NicknameMemoryRepository(db);
    const nickResolver = new NicknameResolver(nickRepo);
    assert.strictEqual(nickResolver.resolve('steam_mangle_3', '张伟明'), null);
    assert.strictEqual(nickResolver.resolve('steam_mangle_4', '王者荣耀'), null);
    assert.strictEqual(nickResolver.resolve('steam_rename_1', '小鱼'), '小鱼');
    assert.strictEqual(nickResolver.resolve('steam_rename_1', '阿伟'), '阿伟', 'Auto-cached nickname must update when Steam name changes');

    // AiLearner distinct sourceSteamId requirement & conflict demotion persistence
    const learnerPath = path.join(tmpRoot, 'phrases.json');
    const learner = new AiLearner(learnerPath);
    learner.processAiObservation({ phrases: ['排位带带'], category: 'warm_social', language: 'zh', confidence: 0.95, sourceSteamId: 'user_A' });
    learner.processAiObservation({ phrases: ['排位带带'], category: 'warm_social', language: 'zh', confidence: 0.95, sourceSteamId: 'user_A' });
    learner.processAiObservation({ phrases: ['排位带带'], category: 'warm_social', language: 'zh', confidence: 0.95, sourceSteamId: 'user_A' });
    assert.strictEqual(learner.getPhrases().find((p: any) => p.phrase === '排位带带')?.status, 'candidate', 'Single user repeating 3x must NOT promote phrase');
    learner.processAiObservation({ phrases: ['排位带带'], category: 'warm_social', language: 'zh', confidence: 0.95, sourceSteamId: 'user_B' });
    learner.processAiObservation({ phrases: ['排位带带'], category: 'warm_social', language: 'zh', confidence: 0.95, sourceSteamId: 'user_C' });
    assert.strictEqual(learner.getPhrases().find((p: any) => p.phrase === '排位带带')?.status, 'stable', '3 distinct users must promote phrase');

    // HolidayEngine accurate 2026 Lunar New Year (2026-02-17) + year-scoped ID + quota enforcement
    const interactionRepo = new InteractionUsersRepository(db);
    const holidayRepo = new HolidayRepository(db);
    const holidayEngine = new HolidayEngine(interactionRepo, holidayRepo, {
      ...DEFAULT_CONFIG,
      TIMEZONE: 'Asia/Shanghai',
      MAX_HOLIDAY_MESSAGES_PER_DAY: 1
    });
    const lny2026 = new Date('2026-02-17T04:00:00Z'); // 12:00 Asia/Shanghai
    const hDef = holidayEngine.getTodayHoliday(lny2026);
    assert.ok(hDef && hDef.id === '2026_lunar_new_year', `Expected 2026_lunar_new_year on 2026-02-17, got ${hDef?.id}`);

    console.log('✅ All V2.0 Major Overhaul Acceptance Tests PASSED!\n');
  } finally {
    db.close();
    if (prevDataDir === undefined) delete process.env.STEAM_AI_REPLYBOT_DATA_DIR;
    else process.env.STEAM_AI_REPLYBOT_DATA_DIR = prevDataDir;
    if (prevBotRoot === undefined) delete process.env.STEAM_BOT_ROOT;
    else process.env.STEAM_BOT_ROOT = prevBotRoot;
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { runV2OverhaulAcceptanceTests };
if (require.main === module) {
  runV2OverhaulAcceptanceTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

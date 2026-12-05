import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppDatabase } from '../../src/db/database';
import { runMigrations } from '../../src/db/migrations';
import { DEFAULT_CONFIG, BotConfig } from '../../src/config/schema';
import { CommentsRepository } from '../../src/db/repositories/comments';
import { ReplyTasksRepository } from '../../src/db/repositories/replyTasks';
import { InteractionUsersRepository } from '../../src/db/repositories/interactionUsers';
import { MonitoredBoardsRepository } from '../../src/db/repositories/monitoredBoards';
import { OutreachRepository } from '../../src/db/repositories/outreach';
import { NicknameMemoryRepository } from '../../src/db/repositories/nicknameMemory';
import { NicknameResolver } from '../../src/reply/nicknameResolver';
import { SteamHttpClient, PublishedFileMeta } from '../../src/steam/steamHttpClient';
import { PublishedFileRedirectResolver } from '../../src/steam/publishedFileRedirectResolver';
import { CommentSender } from '../../src/steam/commentSender';
import { RateLimiter } from '../../src/scheduler/rateLimiter';
import {
  OutreachManager,
  renderOutreachTemplate,
  parseTemplatePool
} from '../../src/scheduler/outreachManager';
import { TaskScheduler } from '../../src/scheduler/taskScheduler';
import { handleManagementRoutes } from '../../src/server/routes/managementRoutes';
import { Logger } from '../../src/utils/logger';

export async function runV22FeaturesTests(): Promise<void> {
  console.log('--- Running V2.2 Features Tests (Artwork Redirect, Monitored Boards, Dormant Recall) ---');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-v22-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = new AppDatabase(dbPath);
  runMigrations(db);

  try {
    const logger = new Logger();
    const commentsRepo = new CommentsRepository(db);
    const replyTasksRepo = new ReplyTasksRepository(db);
    const interactionRepo = new InteractionUsersRepository(db);
    const boardsRepo = new MonitoredBoardsRepository(db);
    const outreachRepo = new OutreachRepository(db);
    const nicknameRepo = new NicknameMemoryRepository(db);
    const nicknameResolver = new NicknameResolver(nicknameRepo);

    // =========================================================================
    // 1. Steam PublishedFile URL parsing & HTML InitializeCommentThread parsing
    // =========================================================================
    assert.strictEqual(
      SteamHttpClient.parseSharedFileId('https://steamcommunity.com/sharedfiles/filedetails/?id=3210987654'),
      '3210987654'
    );
    assert.strictEqual(
      SteamHttpClient.parseSharedFileId('https://steamcommunity.com/workshop/filedetails/?id=2987654321&searchtext=art'),
      '2987654321'
    );
    assert.strictEqual(SteamHttpClient.parseSharedFileId('3210987654'), '3210987654');
    assert.strictEqual(SteamHttpClient.parseSharedFileId('https://steamcommunity.com/id/someone'), null);

    const mixedLinkText = [
      '主页关闭留言啦，请移步我的艺术作品留言：',
      'https://steamcommunity.com/sharedfiles/filedetails/?id=3111111111',
      '<a href="https://steamcommunity.com/linkfilter/?u=https%3A%2F%2Fsteamcommunity.com%2Fsharedfiles%2Ffiledetails%2F%3Fid%3D3222222222">点此</a>',
      '重复链接 https://steamcommunity.com/sharedfiles/filedetails/?id=3111111111'
    ].join('\n');
    assert.deepStrictEqual(SteamHttpClient.extractSharedFileIdsFromText(mixedLinkText), [
      '3111111111',
      '3222222222'
    ]);

    const sampleArtworkHtml = `
      <html>
        <head><title>Steam 社区 :: 艺术作品 :: 我的赛博留言板</title></head>
        <body>
          <div class="workshopItemTitle">我的赛博留言板</div>
          <textarea class="commentthread_textarea"></textarea>
          <script>
            InitializeCommentThread(
              "PublishedFile_Public",
              "PublishedFile_Public_76561198000000111_3111111111",
              {"start":0,"pagesize":10,"total_count":42,"owner":"76561198000000111","feature":"3111111111","feature2":-1,"extended_data":"{\\"contributors\\":[\\"76561198000000111\\"],\\"appid\\":767}","comments_raw":{}}
            );
          </script>
        </body>
      </html>
    `;
    const parsedMeta = SteamHttpClient.parsePublishedFilePageHtml(sampleArtworkHtml, '3111111111');
    assert.ok(parsedMeta, 'Should parse InitializeCommentThread metadata');
    assert.strictEqual(parsedMeta!.ownerSteamId64, '76561198000000111');
    assert.strictEqual(parsedMeta!.publishedFileId, '3111111111');
    assert.strictEqual(parsedMeta!.title, '我的赛博留言板');
    assert.strictEqual(parsedMeta!.commentsOpen, true);
    assert.strictEqual(parsedMeta!.totalCount, 42);
    assert.ok(parsedMeta!.extendedData.includes('appid'), 'extendedData must be preserved');

    const closedArtworkHtml = sampleArtworkHtml.replace('<textarea class="commentthread_textarea"></textarea>', '');
    const parsedClosed = SteamHttpClient.parsePublishedFilePageHtml(closedArtworkHtml, '3111111111');
    assert.ok(parsedClosed);
    assert.strictEqual(parsedClosed!.commentsOpen, false, 'Missing comment textarea must set commentsOpen=false');

    // =========================================================================
    // 2. Feature 1: PublishedFileRedirectResolver security & cache invariants
    // =========================================================================
    const targetUserId = '76561198000000111';
    const strangerId = '76561198000000222';
    const botSteamId = '76561198000000999';
    interactionRepo.recordInteraction({
      steamId: targetUserId,
      profileUrl: `https://steamcommunity.com/profiles/${targetUserId}`,
      displayName: 'ClosedWallFriend'
    });

    const mockBoards: Record<string, PublishedFileMeta> = {
      '3000000001': {
        publishedFileId: '3000000001',
        ownerSteamId64: strangerId, // third-party -> must reject when requireSameOwner=true
        url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3000000001',
        title: 'Stranger Art',
        feature2: '-1',
        extendedData: '{"appid":767}',
        commentsOpen: true,
        totalCount: 5
      },
      '3000000002': {
        publishedFileId: '3000000002',
        ownerSteamId64: botSteamId, // bot's own file -> must NEVER redirect to self
        url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3000000002',
        title: 'Bot Own Art',
        feature2: '-1',
        extendedData: '{"appid":767}',
        commentsOpen: true,
        totalCount: 1
      },
      '3000000003': {
        publishedFileId: '3000000003',
        ownerSteamId64: targetUserId,
        url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3000000003',
        title: 'Closed Board',
        feature2: '-1',
        extendedData: '{"appid":767}',
        commentsOpen: false, // closed -> must reject
        totalCount: 10
      },
      '3111111111': parsedMeta!
    };

    let candidateFetchCalls = 0;
    const mockHttpForResolver = {
      fetchProfileRedirectCandidateFileIds: async () => {
        candidateFetchCalls++;
        return [
          { fileId: '3000000001', source: 'self_comment' as const },
          { fileId: '3000000002', source: 'self_comment' as const },
          { fileId: '3111111111', source: 'self_comment' as const }
        ];
      },
      inspectPublishedFile: async (id: string) => mockBoards[id] || null
    };

    const resolver = new PublishedFileRedirectResolver({
      httpClient: mockHttpForResolver,
      interactionRepo,
      logger,
      getBotSteamId64: () => botSteamId
    });

    const resolved1 = await resolver.resolveForRestrictedProfile(
      targetUserId,
      `https://steamcommunity.com/profiles/${targetUserId}`,
      { requireSameOwner: true }
    );
    assert.strictEqual(resolved1.found, true);
    assert.strictEqual(resolved1.board?.publishedFileId, '3111111111', 'Must skip stranger & bot-owned files and resolve owner-matched open board');
    assert.strictEqual(candidateFetchCalls, 1);

    // Verify cached in DB and reused on second resolution without re-fetching profile candidates
    const cachedUser = interactionRepo.findBySteamId(targetUserId);
    assert.strictEqual(cachedUser?.redirect_board_file_id, '3111111111');
    const resolved2 = await resolver.resolveForRestrictedProfile(
      targetUserId,
      `https://steamcommunity.com/profiles/${targetUserId}`,
      { requireSameOwner: true }
    );
    assert.strictEqual(resolved2.found, true);
    assert.strictEqual(resolved2.source, 'cache');
    assert.strictEqual(candidateFetchCalls, 1, 'Second resolution should use 7-day cache');

    // Verify closed board is strictly rejected
    const closedResolver = new PublishedFileRedirectResolver({
      httpClient: {
        fetchProfileRedirectCandidateFileIds: async () => [{ fileId: '3000000003', source: 'self_comment' as const }],
        inspectPublishedFile: async (id: string) => mockBoards[id] || null
      },
      logger,
      getBotSteamId64: () => botSteamId
    });
    const closedRes = await closedResolver.resolveForRestrictedProfile(targetUserId, `https://steamcommunity.com/profiles/${targetUserId}`);
    assert.strictEqual(closedRes.found, false);
    assert.strictEqual(closedRes.reason, 'PUBLISHED_FILE_COMMENTS_CLOSED');

    // =========================================================================
    // 3. Feature 1 End-to-End: CommentSender auto-fallback on TARGET_REJECTED
    // =========================================================================
    let publishedFilePostedWith: any = null;
    const mockHttpForSender: any = {
      isAuthenticatedReady: () => true,
      getStoredSession: () => ({ steamId64: botSteamId, profileUrl: `https://steamcommunity.com/profiles/${botSteamId}` }),
      resolveVanityToSteamId64: async () => targetUserId,
      postProfileComment: async () => ({
        httpStatus: 200,
        networkError: null,
        rawJson: { success: false, error: 'The settings on this account do not allow you to add comments.' },
        rawResponseText: '{"success":false,"error":"The settings on this account do not allow you to add comments."}',
        sessionIdFound: true
      }),
      checkProfileCommentRestricted: async () => true,
      inspectPublishedFile: async (id: string) => mockBoards[id] || null,
      postPublishedFileComment: async (owner: string, fileId: string, text: string, opts: any) => {
        publishedFilePostedWith = { owner, fileId, text, opts };
        return {
          httpStatus: 200,
          networkError: null,
          rawJson: { success: true, comments_html: '<div id="comment_987654321">ok</div>' },
          rawResponseText: '{"success":true}',
          sessionIdFound: true
        };
      },
      verifyCommentOnPublishedFile: async (owner: string, fileId: string) => {
        if (owner === targetUserId && fileId === '3111111111') {
          return { result: 'FOUND', totalCount: 43, commentsCount: 10 };
        }
        return { result: 'NOT_FOUND', totalCount: 0, commentsCount: 0 };
      }
    };

    const sender = new CommentSender({} as any, `https://steamcommunity.com/profiles/${botSteamId}`, logger);
    sender.setHttpClient(mockHttpForSender, () => true);
    sender.setRedirectResolver(resolver, () => ({ enabled: true, requireSameOwner: true }));

    const sendRes = await sender.sendReply(
      `https://steamcommunity.com/profiles/${targetUserId}`,
      '感谢回访，+rep 来作品板给你留言啦！',
      targetUserId
    );
    assert.strictEqual(sendRes.status, 'SUCCESS');
    assert.strictEqual(sendRes.resolvedTargetType, 'published_file');
    assert.strictEqual(sendRes.resolvedTargetUrl, 'https://steamcommunity.com/sharedfiles/filedetails/?id=3111111111');
    assert.strictEqual(sendRes.resolvedTargetTitle, '我的赛博留言板');
    assert.strictEqual(publishedFilePostedWith?.owner, targetUserId);
    assert.strictEqual(publishedFilePostedWith?.fileId, '3111111111');
    assert.ok(publishedFilePostedWith?.opts?.extendedData?.includes('appid'));

    // Verify recovery check also handles sharedfiles URLs directly
    const verifySharedCheck = await sender.checkTargetProfileForExistingComment(
      'https://steamcommunity.com/sharedfiles/filedetails/?id=3111111111',
      '感谢回访，+rep 来作品板给你留言啦！',
      { targetSteamId: targetUserId, ourSteamId: botSteamId }
    );
    assert.strictEqual(verifySharedCheck, 'FOUND');

    // =========================================================================
    // 4. Feature 2: Monitored Own Artwork Board Baseline & Incremental Scanning
    // =========================================================================
    const cfg: BotConfig = {
      ...DEFAULT_CONFIG,
      STEAM_PROFILE_URL: `https://steamcommunity.com/profiles/${botSteamId}`,
      BOT_ENABLED: true,
      BOT_MODE: 'LOCAL_ONLY',
      DRY_RUN: true,
      MONITOR_OWN_PROFILE: false,
      REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE: true,
      REDIRECT_REQUIRE_SAME_OWNER: true,
      MIN_REPLY_DELAY_SECONDS: 0,
      MAX_REPLY_DELAY_SECONDS: 0
    };
    const scheduler = new TaskScheduler(cfg, db, logger);

    const ownBoard = boardsRepo.upsertBoard({
      publishedFileId: '3555555555',
      ownerSteamId: botSteamId,
      url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3555555555',
      title: '我的置顶艺术作品留言板'
    });
    assert.strictEqual(ownBoard.baseline_completed, 0);

    let boardPollBatch: any[] = [
      {
        commentId: 'old_100',
        commenterName: 'OldVisitor',
        commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000301',
        commenterSteamId: '76561198000000301',
        content: '+rep old comment',
        timestampStr: 'yesterday'
      }
    ];
    (scheduler.httpClient as any).fetchPublishedFileCommentsCatchup = async () => ({
      comments: boardPollBatch,
      complete: true,
      pageCount: 1,
      totalCount: boardPollBatch.length
    });

    // First scan -> Atomic baseline import, 0 reply tasks enqueued!
    const scan1 = await scheduler.scanMonitoredBoardsStep();
    assert.strictEqual(scan1.scannedBoards, 1);
    assert.strictEqual(scan1.baselineImported, 1);
    assert.strictEqual(scan1.newComments, 0);
    assert.strictEqual(replyTasksRepo.getRecentTasksDetailed(50, 'all').length, 0, 'Baseline must NOT enqueue replies');
    const refreshedBoard = boardsRepo.findByKey(ownBoard.board_key);
    assert.strictEqual(refreshedBoard?.baseline_completed, 1);
    assert.strictEqual(refreshedBoard?.last_seen_comment_id, 'old_100');

    // Second scan -> New visitor comment + bot's own comment
    boardPollBatch = [
      {
        commentId: 'new_202',
        commenterName: 'MyBotSelf',
        commenterProfileUrl: `https://steamcommunity.com/profiles/${botSteamId}`,
        commenterSteamId: botSteamId,
        content: '谢谢大家来留言',
        timestampStr: 'just now'
      },
      {
        commentId: 'new_201',
        commenterName: 'ArtFan',
        commenterProfileUrl: 'https://steamcommunity.com/profiles/76561198000000302',
        commenterSteamId: '76561198000000302',
        content: '+rep 艺术作品真好看！',
        timestampStr: 'just now'
      }
    ];
    const scan2 = await scheduler.scanMonitoredBoardsStep();
    assert.strictEqual(scan2.newComments, 1, 'Should queue exactly 1 reply (ignoring bot self-comment)');
    const queuedBoardTasks = replyTasksRepo.getRecentTasksDetailed(20, 'all');
    assert.strictEqual(queuedBoardTasks.length, 1);
    assert.strictEqual(queuedBoardTasks[0].steam_comment_id, 'pf_3555555555_new_201');
    assert.strictEqual(queuedBoardTasks[0].source_board_key, 'published_file:3555555555');
    assert.strictEqual(queuedBoardTasks[0].source_board_title, '我的置顶艺术作品留言板');

    // Verify MONITOR_OWN_PROFILE = false skips own-profile fetch while still scanning monitored boards
    let ownProfileFetchCalled = false;
    (scheduler.commentMonitor as any).fetchComments = async () => {
      ownProfileFetchCalled = true;
      return [];
    };
    boardPollBatch = [];
    await (scheduler as any).scanCommentsStep();
    assert.strictEqual(ownProfileFetchCalled, false, 'MONITOR_OWN_PROFILE=false must skip own profile polling');

    // =========================================================================
    // 5. Feature 3: Dormant Frequent Friends Recall & Anti-Ban Outreach Engine
    // =========================================================================
    assert.strictEqual(renderOutreachTemplate('{nickname}，好久不见呀！', '老猫'), '老猫，好久不见呀！');
    assert.strictEqual(renderOutreachTemplate('{nickname}，好久不见呀！', null), '好久不见呀！');
    assert.strictEqual(renderOutreachTemplate('路过来看看老朋友{nickname}！', ''), '路过来看看老朋友！');
    assert.deepStrictEqual(parseTemplatePool('模板A\n---\n模板B\n\n模板C'), ['模板A', '模板B', '模板C']);

    const nowMs = Date.now();
    const daysAgoIso = (d: number) => new Date(nowMs - d * 24 * 60 * 60 * 1000).toISOString();

    const seedFriend = (
      steamId: string,
      name: string,
      interactions: number,
      replied: number,
      inactiveDays: number,
      extra?: { blacklisted?: number; favorite?: number; lastOutreachDaysAgo?: number; spam?: number }
    ) => {
      db.prepare(
        `INSERT OR REPLACE INTO interaction_users (
          steam_id, profile_url, display_name, interaction_count, replied_count, spam_count,
          first_seen_at, last_interaction_at, language, blacklisted, favorite, last_outreach_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'zh', ?, ?, ?)`
      ).run(
        steamId,
        `https://steamcommunity.com/profiles/${steamId}`,
        name,
        interactions,
        replied,
        extra?.spam ?? 0,
        daysAgoIso(inactiveDays + 30),
        daysAgoIso(inactiveDays),
        extra?.blacklisted ?? 0,
        extra?.favorite ?? 0,
        extra?.lastOutreachDaysAgo !== undefined ? daysAgoIso(extra.lastOutreachDaysAgo) : null
      );
    };

    const dormantA = '76561198000000401';
    const dormantB = '76561198000000402';
    const activeRecent = '76561198000000403';
    const blacklistedOld = '76561198000000404';
    const recentlyContacted = '76561198000000405';

    seedFriend(dormantA, 'OldPalAlpha', 8, 6, 45, { favorite: 1 });
    seedFriend(dormantB, '★☆99887766', 4, 2, 70);
    seedFriend(activeRecent, 'ActiveFriend', 10, 8, 5); // too recent
    seedFriend(blacklistedOld, 'BlockedOld', 9, 5, 60, { blacklisted: 1 }); // blacklisted
    seedFriend(recentlyContacted, 'JustPinged', 7, 5, 50, { lastOutreachDaysAgo: 7 }); // contacted 7d ago
    nicknameRepo.setManualNickname(dormantA, '阿猫', 'OldPalAlpha');

    const outreachMgr = new OutreachManager(interactionRepo, outreachRepo, nicknameResolver, null, logger);
    const dormantList = outreachMgr.listDormantFriends({
      minInteractions: 3,
      minReplied: 1,
      inactiveDays: 30,
      excludeContactedWithinDays: 30,
      nowMs
    });

    const foundIds = dormantList.map((u) => u.steam_id);
    assert.ok(foundIds.includes(dormantA), 'Dormant favorite A must be returned');
    assert.ok(foundIds.includes(dormantB), 'Dormant friend B must be returned');
    assert.ok(!foundIds.includes(activeRecent), 'Recently active friend must be excluded');
    assert.ok(!foundIds.includes(blacklistedOld), 'Blacklisted friend must be excluded');
    assert.ok(!foundIds.includes(recentlyContacted), 'Recently outreached friend must be excluded');

    const palA = dormantList.find((u) => u.steam_id === dormantA)!;
    assert.strictEqual(palA.effective_nickname, '阿猫');
    assert.ok(palA.days_inactive >= 44);

    // Campaign creation enforces MIN_SAFE_DELAY_SEC >= 45 & staggered schedules
    const created = await outreachMgr.createCampaign({
      name: 'Test Spring Recall',
      steamIds: [dormantA, dormantB],
      templates: ['{nickname}，好久不见！', '路过看看{nickname}，祝游戏开心！'],
      minDelaySec: 10, // should be clamped up to 45s!
      maxDelaySec: 20, // should be clamped up to 45s!
      nowMs: nowMs - 60000 // schedule first task due immediately for dispatch test
    });
    assert.strictEqual(created.campaign.min_delay_sec, 45);
    assert.strictEqual(created.campaign.max_delay_sec, 45);
    assert.strictEqual(created.tasks.length, 2);
    assert.strictEqual(created.tasks[0].message_text, '阿猫，好久不见！');
    assert.strictEqual(created.tasks[1].message_text, '路过看看，祝游戏开心！');
    const gapSec =
      (new Date(created.tasks[1].scheduled_at).getTime() - new Date(created.tasks[0].scheduled_at).getTime()) / 1000;
    assert.ok(gapSec >= 45, `Stagger gap must be >= 45s, got ${gapSec}`);

    // Real-time priority check: since queuedBoardTasks has 1 ready real-time reply task, outreach MUST yield!
    scheduler.transitionSessionState('authenticated');
    const yielded = await scheduler.dispatchOutreachStep();
    assert.strictEqual(yielded.dispatched, false);
    assert.strictEqual(yielded.status, 'DEFERRED_REALTIME_PRIORITY');

    // Clear the real-time task so outreach can run in DRY_RUN mode (1 per cycle)
    replyTasksRepo.cancelAllPendingTasks();
    const outRes1 = await scheduler.dispatchOutreachStep();
    assert.strictEqual(outRes1.dispatched, true);
    assert.strictEqual(outRes1.status, 'DRY_RUN_SENT');
    assert.strictEqual(outRes1.taskId, created.tasks[0].task_id);
    const updatedPalA = interactionRepo.findBySteamId(dormantA);
    assert.ok(updatedPalA?.last_outreach_at, 'last_outreach_at must be stamped after sending');

    // RateLimiter must include sent outreach tasks in its hourly count
    const strictLimiter = new RateLimiter(replyTasksRepo, 1, 50, outreachRepo);
    assert.strictEqual(strictLimiter.canSendReply().allowed, false, 'RateLimiter must count sent outreach tasks');

    // Emergency Stop must cancel remaining pending outreach tasks
    const cancelledByEmergency = scheduler.triggerEmergencyStop();
    assert.ok(cancelledByEmergency >= 1, 'Emergency stop must cancel pending outreach tasks');
    assert.strictEqual(outreachRepo.getPendingCount(), 0);

    // =========================================================================
    // 6. REST APIs (Boards + Outreach) & Web UI DOM / XSS Verification
    // =========================================================================
    const mgmtCtx = {
      db,
      config: cfg,
      logger,
      scheduler,
      replyTasksRepo,
      commentsRepo,
      interactionRepo,
      nicknameMemoryRepo: nicknameRepo
    };

    const boardsGetRes = await handleManagementRoutes(mgmtCtx, new URL('http://127.0.0.1/api/boards'), 'GET');
    assert.strictEqual(boardsGetRes?.status, 200);
    assert.strictEqual(boardsGetRes?.data.count, 1);

    const toggleRes = await handleManagementRoutes(
      mgmtCtx,
      new URL('http://127.0.0.1/api/boards/toggle'),
      'POST',
      { boardKey: ownBoard.board_key, enabled: false }
    );
    assert.strictEqual(toggleRes?.status, 200);
    assert.strictEqual(boardsRepo.listEnabled().length, 0);

    const dormantApiRes = await handleManagementRoutes(
      mgmtCtx,
      new URL('http://127.0.0.1/api/outreach/dormant-friends?inactiveDays=30&minInteractions=3'),
      'GET'
    );
    assert.strictEqual(dormantApiRes?.status, 200);
    assert.ok(Array.isArray(dormantApiRes?.data.defaultTemplates));
    assert.ok(dormantApiRes?.data.friends.some((f: any) => f.steam_id === dormantB));
    assert.ok(!dormantApiRes?.data.friends.some((f: any) => f.steam_id === dormantA), 'Recently sent pal A excluded from dormant API');

    const previewApiRes = await handleManagementRoutes(
      mgmtCtx,
      new URL('http://127.0.0.1/api/outreach/preview'),
      'POST',
      { steamIds: [dormantB], templates: ['老朋友{nickname}，近来可好？'], minDelaySec: 90, maxDelaySec: 180 }
    );
    assert.strictEqual(previewApiRes?.status, 200);
    assert.strictEqual(previewApiRes?.data.items.length, 1);

    const createCampApiRes = await handleManagementRoutes(
      mgmtCtx,
      new URL('http://127.0.0.1/api/outreach/campaigns'),
      'POST',
      { name: 'API Campaign', steamIds: [dormantB], minDelaySec: 90, maxDelaySec: 180 }
    );
    assert.strictEqual(createCampApiRes?.status, 200);
    const apiCid = createCampApiRes?.data.campaign.campaign_id;
    assert.ok(apiCid);

    const pauseApiRes = await handleManagementRoutes(
      mgmtCtx,
      new URL(`http://127.0.0.1/api/outreach/campaigns/${encodeURIComponent(apiCid)}/pause`),
      'POST'
    );
    assert.strictEqual(pauseApiRes?.status, 200);
    assert.strictEqual(outreachRepo.getCampaignById(apiCid)?.status, 'paused');

    const cancelApiRes = await handleManagementRoutes(
      mgmtCtx,
      new URL(`http://127.0.0.1/api/outreach/campaigns/${encodeURIComponent(apiCid)}/cancel`),
      'POST'
    );
    assert.strictEqual(cancelApiRes?.status, 200);
    assert.strictEqual(outreachRepo.getCampaignById(apiCid)?.status, 'cancelled');

    // Web UI DOM & Zero Inline Handler Verification
    const html = fs.readFileSync(path.join(__dirname, '../../src/ui/index.html'), 'utf8');
    assert.ok(html.includes('id="settings-boards-card"'), 'index.html must include monitored boards settings card');
    assert.ok(html.includes('id="board-add-input"'), 'index.html must include board add input');
    assert.ok(html.includes('id="rules-users-tab-outreach"'), 'index.html must include dormant outreach subtab');
    assert.ok(html.includes('id="outreach-dormant-body"'), 'index.html must include dormant friends table');
    assert.ok(html.includes('id="outreach-campaigns-body"'), 'index.html must include outreach campaigns table');
    assert.strictEqual(/\sonclick\s*=/i.test(html), false, 'index.html must keep zero inline onclick handlers');

    // Friendly log mapper check for V2.2 events
    const logPres = require('../../src/ui/logPresentation.js');
    const redirectLog = logPres.mapLogToPresentation({
      event: 'SEND_PUBLISHED_FILE_VERIFIED',
      details: { title: '我的赛博留言板', publishedFileId: '3111111111' }
    });
    assert.ok(redirectLog.title.includes('艺术作品'), 'V2.2 redirect log must have friendly Chinese title');
    const outreachLog = logPres.mapLogToPresentation({
      event: 'OUTREACH_CAMPAIGN_CREATED',
      details: { name: '春季召回', totalCount: 5, minDelaySec: 90, maxDelaySec: 240 }
    });
    assert.ok(outreachLog.title.includes('老友召回'), 'V2.2 outreach log must have friendly Chinese title');

    console.log('V2.2 Features Tests Passed!');
  } finally {
    db.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

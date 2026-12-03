import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppDatabase } from '../../src/db/database';
import { runMigrations } from '../../src/db/migrations';
import { InteractionUsersRepository } from '../../src/db/repositories/interactionUsers';
import { NicknameMemoryRepository } from '../../src/db/repositories/nicknameMemory';
import { CommentsRepository } from '../../src/db/repositories/comments';
import { ReplyTasksRepository } from '../../src/db/repositories/replyTasks';
import { NicknameResolver } from '../../src/reply/nicknameResolver';
import { WallNicknameInferrer } from '../../src/reply/wallNicknameInferrer';
import { ParsedSteamCommentItem } from '../../src/steam/steamHttpClient';
import { handleManagementRoutes } from '../../src/server/routes/managementRoutes';
import { DEFAULT_CONFIG } from '../../src/config/schema';
import { Logger } from '../../src/utils/logger';

function makeComment(
  id: string,
  authorSteamId: string,
  authorName: string,
  content: string
): ParsedSteamCommentItem {
  return {
    commentId: id,
    commenterName: authorName,
    commenterProfileUrl: `https://steamcommunity.com/profiles/${authorSteamId}`,
    commenterSteamId: authorSteamId,
    rawMini: '',
    content,
    fullText: `${authorName} ${content}`,
    dataTimestamp: Math.floor(Date.now() / 1000),
    timestampStr: 'just now'
  };
}

export async function runWallNicknameInferenceTests(): Promise<void> {
  console.log('--- Running Wall Nickname Inference & Refactored Web UI Tests ---');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-wall-nick-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = new AppDatabase(dbPath);
  runMigrations(db);

  try {
    const logger = new Logger();
    const memoryRepo = new NicknameMemoryRepository(db);
    const interactionRepo = new InteractionUsersRepository(db);
    const commentsRepo = new CommentsRepository(db);
    const replyTasksRepo = new ReplyTasksRepository(db);
    const resolver = new NicknameResolver(memoryRepo);

    // 1. Validate candidate filter rejects stopwords, profanity, URLs, and 1-char noise
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('老猫'), '老猫');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('Kuro'), 'Kuro');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('白老师'), '白老师');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('大佬'), null, 'Generic title 大佬 must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('兄弟'), null, 'Generic title 兄弟 must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('bro'), null, 'Generic English bro must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('傻逼'), null, 'Profanity must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('scammer'), null, 'Insult must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('http://evil.xyz'), null, 'URL must be blocked');
    assert.strictEqual(WallNicknameInferrer.validateCandidateNickname('猫'), null, 'Single char too risky');

    // 2. Consensus from 3 distinct commenters auto-applies cleanly & ignores owner/self comments
    const targetId = '76561198000000101';
    const selfBotId = '76561198000000999';
    const wallComments: ParsedSteamCommentItem[] = [
      // Owner's own reply — must be ignored!
      makeComment('c0', targetId, '✦ DarkCat_999 ★', '谢谢大家，我叫大傻瓜哈哈'),
      // Our bot's own previous reply — must be ignored to prevent self-feedback loop!
      makeComment('c1', selfBotId, 'MyBot', '机器人称呼，晚上好！'),
      // Generic stopword comments — must NOT win!
      makeComment('c2', '76561198000000201', 'Fan1', '大佬早安！+rep'),
      makeComment('c3', '76561198000000202', 'Fan2', '兄弟晚上好，打得真棒'),
      // Three distinct friends calling the owner "老猫"
      makeComment('c4', '76561198000000203', 'FriendA', '老猫早安！今天打 CS2 吗'),
      makeComment('c5', '76561198000000204', 'FriendB', '老猫，新年快乐呀！'),
      makeComment('c6', '76561198000000205', 'FriendC', '祝老猫生日快乐 +rep')
    ];

    const inferrer = new WallNicknameInferrer(null, memoryRepo, null, logger, () => selfBotId);
    const res1 = await inferrer.inferForUser({
      steamId: targetId,
      displayName: '✦ DarkCat_999 ★',
      useAi: false,
      autoApply: true,
      fetchCommentsFn: async () => ({ ok: true, comments: wallComments })
    });

    assert.strictEqual(res1.ok, true);
    assert.strictEqual(res1.found, true);
    assert.strictEqual(res1.nickname, '老猫', `Expected 老猫, got ${res1.nickname}`);
    assert.ok(res1.confidence >= 0.85, `Expected high confidence >= 0.85, got ${res1.confidence}`);
    assert.strictEqual(res1.status, 'accepted');
    assert.strictEqual(res1.applied, true);
    assert.ok(res1.evidence && res1.evidence.samples.length >= 2);

    // NicknameResolver must immediately resolve "老猫" even though Steam displayName is "✦ DarkCat_999 ★"
    const meta1 = resolver.resolveWithMeta(targetId, '✦ DarkCat_999 ★');
    assert.strictEqual(meta1.nickname, '老猫');
    assert.strictEqual(meta1.source, 'wall_inferred');
    // Still resolves "老猫" even if the friend changes their Steam display name!
    assert.strictEqual(resolver.resolveSafe(targetId, 'RandomNewName_2026'), '老猫');

    // 3. Cooldown prevents repeated scanning unless forced
    assert.strictEqual(inferrer.shouldAutoInfer(targetId, 14), false);

    // 4. Manual override always wins and is NEVER overwritten by forced re-inference
    memoryRepo.setManualNickname(targetId, '猫大爷', '✦ DarkCat_999 ★');
    assert.strictEqual(resolver.resolveSafe(targetId, '✦ DarkCat_999 ★'), '猫大爷');
    const resReInfer = await inferrer.inferForUser({
      steamId: targetId,
      displayName: '✦ DarkCat_999 ★',
      useAi: false,
      autoApply: true,
      force: true,
      fetchCommentsFn: async () => ({ ok: true, comments: wallComments })
    });
    assert.strictEqual(resReInfer.applied, false, 'Manual override must NOT be overwritten');
    assert.strictEqual(resolver.resolveSafe(targetId, '✦ DarkCat_999 ★'), '猫大爷');

    // 5. Single mention without displayName match -> 'suggested' (awaits user approval), NOT auto-applied
    const targetId2 = '76561198000000102';
    const res2 = await inferrer.inferForUser({
      steamId: targetId2,
      displayName: 'Random_User_XYZ',
      useAi: false,
      autoApply: true,
      fetchCommentsFn: async () => ({
        ok: true,
        comments: [
          makeComment('d1', '76561198000000301', 'Pal1', '星宝早安！'),
          makeComment('d2', '76561198000000302', 'Pal2', '今天天气真不错呀，主页很好看')
        ]
      })
    });
    assert.strictEqual(res2.found, true);
    assert.strictEqual(res2.nickname, '星宝');
    assert.strictEqual(res2.status, 'suggested');
    assert.strictEqual(res2.applied, false);
    assert.strictEqual(resolver.resolveSafe(targetId2, 'Random_User_XYZ'), null);

    // User accepts the suggestion -> immediately takes effect!
    assert.strictEqual(memoryRepo.acceptWallInference(targetId2), true);
    assert.strictEqual(resolver.resolveSafe(targetId2, 'Random_User_XYZ'), '星宝');

    // User rejects -> clears wall_inferred active nickname & blocks future auto-infer
    assert.strictEqual(memoryRepo.rejectWallInference(targetId2), true);
    assert.strictEqual(resolver.resolveSafe(targetId2, 'Random_User_XYZ'), null);
    assert.strictEqual(inferrer.shouldAutoInfer(targetId2, 14), false);

    // 6. AI Anti-Hallucination Guard + Hybrid Agreement Boost
    const fakeAiHallucinating = {
      generateChat: async () => JSON.stringify({
        nickname: '幻觉外号',
        confidence: 0.95,
        reason: '胡乱猜测',
        matchedIndices: [1]
      })
    } as any;
    const targetId3 = '76561198000000103';
    const inferrerHalluc = new WallNicknameInferrer(null, memoryRepo, fakeAiHallucinating, logger, () => selfBotId);
    const resHalluc = await inferrerHalluc.inferForUser({
      steamId: targetId3,
      displayName: 'Kuro_Gaming',
      useAi: true,
      autoApply: true,
      fetchCommentsFn: async () => ({
        ok: true,
        comments: [
          makeComment('e1', '76561198000000401', 'A', 'Kuro，晚上好！'),
          makeComment('e2', '76561198000000402', 'B', 'nice profile design!')
        ]
      })
    });
    // Hallucinated AI nickname must be blocked; local match "Kuro" (corroborating Kuro_Gaming) wins cleanly!
    assert.strictEqual(resHalluc.found, true);
    assert.strictEqual(resHalluc.nickname, 'Kuro');
    assert.strictEqual(resHalluc.applied, true);

    // 7. Management Routes API integration: /api/users?filter=frequent, /api/users/nickname/set, /api/users/nickname/infer
    for (let i = 0; i < 4; i++) {
      interactionRepo.recordInteraction({
        steamId: targetId,
        profileUrl: `https://steamcommunity.com/profiles/${targetId}`,
        displayName: '✦ DarkCat_999 ★'
      });
    }
    interactionRepo.recordInteraction({
      steamId: targetId3,
      profileUrl: `https://steamcommunity.com/profiles/${targetId3}`,
      displayName: 'Kuro_Gaming'
    });

    const routeCtx = {
      db,
      config: { ...DEFAULT_CONFIG, NICKNAME_INFER_MIN_INTERACTIONS: 3 },
      logger,
      replyTasksRepo,
      commentsRepo,
      interactionRepo,
      nicknameMemoryRepo: memoryRepo
    };

    const freqResp = await handleManagementRoutes(
      routeCtx,
      new URL('http://127.0.0.1:3000/api/users?filter=frequent'),
      'GET'
    );
    assert.ok(freqResp && freqResp.status === 200);
    assert.strictEqual(freqResp.data.users.length, 1);
    assert.strictEqual(freqResp.data.users[0].steam_id, targetId);
    assert.strictEqual(freqResp.data.users[0].effective_nickname, '猫大爷');
    assert.strictEqual(freqResp.data.users[0].effective_nickname_source, 'manual');

    const clearResp = await handleManagementRoutes(
      routeCtx,
      new URL('http://127.0.0.1:3000/api/users/nickname/set'),
      'POST',
      { steamId: targetId, mode: 'clear' }
    );
    assert.ok(clearResp && clearResp.status === 200 && clearResp.data.success);
    assert.strictEqual(resolver.resolveSafe(targetId, '✦ DarkCat_999 ★'), null);

    const setResp = await handleManagementRoutes(
      routeCtx,
      new URL('http://127.0.0.1:3000/api/users/nickname/set'),
      'POST',
      { steamId: targetId, mode: 'manual', nickname: '阿猫' }
    );
    assert.ok(setResp && setResp.status === 200 && setResp.data.success);
    assert.strictEqual(resolver.resolveSafe(targetId, '✦ DarkCat_999 ★'), '阿猫');

    // 8. Refactored Web UI structural & XSS integrity check
    const htmlPath = path.resolve(__dirname, '../../src/ui/index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const requiredIds = [
      'settings-tab-pills',
      'cfg-nickname-infer-enabled',
      'cfg-nickname-infer-auto',
      'cfg-nickname-infer-min',
      'cfg-nickname-infer-cooldown',
      'btn-batch-infer-nicknames',
      'nickname-modal',
      'task-search-input',
      'user-search-input',
      'qr-login-card',
      'btn-save-settings'
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Missing required UI element id="${id}" in src/ui/index.html`);
    }
    assert.strictEqual(/\sonclick\s*=/i.test(html), false, 'index.html must not contain inline onclick handlers');

    console.log('✓ All Wall Nickname Inference & Refactored Web UI tests passed!');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

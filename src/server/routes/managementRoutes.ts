import { AppDatabase } from '../../db/database';
import { BotConfig } from '../../config/schema';
import { CommentsRepository } from '../../db/repositories/comments';
import { ReplyTasksRepository } from '../../db/repositories/replyTasks';
import { InteractionUsersRepository, InteractionUserRecord } from '../../db/repositories/interactionUsers';
import { NicknameMemoryRepository } from '../../db/repositories/nicknameMemory';
import { NicknameResolver } from '../../reply/nicknameResolver';
import { WallNicknameInferrer } from '../../reply/wallNicknameInferrer';
import { AiLearner } from '../../ai/learner';
import { TaskScheduler } from '../../scheduler/taskScheduler';

export interface RouteResponse {
  status: number;
  data: any;
  headers?: Record<string, string>;
  rawBody?: Buffer;
}

export interface ManagementRouteContext {
  db: AppDatabase;
  config?: BotConfig;
  logger: any;
  scheduler?: TaskScheduler;
  replyTasksRepo: ReplyTasksRepository;
  commentsRepo: CommentsRepository;
  interactionRepo: InteractionUsersRepository;
  nicknameMemoryRepo?: NicknameMemoryRepository;
}

function enrichUserRecord(u: InteractionUserRecord, resolver: NicknameResolver) {
  let parsedEvidence: any = null;
  if (u.inferred_evidence) {
    try {
      parsedEvidence = JSON.parse(u.inferred_evidence);
    } catch {}
  }
  const meta = resolver.resolveWithMeta(u.steam_id, u.display_name || '');
  return {
    ...u,
    effective_nickname: meta.nickname,
    effective_nickname_source: meta.source,
    inferred_evidence_obj: parsedEvidence
  };
}

/**
 * Handles V2.0 operational task actions, AI learned phrases management,
 * and visitor blacklist/favorites/profile-wall nickname management cleanly outside the core ApiRouter.
 * Returns null if the pathname/method does not belong to management routes.
 */
export async function handleManagementRoutes(
  ctx: ManagementRouteContext,
  reqUrl: URL,
  method: string,
  body?: any
): Promise<RouteResponse | null> {
  const pathname = reqUrl.pathname;
  const nicknameRepo = ctx.scheduler?.nicknameMemoryRepo || ctx.nicknameMemoryRepo || new NicknameMemoryRepository(ctx.db);
  const nicknameResolver = ctx.scheduler?.nicknameResolver || new NicknameResolver(nicknameRepo);

  // -------------------------------------------------------------
  // 1. Operational Task Controls: /api/tasks/:id/(retry|cancel|mark-replied|edit)
  // -------------------------------------------------------------
  const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(retry|cancel|mark-replied|edit)$/);
  if (taskActionMatch && method === 'POST') {
    let taskId = taskActionMatch[1];
    try {
      taskId = decodeURIComponent(taskId);
    } catch {}
    const action = taskActionMatch[2];
    const existing = ctx.replyTasksRepo.findByTaskId(taskId);
    if (!existing) {
      return { status: 404, data: { success: false, error: `任务不存在: ${taskId}` } };
    }

    if (action === 'retry') {
      const ok = ctx.replyTasksRepo.retryTaskManually(taskId);
      if (!ok) {
        return { status: 400, data: { success: false, error: '当前状态不支持重试（已回复或正在发送中）' } };
      }
      ctx.commentsRepo.updateStatus(existing.steam_comment_id, 'waiting', { error_message: null as any });
      ctx.logger.info('TASK_MANUAL_RETRY_VIA_API', { taskId, steamCommentId: existing.steam_comment_id });
      if (ctx.scheduler && typeof ctx.scheduler.requestImmediatePoll === 'function') {
        ctx.scheduler.requestImmediatePoll();
      }
      return { status: 200, data: { success: true, message: '已重新加入发送队列，即将尝试发送' } };
    }

    if (action === 'cancel') {
      const ok = ctx.replyTasksRepo.cancelTaskManually(taskId);
      if (!ok) {
        return { status: 400, data: { success: false, error: '当前状态无法取消/跳过' } };
      }
      ctx.commentsRepo.updateStatus(existing.steam_comment_id, 'skipped', {
        error_message: 'MANUALLY_CANCELLED_BY_USER'
      });
      ctx.logger.info('TASK_MANUAL_CANCEL_VIA_API', { taskId, steamCommentId: existing.steam_comment_id });
      return { status: 200, data: { success: true, message: '已跳过/取消该回复任务' } };
    }

    if (action === 'mark-replied') {
      const ok = ctx.replyTasksRepo.markTaskManuallyReplied(taskId);
      if (!ok) {
        return { status: 400, data: { success: false, error: '标记失败' } };
      }
      const nowIso = new Date().toISOString();
      ctx.commentsRepo.updateStatus(existing.steam_comment_id, 'replied', {
        replied_at: nowIso,
        error_message: null as any
      });
      ctx.logger.info('TASK_MARKED_REPLIED_VIA_API', { taskId, steamCommentId: existing.steam_comment_id });
      return { status: 200, data: { success: true, message: '已手动标记为已回复' } };
    }

    if (action === 'edit') {
      const nextText = typeof body?.replyText === 'string' ? body.replyText.trim() : '';
      if (!nextText) {
        return { status: 400, data: { success: false, error: '回复内容不能为空' } };
      }
      if (Array.from(nextText).length > 500) {
        return { status: 400, data: { success: false, error: '回复内容长度不能超过 500 字' } };
      }
      const ok = ctx.replyTasksRepo.updateTaskReplyText(taskId, nextText);
      if (!ok) {
        return { status: 400, data: { success: false, error: '已发送的任务无法修改回复内容' } };
      }
      ctx.db
        .prepare('UPDATE comments SET reply = ?, updated_at = ? WHERE steam_comment_id = ?')
        .run(nextText, new Date().toISOString(), existing.steam_comment_id);
      ctx.logger.info('TASK_REPLY_EDITED_VIA_API', { taskId, textLength: nextText.length });
      return { status: 200, data: { success: true, message: '回复内容已更新', replyText: nextText } };
    }
  }

  // -------------------------------------------------------------
  // 2. AI Learned Phrases Management: /api/phrases
  // -------------------------------------------------------------
  if (pathname === '/api/phrases' && method === 'GET') {
    const learner = ctx.scheduler?.learner || new AiLearner();
    learner.load();
    const phrases = learner.getPhrases();
    return { status: 200, data: { success: true, count: phrases.length, phrases } };
  }

  if (pathname === '/api/phrases/toggle' && method === 'POST') {
    const target = String(body?.normalized || body?.phrase || '').trim();
    const status = body?.status === 'stable' ? 'stable' : 'candidate';
    if (!target) {
      return { status: 400, data: { success: false, error: 'phrase is required' } };
    }
    const learner = ctx.scheduler?.learner || new AiLearner();
    const updated = learner.setPhraseStatus(target, status);
    if (!updated) {
      return { status: 404, data: { success: false, error: '短语不存在' } };
    }
    if (ctx.scheduler?.classifier) {
      ctx.scheduler.classifier.loadPhrases();
    }
    return { status: 200, data: { success: true, phrase: updated } };
  }

  if ((pathname === '/api/phrases' && method === 'DELETE') || (pathname === '/api/phrases/delete' && method === 'POST')) {
    const target = String(body?.normalized || body?.phrase || reqUrl.searchParams.get('phrase') || '').trim();
    if (!target) {
      return { status: 400, data: { success: false, error: 'phrase is required' } };
    }
    const learner = ctx.scheduler?.learner || new AiLearner();
    const deleted = learner.deletePhrase(target);
    if (ctx.scheduler?.classifier) {
      ctx.scheduler.classifier.loadPhrases();
    }
    return { status: 200, data: { success: true, deleted } };
  }

  // -------------------------------------------------------------
  // 3. Interaction Users: Frequent Friends, Nicknames, Blacklist & Favorites
  // -------------------------------------------------------------
  if (pathname === '/api/users' && method === 'GET') {
    const filter = reqUrl.searchParams.get('filter') || 'all';
    const limitParam = parseInt(reqUrl.searchParams.get('limit') || '100', 10);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 100;
    const minInterParam = parseInt(
      reqUrl.searchParams.get('minInteractions') || String(ctx.config?.NICKNAME_INFER_MIN_INTERACTIONS ?? 2),
      10
    );
    const minInteractions = Number.isFinite(minInterParam) ? Math.max(1, Math.min(50, minInterParam)) : 2;

    const rawUsers =
      filter === 'blacklisted'
        ? ctx.interactionRepo.listBlacklisted()
        : filter === 'favorites'
          ? ctx.interactionRepo.listFavorites()
          : filter === 'frequent'
            ? ctx.interactionRepo.listFrequent(minInteractions, limit)
            : filter === 'suggested_nicknames'
              ? ctx.interactionRepo.listWithSuggestedNicknames(limit)
              : ctx.interactionRepo.listRecent(limit);

    const users = rawUsers.map((u) => enrichUserRecord(u, nicknameResolver));
    const pendingSuggestionsCount = users.filter((u) => u.inferred_status === 'suggested' && u.inferred_name).length;

    return {
      status: 200,
      data: {
        success: true,
        count: users.length,
        minInteractions,
        pendingSuggestionsCount,
        users
      }
    };
  }

  if (pathname === '/api/users/blacklist' && method === 'POST') {
    const steamId = String(body?.steamId || '').trim();
    if (!steamId || !/^[a-zA-Z0-9_-]{3,40}$/.test(steamId)) {
      return { status: 400, data: { success: false, error: '请提供有效的 SteamID' } };
    }
    const blacklisted = Boolean(body?.blacklisted !== false);
    ctx.interactionRepo.setBlacklisted(steamId, blacklisted, body?.profileUrl, body?.displayName);
    ctx.logger.info('USER_BLACKLIST_UPDATED_VIA_API', { steamId, blacklisted });
    return {
      status: 200,
      data: {
        success: true,
        steamId,
        blacklisted,
        message: blacklisted ? '已加入黑名单（后续留言自动静默跳过）' : '已移出黑名单'
      }
    };
  }

  if (pathname === '/api/users/favorite' && method === 'POST') {
    const steamId = String(body?.steamId || '').trim();
    if (!steamId || !/^[a-zA-Z0-9_-]{3,40}$/.test(steamId)) {
      return { status: 400, data: { success: false, error: '请提供有效的 SteamID' } };
    }
    const favorite = Boolean(body?.favorite !== false);
    ctx.interactionRepo.setFavorite(steamId, favorite, body?.profileUrl, body?.displayName);
    ctx.logger.info('USER_FAVORITE_UPDATED_VIA_API', { steamId, favorite });
    return {
      status: 200,
      data: {
        success: true,
        steamId,
        favorite,
        message: favorite ? '已标记为常客/星标好友' : '已取消星标'
      }
    };
  }

  // -------------------------------------------------------------
  // 4. Friend Nickname Management & Steam Profile-Wall Inference
  // -------------------------------------------------------------
  if (pathname === '/api/users/nickname/set' && method === 'POST') {
    const steamId = String(body?.steamId || '').trim();
    if (!steamId || !/^[a-zA-Z0-9_-]{3,40}$/.test(steamId)) {
      return { status: 400, data: { success: false, error: '请提供有效的 SteamID' } };
    }

    const mode = String(body?.mode || 'manual').trim().toLowerCase();
    const existingUser = ctx.interactionRepo.findBySteamId(steamId);
    const displayName = String(body?.displayName || existingUser?.display_name || '').trim();

    if (mode === 'clear') {
      nicknameRepo.clearPreferredNickname(steamId);
      ctx.logger.info('USER_NICKNAME_CLEARED_VIA_API', { steamId });
      return {
        status: 200,
        data: { success: true, steamId, message: '已清除自定义称呼，将恢复自动识别' }
      };
    }

    if (mode === 'reject_inferred') {
      nicknameRepo.rejectWallInference(steamId);
      ctx.logger.info('USER_NICKNAME_INFERENCE_REJECTED_VIA_API', { steamId });
      return {
        status: 200,
        data: { success: true, steamId, message: '已忽略该主页拟定称呼（后续不会重复自动采纳）' }
      };
    }

    if (mode === 'accept_inferred') {
      const customName = typeof body?.nickname === 'string' && body.nickname.trim() ? body.nickname.trim() : undefined;
      if (customName && Array.from(customName).length > 16) {
        return { status: 400, data: { success: false, error: '称呼长度不能超过 16 个字符' } };
      }
      const ok = nicknameRepo.acceptWallInference(steamId, customName);
      if (!ok) {
        return { status: 400, data: { success: false, error: '未找到可采纳的拟定称呼' } };
      }
      ctx.logger.info('USER_NICKNAME_INFERENCE_ACCEPTED_VIA_API', { steamId, nickname: customName || '(inferred)' });
      return {
        status: 200,
        data: { success: true, steamId, message: '已采纳主页拟定称呼，后续问候与 AI 回复将优先使用' }
      };
    }

    // Default: manual override
    const rawNick = typeof body?.nickname === 'string' ? body.nickname.trim() : '';
    if (!rawNick) {
      return { status: 400, data: { success: false, error: '请输入有效的称呼内容' } };
    }
    if (Array.from(rawNick).length > 16 || /[\r\n]/.test(rawNick)) {
      return { status: 400, data: { success: false, error: '称呼长度须在 1~16 字以内且不可包含换行' } };
    }
    nicknameRepo.setManualNickname(steamId, rawNick, displayName);
    ctx.logger.info('USER_NICKNAME_MANUAL_SET_VIA_API', { steamId, nickname: rawNick });
    return {
      status: 200,
      data: {
        success: true,
        steamId,
        nickname: rawNick,
        message: `已将称呼设为「${rawNick}」（手动备注优先级最高）`
      }
    };
  }

  if (pathname === '/api/users/nickname/infer' && method === 'POST') {
    const steamId = String(body?.steamId || '').trim();
    if (!steamId || !/^[a-zA-Z0-9_-]{3,40}$/.test(steamId)) {
      return { status: 400, data: { success: false, error: '请提供有效的 SteamID' } };
    }
    const inferrer: WallNicknameInferrer | undefined = ctx.scheduler?.wallNicknameInferrer;
    if (!inferrer) {
      return { status: 503, data: { success: false, error: '主页称呼拟定服务暂不可用（调度器未初始化）' } };
    }

    const userRow = ctx.interactionRepo.findBySteamId(steamId);
    const profileUrl = String(body?.profileUrl || userRow?.profile_url || '').trim();
    const displayName = String(body?.displayName || userRow?.display_name || '').trim();
    const useAi = body?.useAi !== undefined ? Boolean(body.useAi) : Boolean(ctx.config?.DEEPSEEK_API_KEY);
    const autoApply = body?.autoApply !== undefined ? Boolean(body.autoApply) : ctx.config?.NICKNAME_INFER_AUTO_APPLY !== false;

    const result = await inferrer.inferForUser({
      steamId,
      profileUrl,
      displayName,
      useAi,
      autoApply,
      force: true
    });

    if (!result.ok) {
      return {
        status: 502,
        data: {
          success: false,
          error: `扫描对方主页留言失败: ${result.reason}`,
          result
        }
      };
    }

    const msg = result.found
      ? result.applied
        ? `已根据主页留言自动拟定并生效称呼「${result.nickname}」（置信度 ${Math.round(result.confidence * 100)}%）`
        : `已拟定候选称呼「${result.nickname}」（置信度 ${Math.round(result.confidence * 100)}%），请确认是否采纳`
      : `已完成主页扫描，暂未发现明确一致的专属称呼（${result.reason}）`;

    return {
      status: 200,
      data: {
        success: true,
        message: msg,
        result
      }
    };
  }

  if (pathname === '/api/users/nickname/infer-batch' && method === 'POST') {
    const inferrer: WallNicknameInferrer | undefined = ctx.scheduler?.wallNicknameInferrer;
    if (!inferrer) {
      return { status: 503, data: { success: false, error: '主页称呼拟定服务暂不可用（调度器未初始化）' } };
    }

    const limitParam = parseInt(String(body?.limit ?? 5), 10);
    const maxBatch = Number.isFinite(limitParam) ? Math.max(1, Math.min(10, limitParam)) : 5;
    const minInterParam = parseInt(
      String(body?.minInteractions ?? ctx.config?.NICKNAME_INFER_MIN_INTERACTIONS ?? 2),
      10
    );
    const minInteractions = Number.isFinite(minInterParam) ? Math.max(1, Math.min(50, minInterParam)) : 2;
    const cooldownDays = Math.max(1, ctx.config?.NICKNAME_INFER_COOLDOWN_DAYS ?? 14);
    const force = Boolean(body?.force);
    const useAi = body?.useAi !== undefined ? Boolean(body.useAi) : Boolean(ctx.config?.DEEPSEEK_API_KEY);
    const autoApply = ctx.config?.NICKNAME_INFER_AUTO_APPLY !== false;

    const frequentUsers = ctx.interactionRepo.listFrequent(minInteractions, 50);
    const targets = frequentUsers
      .filter((u) => force || inferrer.shouldAutoInfer(u.steam_id, cooldownDays))
      .slice(0, maxBatch);

    const results: Array<{
      steamId: string;
      displayName: string;
      found: boolean;
      nickname: string | null;
      confidence: number;
      applied: boolean;
      reason: string;
    }> = [];

    for (const u of targets) {
      const res = await inferrer.inferForUser({
        steamId: u.steam_id,
        profileUrl: u.profile_url,
        displayName: u.display_name || '',
        useAi,
        autoApply,
        force,
        cooldownDays
      });
      results.push({
        steamId: u.steam_id,
        displayName: u.display_name || u.steam_id,
        found: res.found,
        nickname: res.nickname,
        confidence: res.confidence,
        applied: res.applied,
        reason: res.reason
      });
      // Polite spacing between Steam profile wall fetches
      if (targets.length > 1) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    const foundCount = results.filter((r) => r.found).length;
    const appliedCount = results.filter((r) => r.applied).length;

    return {
      status: 200,
      data: {
        success: true,
        scannedCount: results.length,
        foundCount,
        appliedCount,
        message:
          results.length === 0
            ? '当前没有待扫描的新常互评好友（均已有备注或处于冷却期内）'
            : `已扫描 ${results.length} 位常互评好友主页，成功拟定 ${foundCount} 个称呼（自动生效 ${appliedCount} 个）`,
        results
      }
    };
  }

  return null;
}

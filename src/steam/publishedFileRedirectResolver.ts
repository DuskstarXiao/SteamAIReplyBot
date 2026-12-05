import { InteractionUsersRepository } from '../db/repositories/interactionUsers';
import { Logger } from '../utils/logger';
import { PublishedFileMeta, SteamHttpClient } from './steamHttpClient';

export interface RedirectBoardResolution {
  found: boolean;
  board?: PublishedFileMeta;
  source?: 'cache' | 'self_comment' | 'profile_summary' | 'profile_showcase';
  reason: string;
}

export interface RedirectResolverDeps {
  httpClient: Pick<
    SteamHttpClient,
    'fetchProfileRedirectCandidateFileIds' | 'inspectPublishedFile'
  >;
  interactionRepo?: InteractionUsersRepository;
  logger: Logger;
  getBotSteamId64?: () => string | null;
}

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Resolves an alternative Steam Artwork / Screenshot / PublishedFile comment board
 * when a target user's Steam profile comments are restricted/disabled.
 *
 * Security invariants:
 *  - Strictly blocks redirecting to the bot's own published files (self-reply protection).
 *  - By default (`requireSameOwner = true`), verifies `board.ownerSteamId64 === targetSteamId64`
 *    so links to third-party items can never hijack replies.
 *  - Confirms `board.commentsOpen === true` before returning a board.
 */
export class PublishedFileRedirectResolver {
  constructor(private deps: RedirectResolverDeps) {}

  public async resolveForRestrictedProfile(
    targetSteamId64: string,
    targetProfileUrl: string,
    opts?: { requireSameOwner?: boolean; bypassCache?: boolean }
  ): Promise<RedirectBoardResolution> {
    const requireSameOwner = opts?.requireSameOwner !== false;
    const botSteamId = this.deps.getBotSteamId64 ? this.deps.getBotSteamId64() : null;

    // 1. Check fresh cached redirect board on interaction_users (re-inspect live to fetch fresh extended_data & confirm still open)
    if (!opts?.bypassCache && this.deps.interactionRepo) {
      try {
        const user = this.deps.interactionRepo.findBySteamId(targetSteamId64);
        if (user?.redirect_board_file_id && user.redirect_board_checked_at) {
          const ageMs = Date.now() - new Date(user.redirect_board_checked_at).getTime();
          if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < CACHE_TTL_MS) {
            const inspected = await this.deps.httpClient.inspectPublishedFile(user.redirect_board_file_id);
            const verified = this.validateInspectedBoard(inspected, targetSteamId64, botSteamId, requireSameOwner);
            if (verified.ok && inspected) {
              return {
                found: true,
                board: inspected,
                source: 'cache',
                reason: `Cached verified PublishedFile #${inspected.publishedFileId}`
              };
            }
            // Cached board became invalid/closed -> clear stale cache and rediscover
            this.deps.interactionRepo.setRedirectBoardCache(targetSteamId64, null);
          }
        }
      } catch {}
    }

    // 2. Discover candidate PublishedFile IDs from target's self-authored comments / summary / showcase
    const candidates = await this.deps.httpClient.fetchProfileRedirectCandidateFileIds(
      targetSteamId64,
      targetProfileUrl
    );
    if (!candidates || candidates.length === 0) {
      return {
        found: false,
        reason: 'NO_SHAREDFILE_LINK_FOUND_ON_RESTRICTED_PROFILE'
      };
    }

    let lastRejectReason = 'NO_VALID_OPEN_PUBLISHED_FILE';
    // Cap inspections at 3 candidates to stay polite to Steam
    for (const cand of candidates.slice(0, 3)) {
      const inspected = await this.deps.httpClient.inspectPublishedFile(cand.fileId);
      const check = this.validateInspectedBoard(inspected, targetSteamId64, botSteamId, requireSameOwner);
      if (check.ok && inspected) {
        if (this.deps.interactionRepo) {
          this.deps.interactionRepo.setRedirectBoardCache(targetSteamId64, {
            url: inspected.url,
            ownerSteamId: inspected.ownerSteamId64,
            publishedFileId: inspected.publishedFileId,
            title: inspected.title
          });
        }
        this.deps.logger.info('PROFILE_REDIRECT_PUBLISHED_FILE_RESOLVED', {
          targetSteamId64,
          source: cand.source,
          publishedFileId: inspected.publishedFileId,
          ownerSteamId64: inspected.ownerSteamId64,
          title: inspected.title
        });
        return {
          found: true,
          board: inspected,
          source: cand.source,
          reason: `Resolved PublishedFile #${inspected.publishedFileId} from ${cand.source}`
        };
      }
      lastRejectReason = check.reason;
      this.deps.logger.info('PROFILE_REDIRECT_CANDIDATE_REJECTED', {
        targetSteamId64,
        fileId: cand.fileId,
        source: cand.source,
        reason: check.reason
      });
    }

    return {
      found: false,
      reason: lastRejectReason
    };
  }

  private validateInspectedBoard(
    board: PublishedFileMeta | null,
    targetSteamId64: string,
    botSteamId: string | null,
    requireSameOwner: boolean
  ): { ok: boolean; reason: string } {
    if (!board) {
      return { ok: false, reason: 'PUBLISHED_FILE_INSPECT_FAILED' };
    }
    if (botSteamId && board.ownerSteamId64 === botSteamId) {
      return { ok: false, reason: 'SELF_PUBLISHED_FILE_BLOCKED' };
    }
    if (requireSameOwner && board.ownerSteamId64 !== targetSteamId64) {
      return {
        ok: false,
        reason: `OWNER_MISMATCH: expected ${targetSteamId64}, got ${board.ownerSteamId64}`
      };
    }
    if (!board.commentsOpen) {
      return { ok: false, reason: 'PUBLISHED_FILE_COMMENTS_CLOSED' };
    }
    return { ok: true, reason: 'OK' };
  }
}

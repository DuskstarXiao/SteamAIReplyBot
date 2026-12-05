import * as crypto from 'crypto';
import { SteamBrowserManager } from './browser';
import { Logger } from '../utils/logger';
import { SteamSessionManager } from './session';
import { SteamCommentTransport } from './transport/steamCommentTransport';
import { SteamSendErrorClassifier } from './transport/steamSendErrorClassifier';
import { SteamSendVerifier, VerifyCommentOptions, PageVerificationResult } from './transport/steamSendVerifier';
import { CommentMonitor } from './commentMonitor';
import { SteamHttpClient, PublishedFileMeta } from './steamHttpClient';
import type { PublishedFileRedirectResolver } from './publishedFileRedirectResolver';

export function computeReplyFingerprint(arg1: string, arg2: string, arg3?: string): string {
  let authorSteamId = '';
  let targetSteamId = '';
  let text = '';
  if (arg3 !== undefined) {
    authorSteamId = arg1 || '';
    targetSteamId = arg2 || '';
    text = arg3 || '';
  } else {
    targetSteamId = arg1 || '';
    text = arg2 || '';
  }
  const clean = (text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const raw = `${authorSteamId}:${targetSteamId}:${clean}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export type SendConfirmationStatus =
  | 'CONFIRMED_NOT_SENT'
  | 'CONFIRMED_SENT'
  | 'SENT_MODERATION_PENDING'
  | 'TARGET_REJECTION_CONFIRMED'
  | 'TRANSIENT_COMMENT_REJECTION'
  | 'SEND_RESULT_UNCERTAIN';

export type SendResultStatus =
  | SendConfirmationStatus
  | 'SUCCESS'
  | 'ALREADY_SENT'
  | 'MODERATION_PENDING'
  | 'RATE_LIMITED'
  | 'TARGET_REJECTED'
  | 'PERMISSION_DENIED'
  | 'SESSION_INVALID'
  | 'FAILED'
  | 'FAILED_RETRYABLE'
  | 'UNCERTAIN';

export type SendFailureClass =
  | 'TRANSPORT_PRE_SEND_FAILURE'
  | 'TRANSPORT_POST_ATTEMPTED_UNKNOWN'
  | 'BUSINESS_TARGET_REJECTION'
  | 'RATE_LIMIT'
  | 'MODERATION_PENDING'
  | 'SESSION_INVALID'
  | 'UNKNOWN';

export interface SendResult {
  status: SendResultStatus;
  confirmationStatus?: SendConfirmationStatus;
  message?: string;
  commentId?: string;
  failureClass?: SendFailureClass;
  postAttempted?: boolean;
  transportPhase?: 'CONNECT' | 'PAGE_PREPARE' | 'POST_DISPATCH' | 'POST_RESPONSE' | 'VERIFY';
  errorCode?: string;
  httpStatus?: number;
  latencyMs?: number;
  resolvedTargetUrl?: string;
  resolvedTargetType?: 'profile' | 'published_file';
  resolvedTargetTitle?: string;
}

export interface CommentSenderOptions {
  sendMethod?: 'hybrid' | 'dom';
  navigationTimeoutMs?: number;
}

export class CommentSender {
  private sendMethod: 'hybrid' | 'dom';
  private navigationTimeoutMs: number;
  private transport: SteamCommentTransport;
  private verifier: SteamSendVerifier;
  private mySteamId?: string;
  private httpClient: SteamHttpClient | null = null;
  private shouldUseHttpEngineFn: (() => boolean) | null = null;
  private redirectResolver: PublishedFileRedirectResolver | null = null;
  private redirectConfigFn: (() => { enabled: boolean; requireSameOwner: boolean }) | null = null;
  private lastHttpTransportDiag: any = null;
  private lastHttpVerifyDiag: any = null;

  constructor(
    private browserManager: SteamBrowserManager,
    private myProfileUrl: string,
    private logger: Logger,
    options?: CommentSenderOptions
  ) {
    this.sendMethod = options?.sendMethod || (process.env.SEND_METHOD === 'dom' ? 'dom' : 'hybrid');
    this.navigationTimeoutMs = Math.max(10000, options?.navigationTimeoutMs ?? 35000);
    this.transport = new SteamCommentTransport(logger);
    this.verifier = new SteamSendVerifier(myProfileUrl, logger);
    const m = myProfileUrl.match(/\/profiles\/(\d{17})/);
    if (m) {
      this.mySteamId = m[1];
      this.verifier.setBotSteamId(m[1]);
    }
  }

  public setHttpClient(client: SteamHttpClient | null, shouldUseHttpEngine?: () => boolean): void {
    this.httpClient = client;
    this.shouldUseHttpEngineFn = shouldUseHttpEngine || null;
  }

  public setRedirectResolver(
    resolver: PublishedFileRedirectResolver | null,
    configFn?: () => { enabled: boolean; requireSameOwner: boolean }
  ): void {
    this.redirectResolver = resolver;
    this.redirectConfigFn = configFn || null;
  }

  public setMyProfileUrl(url: string, steamId64?: string): void {
    this.myProfileUrl = url || '';
    const m = this.myProfileUrl.match(/\/profiles\/(\d{17})/);
    const id = steamId64 || (m ? m[1] : undefined);
    if (id && /^\d{17}$/.test(id)) {
      this.mySteamId = id;
      this.verifier.setBotSteamId(id);
    }
  }

  private isUsingHttpEngine(): boolean {
    if (!this.httpClient) return false;
    if (this.shouldUseHttpEngineFn) return Boolean(this.shouldUseHttpEngineFn());
    return this.httpClient.isAuthenticatedReady();
  }

  public getLastTransportDiagnostic() {
    if (this.isUsingHttpEngine() && this.lastHttpTransportDiag) {
      return this.lastHttpTransportDiag;
    }
    return this.transport && typeof this.transport.getLastTransportDiagnostic === 'function'
      ? this.transport.getLastTransportDiagnostic()
      : null;
  }

  public getLastVerifyDiagnostic() {
    if (this.isUsingHttpEngine() && this.lastHttpVerifyDiag) {
      return this.lastHttpVerifyDiag;
    }
    return this.verifier && typeof this.verifier.getLastVerifyDiagnostic === 'function'
      ? this.verifier.getLastVerifyDiagnostic()
      : null;
  }

  public static normalizeUrl(url: string): string {
    return url.replace(/\/+$/, '').toLowerCase();
  }

  private static async raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      });
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async closePageSafely(page: any, label: string = 'SENDER_PAGE_CLOSE'): Promise<void> {
    if (!page || typeof page.close !== 'function') return;
    try {
      await CommentSender.raceWithTimeout(page.close().catch(() => {}), 3000, label);
    } catch {
      // Ignore close timeout
    }
  }

  private async extractSteamIdFromProfileDom(page: any): Promise<{ steamId: string; source: string } | null> {
    return await CommentSender.raceWithTimeout(
      page.evaluate(() => {
        // (a) Profile data object: window.g_rgProfileData.steamid
        const profileData = (window as any).g_rgProfileData;
        if (profileData && profileData.steamid && /^\d{17}$/.test(String(profileData.steamid).trim())) {
          return { steamId: String(profileData.steamid).trim(), source: 'g_rgProfileData' };
        }

        // (b) Comment thread form ID: commentthread_Profile_7656119..._form
        const form = document.querySelector('form[id^="commentthread_Profile_"]');
        if (form && form.id) {
          const m = form.id.match(/commentthread_Profile_(\d{17})_/);
          if (m) return { steamId: m[1], source: 'commentthread_form_id' };
        }

        // (c) data-miniprofile on profile page
        const miniEl = document.querySelector('.responsive_status_info [data-miniprofile], .profile_header_content [data-miniprofile], [data-miniprofile]');
        const mini = miniEl ? miniEl.getAttribute('data-miniprofile') : null;
        if (mini) {
          const trimmed = mini.trim();
          if (/^\d{17}$/.test(trimmed)) {
            return { steamId: trimmed, source: 'dom_miniprofile_64' };
          }
          if (/^\d{1,10}$/.test(trimmed)) {
            try {
              const id64 = (76561197960265728n + BigInt(trimmed)).toString();
              if (/^\d{17}$/.test(id64)) {
                return { steamId: id64, source: 'dom_miniprofile_account_id' };
              }
            } catch {
              // ignore
            }
          }
        }

        // (d) Canonical profile links or action links containing 17-digit steamid
        const profileLinks = Array.from(document.querySelectorAll('a[href*="/profiles/"]'));
        for (const a of profileLinks) {
          const href = a.getAttribute('href') || '';
          const m = href.match(/\/profiles\/(\d{17})/);
          if (m) {
            return { steamId: m[1], source: 'dom_profile_link' };
          }
        }

        return null;
      }),
      15000,
      'EXTRACT_PROFILE_STEAMID'
    );
  }

  /**
   * Resolves a 17-digit SteamID64 from a Steam profile URL (including vanity /id/... URLs).
   * Returns null on failure without throwing so callers can handle missing IDs safely.
   */
  public async resolveSteamIdFromProfile(targetProfileUrl: string): Promise<string | null> {
    if (!targetProfileUrl) return null;
    const directMatch = targetProfileUrl.match(/\/profiles\/(\d{17})/);
    if (directMatch) return directMatch[1];

    // V2.0: Resolve vanity URL via lightweight Steam XML/HTTP first (zero browser overhead)
    if (this.httpClient) {
      try {
        const resolved = await this.httpClient.resolveVanityToSteamId64(targetProfileUrl);
        if (resolved && /^\d{17}$/.test(resolved)) {
          return resolved;
        }
      } catch {}
      if (this.isUsingHttpEngine()) {
        return null;
      }
    }

    let page: any = null;
    try {
      page = await this.browserManager.openEphemeralPage();
      await page.goto(targetProfileUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 20000
      });
      const domResult = await this.extractSteamIdFromProfileDom(page);
      if (domResult && domResult.steamId && /^\d{17}$/.test(domResult.steamId)) {
        return domResult.steamId;
      }
      return null;
    } catch (e: any) {
      this.logger.warn('RESOLVE_STEAMID_FROM_PROFILE_FAILED', {
        targetProfileUrl,
        error: e?.message || String(e)
      });
      return null;
    } finally {
      await this.closePageSafely(page, 'RESOLVE_STEAMID_PAGE_CLOSE');
    }
  }

  public async sendReply(
    targetProfileUrl: string,
    replyText: string,
    targetSteamId?: string
  ): Promise<SendResult> {
    // 1. Mandatory Target Direction Enforcement
    const effectiveMyUrl = this.myProfileUrl || this.httpClient?.getStoredSession()?.profileUrl || '';
    const normTarget = CommentSender.normalizeUrl(targetProfileUrl);
    const normMy = effectiveMyUrl ? CommentSender.normalizeUrl(effectiveMyUrl) : '';

    if (normMy && normTarget === normMy) {
      this.logger.error('TARGET_DIRECTION_VIOLATION', {
        reason: 'Attempted to post reply on own profile. Operation strictly blocked!',
        targetProfileUrl
      });
      return {
        status: 'FAILED_RETRYABLE',
        confirmationStatus: 'CONFIRMED_NOT_SENT',
        message: 'Forbidden: Target profile is identical to own profile.'
      };
    }

    let primaryResult: SendResult;
    if (this.httpClient && this.isUsingHttpEngine() && this.sendMethod !== 'dom') {
      primaryResult = await this.sendReplyViaPureHttp(targetProfileUrl, replyText, targetSteamId);
    } else if (this.sendMethod === 'dom') {
      primaryResult = await this.sendReplyViaDom(targetProfileUrl, replyText);
    } else {
      primaryResult = await this.sendReplyViaHybrid(targetProfileUrl, replyText, targetSteamId);
    }

    // V2.2 Feature 1: When target profile comments are restricted, attempt verified PublishedFile (Artwork/Screenshot) fallback
    const isRestrictedRejection =
      primaryResult.status === 'TARGET_REJECTED' ||
      primaryResult.confirmationStatus === 'TARGET_REJECTION_CONFIRMED';
    const redirectCfg = this.redirectConfigFn
      ? this.redirectConfigFn()
      : { enabled: true, requireSameOwner: true };

    if (
      isRestrictedRejection &&
      redirectCfg.enabled &&
      this.redirectResolver &&
      this.httpClient &&
      this.httpClient.isAuthenticatedReady()
    ) {
      try {
        let resolvedId =
          targetSteamId && /^\d{17}$/.test(targetSteamId.trim()) ? targetSteamId.trim() : '';
        if (!resolvedId) {
          resolvedId = (await this.resolveSteamIdFromProfile(targetProfileUrl)) || '';
        }
        if (resolvedId) {
          const redirectRes = await this.redirectResolver.resolveForRestrictedProfile(
            resolvedId,
            targetProfileUrl,
            { requireSameOwner: redirectCfg.requireSameOwner }
          );
          if (redirectRes.found && redirectRes.board) {
            this.logger.info('SEND_REDIRECTED_TO_PUBLISHED_FILE', {
              targetProfileUrl,
              targetSteamId: resolvedId,
              publishedFileId: redirectRes.board.publishedFileId,
              publishedFileUrl: redirectRes.board.url,
              title: redirectRes.board.title,
              source: redirectRes.source
            });
            return await this.sendReplyToPublishedFile(redirectRes.board, replyText);
          }
          this.logger.info('SEND_REDIRECT_PUBLISHED_FILE_UNAVAILABLE', {
            targetProfileUrl,
            targetSteamId: resolvedId,
            reason: redirectRes.reason
          });
        }
      } catch (redirectErr: any) {
        this.logger.warn('SEND_REDIRECT_PUBLISHED_FILE_ERROR', {
          targetProfileUrl,
          error: redirectErr?.message || String(redirectErr)
        });
      }
    }

    if (!primaryResult.resolvedTargetUrl) {
      primaryResult.resolvedTargetUrl = targetProfileUrl;
      primaryResult.resolvedTargetType = 'profile';
    }
    return primaryResult;
  }

  /**
   * Posts and verifies a comment on a Steam PublishedFile (Artwork / Screenshot / Workshop) board via pure HTTP.
   */
  public async sendReplyToPublishedFile(
    board: PublishedFileMeta,
    replyText: string
  ): Promise<SendResult> {
    const sendStartedAt = Date.now();
    const httpClient = this.httpClient;
    if (!httpClient) {
      return {
        status: 'FAILED_RETRYABLE',
        confirmationStatus: 'CONFIRMED_NOT_SENT',
        message: 'HTTP client unavailable for PublishedFile comment send'
      };
    }

    const stored = httpClient.getStoredSession();
    const botSteamId = this.mySteamId || stored?.steamId64;
    const botProfileUrl = this.myProfileUrl || stored?.profileUrl || '';

    if (botSteamId && board.ownerSteamId64 === botSteamId) {
      return {
        status: 'TARGET_REJECTED',
        confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
        message: 'Forbidden: PublishedFile owner matches own SteamID64.'
      };
    }

    try {
      const postAttemptedAt = Date.now();
      const transportRes = await httpClient.postPublishedFileComment(
        board.ownerSteamId64,
        board.publishedFileId,
        replyText,
        { extendedData: board.extendedData, feature2: board.feature2 }
      );
      this.lastHttpTransportDiag = {
        method: 'pure_http_published_file',
        endpoint: `/comment/PublishedFile_Public/post/${board.ownerSteamId64}/${board.publishedFileId}/`,
        httpStatus: transportRes.httpStatus,
        networkError: transportRes.networkError,
        sessionIdFound: transportRes.sessionIdFound,
        rawResponsePreview: (transportRes.rawResponseText || '').slice(0, 400),
        timestamp: new Date().toISOString()
      };

      const classified = SteamSendErrorClassifier.classify(transportRes);
      const latencyMs = Date.now() - sendStartedAt;
      const targetMeta = {
        resolvedTargetUrl: board.url,
        resolvedTargetType: 'published_file' as const,
        resolvedTargetTitle: board.title
      };

      if (classified.status === 'POTENTIAL_SESSION_INVALID') {
        return {
          status: 'SESSION_INVALID',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'SESSION_INVALID',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message,
          latencyMs,
          ...targetMeta
        };
      }

      if (classified.status === 'RATE_LIMITED') {
        return {
          status: 'RATE_LIMITED',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'RATE_LIMIT',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message,
          latencyMs,
          ...targetMeta
        };
      }

      if (classified.status === 'REGION_BLOCKED') {
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'TRANSPORT_PRE_SEND_FAILURE',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          errorCode: 'REGION_BLOCKED',
          message: classified.message || 'Steam 讨论区在当前节点地区不可用，请切换海外 Clash 节点',
          latencyMs,
          ...targetMeta
        };
      }

      if (classified.status === 'DUPLICATE') {
        return {
          status: 'ALREADY_SENT',
          confirmationStatus: 'CONFIRMED_SENT',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: `已跳转至对方作品《${board.title}》（已有重复留言）`,
          latencyMs,
          ...targetMeta
        };
      }

      if (classified.status === 'TARGET_REJECTED' || classified.status === 'TARGET_REJECTION_CANDIDATE') {
        return {
          status: 'TARGET_REJECTED',
          confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
          failureClass: 'BUSINESS_TARGET_REJECTION',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: `对方主页与作品《${board.title}》均不可留言 (${classified.message || 'TARGET_REJECTED'})`,
          latencyMs,
          ...targetMeta
        };
      }

      if (classified.status === 'SUCCESS' || classified.status === 'NETWORK_ERROR') {
        const verifyOpts: VerifyCommentOptions = {
          expectedText: replyText,
          parsedCommentId: classified.parsedCommentId,
          botSteamId,
          botProfileUrl,
          targetSteamId: board.ownerSteamId64,
          targetProfileUrl: board.url,
          postAttemptedAt
        };
        let verifyRes = await httpClient.verifyCommentOnPublishedFile(
          board.ownerSteamId64,
          board.publishedFileId,
          verifyOpts,
          15
        );
        if (verifyRes.result === 'NOT_FOUND' || verifyRes.result === 'VERIFY_FAILED') {
          await new Promise((r) => setTimeout(r, 1500));
          verifyRes = await httpClient.verifyCommentOnPublishedFile(
            board.ownerSteamId64,
            board.publishedFileId,
            verifyOpts,
            18
          );
        }
        this.lastHttpVerifyDiag = { ...verifyRes, method: 'pure_http_published_file', timestamp: new Date().toISOString() };

        if (verifyRes.result === 'FOUND') {
          this.logger.info('SEND_PUBLISHED_FILE_VERIFIED', {
            publishedFileId: board.publishedFileId,
            publishedFileUrl: board.url,
            ownerSteamId: board.ownerSteamId64,
            title: board.title,
            commentId: classified.parsedCommentId
          });
          return {
            status: 'SUCCESS',
            confirmationStatus: 'CONFIRMED_SENT',
            commentId: classified.parsedCommentId,
            postAttempted: true,
            httpStatus: transportRes.httpStatus,
            message: `主页禁评，已自动跳转至对方作品《${board.title}》留言并校验上墙`,
            latencyMs: Date.now() - sendStartedAt,
            ...targetMeta
          };
        }
        if (verifyRes.result === 'MODERATION_PENDING') {
          return {
            status: 'MODERATION_PENDING',
            confirmationStatus: 'SENT_MODERATION_PENDING',
            failureClass: 'MODERATION_PENDING',
            commentId: classified.parsedCommentId,
            postAttempted: true,
            httpStatus: transportRes.httpStatus,
            message: `已跳转至对方作品《${board.title}》提交留言，等待 Steam 自动审核`,
            latencyMs: Date.now() - sendStartedAt,
            ...targetMeta
          };
        }
        return {
          status: 'UNCERTAIN',
          confirmationStatus: 'SEND_RESULT_UNCERTAIN',
          failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
          commentId: classified.parsedCommentId,
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: `作品《${board.title}》提交后校验状态为 ${verifyRes.result}`,
          latencyMs: Date.now() - sendStartedAt,
          ...targetMeta
        };
      }

      return {
        status: classified.status === 'STEAM_TRANSIENT_ERROR' ? 'FAILED_RETRYABLE' : 'UNCERTAIN',
        confirmationStatus:
          classified.status === 'STEAM_TRANSIENT_ERROR' && transportRes.httpStatus >= 400
            ? 'CONFIRMED_NOT_SENT'
            : 'SEND_RESULT_UNCERTAIN',
        postAttempted: true,
        httpStatus: transportRes.httpStatus,
        message: classified.message || `PublishedFile HTTP_${transportRes.httpStatus}`,
        latencyMs,
        ...targetMeta
      };
    } catch (err: any) {
      return {
        status: 'UNCERTAIN',
        confirmationStatus: 'SEND_RESULT_UNCERTAIN',
        failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
        postAttempted: true,
        message: err?.message || String(err),
        latencyMs: Date.now() - sendStartedAt,
        resolvedTargetUrl: board.url,
        resolvedTargetType: 'published_file',
        resolvedTargetTitle: board.title
      };
    }
  }

  /**
   * V2.0 Primary Send Mechanism: Pure Node HTTP POST + Live Render API Verification (zero browser).
   */
  private async sendReplyViaPureHttp(
    targetProfileUrl: string,
    replyText: string,
    targetSteamId?: string
  ): Promise<SendResult> {
    const sendStartedAt = Date.now();
    const httpClient = this.httpClient!;
    const stored = httpClient.getStoredSession();
    const botSteamId = this.mySteamId || stored?.steamId64;
    const botProfileUrl = this.myProfileUrl || stored?.profileUrl || '';

    this.logger.info('SEND_ATTEMPT', {
      targetProfileUrl,
      targetSteamId,
      textLength: replyText.length,
      method: 'pure_http',
      sendStartedAt
    });

    try {
      let resolvedTargetId =
        targetSteamId && /^\d{17}$/.test(targetSteamId.trim()) ? targetSteamId.trim() : '';
      if (!resolvedTargetId) {
        resolvedTargetId = (await httpClient.resolveVanityToSteamId64(targetProfileUrl)) || '';
      }
      if (!resolvedTargetId) {
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'TRANSPORT_PRE_SEND_FAILURE',
          postAttempted: false,
          transportPhase: 'PAGE_PREPARE',
          message: 'Failed to resolve 17-digit SteamID64 for target profile via HTTP',
          latencyMs: Date.now() - sendStartedAt
        };
      }

      if (botSteamId && resolvedTargetId === botSteamId) {
        this.logger.error('TARGET_DIRECTION_VIOLATION', {
          reason: 'Resolved target SteamID64 matches own SteamID64. Self-reply blocked!',
          targetProfileUrl,
          targetSteamId: resolvedTargetId
        });
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'BUSINESS_TARGET_REJECTION',
          postAttempted: false,
          message: 'Forbidden: Target SteamID64 is identical to own SteamID64.'
        };
      }

      const postAttemptedAt = Date.now();
      const transportRes = await httpClient.postProfileComment(resolvedTargetId, replyText, targetProfileUrl);
      this.lastHttpTransportDiag = {
        method: 'pure_http',
        endpoint: `/comment/Profile/post/${resolvedTargetId}/-1/`,
        httpStatus: transportRes.httpStatus,
        networkError: transportRes.networkError,
        sessionIdFound: transportRes.sessionIdFound,
        rawResponsePreview: (transportRes.rawResponseText || '').slice(0, 400),
        timestamp: new Date().toISOString()
      };

      const classified = SteamSendErrorClassifier.classify(transportRes);
      const latencyMs = Date.now() - sendStartedAt;

      if (classified.status === 'POTENTIAL_SESSION_INVALID') {
        this.logger.warn('SEND_HTTP_SESSION_INVALID', { targetProfileUrl, error: classified.message });
        return {
          status: 'SESSION_INVALID',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'SESSION_INVALID',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message,
          latencyMs
        };
      }

      if (classified.status === 'RATE_LIMITED') {
        this.logger.warn('SEND_HTTP_RATE_LIMITED', { targetProfileUrl, error: classified.message });
        return {
          status: 'RATE_LIMITED',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'RATE_LIMIT',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message,
          latencyMs
        };
      }

      if (classified.status === 'REGION_BLOCKED') {
        this.logger.warn('SEND_HTTP_REGION_BLOCKED', { targetProfileUrl, error: classified.message });
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          failureClass: 'TRANSPORT_PRE_SEND_FAILURE',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          errorCode: 'REGION_BLOCKED',
          message: classified.message || 'Steam 讨论区在当前节点地区不可用，请切换海外 Clash 节点',
          latencyMs
        };
      }

      if (classified.status === 'DUPLICATE') {
        return {
          status: 'ALREADY_SENT',
          confirmationStatus: 'CONFIRMED_SENT',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message || 'Duplicate comment already exists on target profile',
          latencyMs
        };
      }

      if (
        classified.status === 'TARGET_REJECTED' ||
        classified.status === 'TARGET_REJECTION_CANDIDATE' ||
        classified.status === 'TARGET_PERMISSION_UNKNOWN'
      ) {
        const restricted = await httpClient.checkProfileCommentRestricted(targetProfileUrl).catch(() => false);
        const isConfirmedRejection = restricted || classified.status === 'TARGET_REJECTED';
        this.logger.warn('SEND_HTTP_TARGET_REJECTED', {
          targetProfileUrl,
          restricted,
          classifiedStatus: classified.status,
          error: classified.message
        });
        return {
          status: isConfirmedRejection ? 'TARGET_REJECTED' : 'FAILED_RETRYABLE',
          confirmationStatus: isConfirmedRejection ? 'TARGET_REJECTION_CONFIRMED' : 'TRANSIENT_COMMENT_REJECTION',
          failureClass: 'BUSINESS_TARGET_REJECTION',
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: classified.message,
          latencyMs
        };
      }

      if (classified.status === 'NETWORK_ERROR') {
        // Network error before any HTTP response could still have reached Steam -> verify once before concluding!
        const verifyRes = await httpClient.verifyCommentOnProfile(resolvedTargetId, {
          expectedText: replyText,
          botSteamId,
          botProfileUrl,
          postAttemptedAt
        });
        this.lastHttpVerifyDiag = { ...verifyRes, method: 'pure_http', timestamp: new Date().toISOString() };
        if (verifyRes.result === 'FOUND') {
          return {
            status: 'SUCCESS',
            confirmationStatus: 'CONFIRMED_SENT',
            postAttempted: true,
            message: 'Verified on target profile after HTTP transport error',
            latencyMs: Date.now() - sendStartedAt
          };
        }
        if (verifyRes.result === 'MODERATION_PENDING') {
          return {
            status: 'MODERATION_PENDING',
            confirmationStatus: 'SENT_MODERATION_PENDING',
            failureClass: 'MODERATION_PENDING',
            postAttempted: true,
            message: 'Awaiting Steam content check after HTTP transport error',
            latencyMs: Date.now() - sendStartedAt
          };
        }
        return {
          status: 'UNCERTAIN',
          confirmationStatus: 'SEND_RESULT_UNCERTAIN',
          failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
          postAttempted: true,
          message: classified.message || transportRes.networkError || 'HTTP network error',
          latencyMs: Date.now() - sendStartedAt
        };
      }

      if (classified.status === 'SUCCESS') {
        const verifyOpts: VerifyCommentOptions = {
          expectedText: replyText,
          parsedCommentId: classified.parsedCommentId,
          botSteamId,
          botProfileUrl,
          targetSteamId: resolvedTargetId,
          targetProfileUrl,
          postAttemptedAt
        };

        let verifyRes = await httpClient.verifyCommentOnProfile(resolvedTargetId, verifyOpts, 15);
        if (verifyRes.result === 'NOT_FOUND' || verifyRes.result === 'VERIFY_FAILED') {
          await new Promise((r) => setTimeout(r, 1500));
          verifyRes = await httpClient.verifyCommentOnProfile(resolvedTargetId, verifyOpts, 18);
        }
        this.lastHttpVerifyDiag = { ...verifyRes, method: 'pure_http', timestamp: new Date().toISOString() };

        if (verifyRes.result === 'FOUND') {
          this.logger.info('SEND_VERIFIED', {
            targetProfileUrl,
            targetSteamId: resolvedTargetId,
            commentId: classified.parsedCommentId,
            method: 'pure_http'
          });
          return {
            status: 'SUCCESS',
            confirmationStatus: 'CONFIRMED_SENT',
            commentId: classified.parsedCommentId,
            postAttempted: true,
            httpStatus: transportRes.httpStatus,
            message: 'Comment posted and verified via pure HTTP',
            latencyMs: Date.now() - sendStartedAt
          };
        }

        if (verifyRes.result === 'MODERATION_PENDING') {
          this.logger.warn('SEND_VERIFY_MODERATION_PENDING', {
            targetProfileUrl,
            commentId: classified.parsedCommentId,
            method: 'pure_http'
          });
          return {
            status: 'MODERATION_PENDING',
            confirmationStatus: 'SENT_MODERATION_PENDING',
            failureClass: 'MODERATION_PENDING',
            commentId: classified.parsedCommentId,
            postAttempted: true,
            httpStatus: transportRes.httpStatus,
            message: 'Comment submitted via pure HTTP and awaiting Steam content check',
            latencyMs: Date.now() - sendStartedAt
          };
        }

        this.logger.warn('SEND_UNCERTAIN', {
          targetProfileUrl,
          verifyResult: verifyRes.result,
          commentId: classified.parsedCommentId,
          method: 'pure_http'
        });
        return {
          status: 'UNCERTAIN',
          confirmationStatus: 'SEND_RESULT_UNCERTAIN',
          failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
          commentId: classified.parsedCommentId,
          postAttempted: true,
          httpStatus: transportRes.httpStatus,
          message: `HTTP POST returned success but live verification returned ${verifyRes.result}`,
          latencyMs: Date.now() - sendStartedAt
        };
      }

      // STEAM_TRANSIENT_ERROR or UNKNOWN_STEAM_ERROR
      const isTransient = classified.status === 'STEAM_TRANSIENT_ERROR';
      return {
        status: isTransient ? 'FAILED_RETRYABLE' : 'UNCERTAIN',
        confirmationStatus:
          isTransient && transportRes.httpStatus >= 400
            ? 'CONFIRMED_NOT_SENT'
            : 'SEND_RESULT_UNCERTAIN',
        failureClass:
          isTransient ? 'TRANSPORT_PRE_SEND_FAILURE' : 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
        postAttempted: true,
        httpStatus: transportRes.httpStatus,
        message: classified.message || `HTTP_${transportRes.httpStatus}`,
        latencyMs
      };
    } catch (err: any) {
      this.logger.error('SEND_HTTP_UNEXPECTED_ERROR', {
        targetProfileUrl,
        error: err?.message || String(err)
      });
      return {
        status: 'UNCERTAIN',
        confirmationStatus: 'SEND_RESULT_UNCERTAIN',
        failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
        postAttempted: true,
        message: err?.message || String(err),
        latencyMs: Date.now() - sendStartedAt
      };
    }
  }

  /**
   * Primary Send Mechanism: Hybrid HTTP POST inside authenticated browser context.
   * Fully decoupled Transport, Classification, and Session Re-check.
   */
  private async sendReplyViaHybrid(
    targetProfileUrl: string,
    replyText: string,
    targetSteamId?: string
  ): Promise<SendResult> {
    const sendStartedAt = Date.now();
    let postAttemptedAt: number | null = null;
    let postAttempted = false;

    this.logger.info('SEND_ATTEMPT', {
      targetProfileUrl,
      targetSteamId,
      textLength: replyText.length,
      method: 'hybrid',
      sendStartedAt
    });

    let page: any = null;

    try {
      // Allow Steam JS (global.js / prototype / CCommentThread / auth_refresh) on send pages
      // so outgoing POST uses a real initialized Steam page instead of a script-stripped page.
      page = await this.browserManager.openEphemeralPage({ allowScripts: true });

      // 1. Navigate to target profile to establish same-origin context and cookies.
      // When fastHtmlFallback is already active (slow CDN network), cap initial goto to 15s
      // so we don't stall 35s on steamstatic.com before issuing the same-origin POST.
      const fastHtmlActive =
        this.browserManager &&
        typeof (this.browserManager as any).isFastHtmlFallbackEnabled === 'function' &&
        (this.browserManager as any).isFastHtmlFallbackEnabled();
      const sendGotoTimeoutMs = fastHtmlActive
        ? Math.min(this.navigationTimeoutMs, 15000)
        : this.navigationTimeoutMs;
      let gotoTimedOutWithHtml = false;
      try {
        await page.goto(targetProfileUrl, {
          waitUntil: 'domcontentloaded',
          timeout: sendGotoTimeoutMs
        });
      } catch (gotoErr: any) {
        const gotoMsg = gotoErr?.message || String(gotoErr);
        const timedOutWithHtml =
          /Timeout|timed out/i.test(gotoMsg) &&
          typeof page?.url === 'function' &&
          page.url().includes('steamcommunity.com');
        if (!timedOutWithHtml) {
          throw gotoErr;
        }
        gotoTimedOutWithHtml = true;
        this.logger.warn('SEND_GOTO_CDN_TIMEOUT_CONTINUE', {
          targetProfileUrl,
          url: page.url(),
          timeoutMs: sendGotoTimeoutMs,
          error: gotoMsg
        });
      }

      // 2. Pre-send session health check
      let sessionCheck = await SteamSessionManager.checkLightweightSession(page);
      this.logger.info('SEND_SESSION_CHECK', {
        targetProfileUrl,
        valid: sessionCheck.valid,
        hasSessionId: sessionCheck.hasSessionId,
        hasLoginCookie: sessionCheck.hasLoginCookie,
        steamId: sessionCheck.steamId
      });

      // Recovery for slow-CDN script stall:
      // If goto timed out on slow external CDN <script> before inline g_steamID ran,
      // checkLightweightSession sees hasLoginCookie=true + steamId=null and falsely reports SESSION_INVALID.
      // Re-open with fast-HTML mode (allowScripts: false) so external CDN JS is skipped and inline g_steamID runs immediately.
      if (gotoTimedOutWithHtml && !sessionCheck.valid && sessionCheck.hasLoginCookie && !sessionCheck.steamId) {
        this.logger.warn('SEND_GOTO_TIMEOUT_FAST_HTML_RECOVERY', {
          targetProfileUrl,
          originalReason: sessionCheck.reason || 'UNAUTHENTICATED',
          hasLoginCookie: sessionCheck.hasLoginCookie,
          hasSessionId: sessionCheck.hasSessionId
        });
        if (this.browserManager && typeof (this.browserManager as any).enableFastHtmlFallback === 'function') {
          (this.browserManager as any).enableFastHtmlFallback();
        }
        const stalledPage = page;
        page = null;
        if (stalledPage) {
          try {
            await stalledPage.close();
          } catch {}
        }
        page = await this.browserManager.openEphemeralPage({ allowScripts: false });
        await page.goto(targetProfileUrl, {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(this.navigationTimeoutMs, 20000)
        });
        sessionCheck = await SteamSessionManager.checkLightweightSession(page);
        this.logger.info('SEND_SESSION_CHECK', {
          targetProfileUrl,
          valid: sessionCheck.valid,
          hasSessionId: sessionCheck.hasSessionId,
          hasLoginCookie: sessionCheck.hasLoginCookie,
          steamId: sessionCheck.steamId,
          recoveredFromCdnTimeout: true
        });
      }

      if (sessionCheck.steamId) {
        this.mySteamId = sessionCheck.steamId;
        if (this.verifier && typeof this.verifier.setBotSteamId === 'function') {
          this.verifier.setBotSteamId(sessionCheck.steamId);
        }
      }

      if (!sessionCheck.valid) {
        this.logger.warn('SEND_SESSION_INVALID_PRECHECK', {
          targetProfileUrl,
          reason: sessionCheck.reason || 'UNAUTHENTICATED'
        });
        return {
          status: 'SESSION_INVALID',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          message: `Pre-send session check failed: ${sessionCheck.reason || 'User not logged in to Steam'}`
        };
      }

      // 3. Check for pre-send DOM restriction on target profile
      const domRestricted = await this.verifier.checkTargetDomRestricted(page);
      if (domRestricted) {
        this.logger.warn('SEND_RESULT_CLASSIFIED', {
          targetProfileUrl,
          result: 'PERMISSION_DENIED',
          reason: 'TARGET_RESTRICTED',
          globalSessionInvalid: false
        });
        return {
          status: 'PERMISSION_DENIED',
          confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
          message: 'TARGET_RESTRICTED: Target profile comments are restricted with confirmed DOM notice'
        };
      }

      // 4. Resolve Target SteamID64
      const STEAMID64_REGEX = /^\d{17}$/;
      let resolvedSteamId = '';
      let resolutionSource = '';

      // Priority 1: Check if targetSteamId passed as argument is already a valid 17-digit numeric SteamID64
      if (targetSteamId && STEAMID64_REGEX.test(targetSteamId.trim())) {
        resolvedSteamId = targetSteamId.trim();
        resolutionSource = 'arg_target_steam_id';
      }

      // Priority 2: Check if targetProfileUrl contains numeric /profiles/(\d{17})
      if (!resolvedSteamId && targetProfileUrl) {
        const urlMatch = targetProfileUrl.match(/\/profiles\/(\d{17})/);
        if (urlMatch) {
          resolvedSteamId = urlMatch[1];
          resolutionSource = 'target_profile_url';
        }
      }

      // Priority 3: Resolve from loaded target profile page DOM via openEphemeralPage()
      if (!resolvedSteamId) {
        try {
          const domResult = await this.extractSteamIdFromProfileDom(page);

          if (domResult && domResult.steamId && STEAMID64_REGEX.test(domResult.steamId)) {
            resolvedSteamId = domResult.steamId;
            resolutionSource = domResult.source;
          }
        } catch (e: any) {
          this.logger.warn('RESOLVE_STEAMID_DOM_ERROR', {
            targetProfileUrl,
            error: e.message || String(e)
          });
        }
      }

      // Safety check: resolvedSteamId MUST be a valid 17-digit SteamID64
      if (!resolvedSteamId || !STEAMID64_REGEX.test(resolvedSteamId)) {
        this.logger.error('TARGET_STEAM_ID_RESOLUTION_FAILED', {
          targetProfileUrl,
          originalTargetSteamId: targetSteamId || null,
          resolutionSource: resolutionSource || 'none',
          resolvedSteamId: resolvedSteamId || null,
          reason: 'Failed to resolve valid 17-digit numeric SteamID64'
        });
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          message: 'TARGET_STEAM_ID_RESOLUTION_FAILED: Could not resolve valid 17-digit SteamID64'
        };
      }

      // Hard self-reply protection by resolved SteamID64 (catches /id/vanity vs /profiles/<id64> mismatch!)
      if (this.mySteamId && resolvedSteamId === this.mySteamId) {
        this.logger.error('SELF_PROFILE_POST_BLOCKED', {
          targetProfileUrl,
          resolvedSteamId,
          mySteamId: this.mySteamId
        });
        return {
          status: 'FAILED',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          message: 'Blocked attempt to post reply to own SteamID64'
        };
      }

      // 5. Dispatch HTTP POST via dedicated Transport Layer
      this.logger.info('SEND_TRANSPORT', {
        targetProfileUrl,
        targetSteamId: resolvedSteamId,
        resolutionSource
      });

      postAttempted = true;
      postAttemptedAt = Date.now();
      const transportResult = await this.transport.postComment(page, {
        targetSteamId64: resolvedSteamId,
        commentText: replyText,
        count: 6,
        targetProfileUrl
      });

      // 6. Log Raw Response
      const rawJson = transportResult.rawJson || {};
      const isSuccess = Boolean(rawJson.success);
      const errorStr = rawJson.error ? String(rawJson.error) : undefined;
      const commentsHtml = typeof rawJson.comments_html === 'string' ? rawJson.comments_html : '';

      this.logger.info('SEND_RAW_RESPONSE', {
        targetSteamId: resolvedSteamId,
        targetProfileUrl,
        httpStatus: transportResult.httpStatus,
        success: isSuccess,
        steamError: errorStr,
        hasCommentsHtml: commentsHtml.length > 0,
        networkError: transportResult.networkError
      });

      // 7. Classify Result via dedicated Error Classifier
      const classified = SteamSendErrorClassifier.classify(transportResult);

      this.logger.info('SEND_RESULT_CLASSIFIED', {
        targetSteamId: resolvedSteamId,
        classifiedStatus: classified.status,
        rawError: classified.rawError,
        message: classified.message,
        globalSessionInvalid: classified.status === 'POTENTIAL_SESSION_INVALID'
      });

      // Helper verify options bundle
      const verifyOpts = {
        expectedText: replyText,
        botSteamId: sessionCheck.steamId || this.mySteamId,
        botProfileUrl: this.myProfileUrl,
        targetSteamId: resolvedSteamId,
        sendStartedAt,
        postAttemptedAt,
        verifyStartedAt: Date.now()
      };

      // 8. Handle Classified Status
      switch (classified.status) {
        case 'SUCCESS': {
          const parsedCommentId = classified.parsedCommentId;
          this.logger.info('SEND_SUBMITTED', {
            targetProfileUrl,
            parsedCommentId
          });

          // Check if returned comments_html contains moderation placeholder
          if (classified.commentsHtml) {
            const modDetect = this.checkModerationInHtml(classified.commentsHtml);
            if (modDetect) {
              this.logger.warn('SEND_VERIFY_MODERATION_PENDING', {
                targetProfileUrl,
                parsedCommentId,
                reason: 'Steam returned success but comments_html exhibits automated moderation placeholder'
              });
              return {
                status: 'MODERATION_PENDING',
                confirmationStatus: 'SENT_MODERATION_PENDING',
                message: 'Comment submitted but awaiting Steam content check',
                commentId: parsedCommentId
              };
            }
          }

          // Target Profile Verification (SUBMITTED != REPLIED)
          const verifyStatus = await this.doVerifyOnTargetProfile(
            page,
            targetProfileUrl,
            { ...verifyOpts, parsedCommentId }
          );

          if (verifyStatus === 'FOUND') {
            this.logger.info('SEND_VERIFIED', {
              targetProfileUrl,
              parsedCommentId,
              verifiedStatus: 'CONFIRMED_ON_TARGET_PROFILE'
            });
            return {
              status: 'SUCCESS',
              confirmationStatus: 'CONFIRMED_SENT',
              commentId: parsedCommentId
            };
          } else if (verifyStatus === 'MODERATION_PENDING') {
            this.logger.warn('SEND_VERIFY_MODERATION_PENDING', {
              targetProfileUrl,
              parsedCommentId,
              reason: 'Target profile displays moderation placeholder after submission'
            });
            return {
              status: 'MODERATION_PENDING',
              confirmationStatus: 'SENT_MODERATION_PENDING',
              message: 'Comment submitted but awaiting Steam content check',
              commentId: parsedCommentId
            };
          } else if (verifyStatus === 'VERIFY_FAILED') {
            this.logger.warn('SEND_VERIFY_TIMED_OUT_UNCERTAIN', {
              targetProfileUrl,
              parsedCommentId,
              reason: 'Page verification failed or timed out after successful POST'
            });
            return {
              status: 'UNCERTAIN',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: 'Comment submitted but page verification failed or timed out',
              commentId: parsedCommentId
            };
          } else {
            // Submitted to Steam successfully, but not yet indexed/visible on target page
            this.logger.warn('SEND_UNCERTAIN', {
              targetProfileUrl,
              parsedCommentId,
              reason: 'Steam POST returned success but target profile verification did not find comment yet'
            });
            return {
              status: 'UNCERTAIN',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: 'Comment submitted but not confirmed on target profile',
              commentId: parsedCommentId
            };
          }
        }

        case 'TARGET_REJECTION_CANDIDATE':
        case 'TARGET_REJECTED': {
          this.logger.info('SEND_CANDIDATE_RECHECKING', {
            targetProfileUrl,
            candidateStatus: classified.status,
            rawError: classified.rawError
          });

          const recheck = await SteamSessionManager.checkLightweightSession(page);
          this.logger.info('SEND_SESSION_RECHECK', {
            targetProfileUrl,
            valid: recheck.valid,
            steamId: recheck.steamId,
            hasSessionId: recheck.hasSessionId,
            hasLoginCookie: recheck.hasLoginCookie
          });

          if (!recheck.valid) {
            this.logger.warn('SEND_SESSION_INVALID_POSTCHECK', {
              targetProfileUrl,
              reason: recheck.reason || 'Session invalid or expired during comment submission'
            });
            return {
              status: 'SESSION_INVALID',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: `Session invalid: ${recheck.reason || 'User session lost'}`
            };
          }

          // Session confirmed VALID -> Do NOT assume TARGET_REJECTED!
          // Enter PENDING_VERIFICATION on target profile page with dual check:
          this.logger.info('SEND_REJECTION_PENDING_VERIFICATION', {
            targetProfileUrl,
            reason: 'Steam returned rejection but session is valid. Verifying target profile DOM with dual check.'
          });

          return await this.verifyTransientRejectionWithDualCheck(
            page,
            targetProfileUrl,
            resolvedSteamId,
            verifyOpts,
            classified
          );
        }

        case 'REGION_BLOCKED': {
          const regionMsg =
            'STEAM_REGION_BLOCKED: Steam 源站拒绝了当前出口 IP 所在地区的留言请求（讨论区在您的地区不可用）。请为当前服务器开启公网 IPv6 后点击「重新优选节点」，或关闭内置加速并配置海外代理 PROXY_SERVER。';
          this.logger.error('SEND_REGION_BLOCKED', {
            targetProfileUrl,
            targetSteamId: resolvedSteamId,
            rawError: classified.rawError,
            httpStatus: transportResult.httpStatus,
            responseServer: transportResult.responseHeaders?.server,
            message: regionMsg
          });
          return {
            status: 'FAILED',
            confirmationStatus: 'CONFIRMED_NOT_SENT',
            failureClass: 'BUSINESS_TARGET_REJECTION',
            postAttempted: true,
            httpStatus: transportResult.httpStatus,
            errorCode: 'REGION_BLOCKED',
            message: regionMsg
          };
        }

        case 'RATE_LIMITED': {
          this.logger.warn('SEND_RATE_LIMITED', {
            targetProfileUrl,
            error: classified.rawError
          });
          return {
            status: 'RATE_LIMITED',
            confirmationStatus: 'SEND_RESULT_UNCERTAIN',
            failureClass: 'RATE_LIMIT',
            postAttempted: true,
            message: classified.message || 'Rate limit exceeded on Steam comments'
          };
        }

        case 'DUPLICATE': {
          this.logger.warn('SEND_ALREADY_SENT', {
            targetProfileUrl,
            error: classified.rawError
          });
          return {
            status: 'ALREADY_SENT',
            confirmationStatus: 'CONFIRMED_SENT',
            message: classified.message || 'Comment already posted'
          };
        }

        case 'STEAM_TRANSIENT_ERROR': {
          this.logger.warn('SEND_TRANSIENT_ERROR', {
            targetProfileUrl,
            error: classified.rawError,
            httpStatus: transportResult.httpStatus,
            responseServer: transportResult.responseHeaders?.server
          });

          let effectiveTransportResult = transportResult;

          // If raw fetch() was rejected pre-processing with HTTP 406 (e.g. "Unknown Client" from proxy/Kestrel),
          // 1) Try ONE minimal-header fetch fallback (without X-Prototype-Version / X-Requested-With / text/javascript Accept).
          // 2) If still 406, try Steam's native in-page comment form / DOM submission once on this page.
          if (transportResult.httpStatus === 406 && !isSuccess) {
            this.logger.info('SEND_HTTP406_MINIMAL_HEADER_FALLBACK_ATTEMPT', {
              targetProfileUrl,
              targetSteamId: resolvedSteamId,
              originalServer: transportResult.responseHeaders?.server
            });
            const minRes = await this.transport.postComment(page, {
              targetSteamId64: resolvedSteamId,
              commentText: replyText,
              count: 6,
              targetProfileUrl,
              headerMode: 'minimal_fetch'
            });
            effectiveTransportResult = minRes;

            if (minRes.rawJson && Boolean(minRes.rawJson.success)) {
              const minClassified = SteamSendErrorClassifier.classify(minRes);
              const minVerify = await this.doVerifyOnTargetProfile(page, targetProfileUrl, {
                ...verifyOpts,
                parsedCommentId: minClassified.parsedCommentId,
                postAttemptedAt: Date.now(),
                verifyStartedAt: Date.now()
              });
              if (minVerify === 'FOUND') {
                this.logger.info('SEND_HTTP406_MINIMAL_HEADER_FALLBACK_SUCCESS', {
                  targetProfileUrl,
                  parsedCommentId: minClassified.parsedCommentId
                });
                return {
                  status: 'SUCCESS',
                  confirmationStatus: 'CONFIRMED_SENT',
                  commentId: minClassified.parsedCommentId,
                  message: 'Comment posted and verified via minimal-header fallback after HTTP 406'
                };
              }
              if (minVerify === 'MODERATION_PENDING') {
                return {
                  status: 'MODERATION_PENDING',
                  confirmationStatus: 'SENT_MODERATION_PENDING',
                  commentId: minClassified.parsedCommentId,
                  message: 'Comment submitted via minimal-header fallback and awaiting Steam content check'
                };
              }
              return {
                status: 'UNCERTAIN',
                confirmationStatus: 'SEND_RESULT_UNCERTAIN',
                commentId: minClassified.parsedCommentId,
                message: 'Minimal-header fallback returned success but target verification did not confirm yet'
              };
            }

            let domSubmitAttempted = false;
            if (effectiveTransportResult.httpStatus === 406 && typeof page.waitForSelector === 'function') {
              domSubmitAttempted = true;
              const domFallbackResult = await this.tryNativeDomFallbackOnLoadedPage(
                page,
                targetProfileUrl,
                replyText,
                verifyOpts
              );
              if (domFallbackResult) {
                return domFallbackResult;
              }
            }
            if (domSubmitAttempted) {
              // Check whether DOM submission actually attempted a click (if textarea wasn't found, proxy 406 still applies)
              const lastVerifyDiag = this.verifier.getLastVerifyDiagnostic?.();
              if (lastVerifyDiag && lastVerifyDiag.result === 'VERIFY_FAILED') {
                return {
                  status: 'UNCERTAIN',
                  confirmationStatus: 'SEND_RESULT_UNCERTAIN',
                  message: 'DOM fallback after HTTP 406 was inconclusive; holding in UNCERTAIN to prevent duplicate send'
                };
              }
            }
          }

          const verifyStatus = await this.doVerifyOnTargetProfile(page, targetProfileUrl, verifyOpts);
          if (verifyStatus === 'FOUND') {
            return {
              status: 'SUCCESS',
              confirmationStatus: 'CONFIRMED_SENT',
              message: 'Comment posted and verified on profile despite transient error'
            };
          }
          if (verifyStatus === 'MODERATION_PENDING') {
            return {
              status: 'MODERATION_PENDING',
              confirmationStatus: 'SENT_MODERATION_PENDING',
              message: 'Comment submitted but awaiting Steam content check'
            };
          }

          // If HTTP 406 explicitly came from a local/relay proxy (e.g. "Kestrel, WattToolkit" / "Unknown Client"),
          // the POST was rejected before Steam accepted it — DO NOT trap in UNCERTAIN! Surface an explicit diagnosis.
          const isProxy406 =
            SteamCommentTransport.isProxyIntercepted406(effectiveTransportResult) ||
            SteamCommentTransport.isProxyIntercepted406(transportResult);
          if (isProxy406) {
            const srv =
              effectiveTransportResult.responseHeaders?.server ||
              transportResult.responseHeaders?.server ||
              'Local Proxy / Kestrel';
            const proxyMsg = `PROXY_REJECTED_HTTP_406: 加速/反代服务 (${srv}) 拦截了留言 POST 并返回 HTTP 406 Unknown Client（请求未到达 Steam）。请更新/切换 WattToolkit 加速模式，或在设置中配置独立代理 PROXY_SERVER。`;
            this.logger.error('SEND_PROXY_REJECTED_HTTP_406', {
              targetProfileUrl,
              targetSteamId: resolvedSteamId,
              server: srv,
              httpStatus: 406,
              verifyStatus,
              message: proxyMsg
            });
            return {
              status: 'FAILED_RETRYABLE',
              confirmationStatus: 'CONFIRMED_NOT_SENT',
              failureClass: 'TRANSPORT_PRE_SEND_FAILURE',
              postAttempted: false,
              httpStatus: 406,
              errorCode: 'PROXY_REJECTED_HTTP_406',
              message: proxyMsg
            };
          }

          if (verifyStatus === 'VERIFY_FAILED') {
            return {
              status: 'UNCERTAIN',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: 'Send state uncertain: verification failed after POST'
            };
          }
          return {
            status: 'FAILED_RETRYABLE',
            confirmationStatus: 'TRANSIENT_COMMENT_REJECTION',
            message: classified.message || 'Steam Community server transient error'
          };
        }

        case 'NETWORK_ERROR': {
          this.logger.warn('SEND_NETWORK_ERROR_VERIFYING', {
            targetProfileUrl,
            networkError: classified.rawError
          });
          const verifyStatus = await this.doVerifyOnTargetProfile(page, targetProfileUrl, verifyOpts);
          if (verifyStatus === 'FOUND') {
            return {
              status: 'SUCCESS',
              confirmationStatus: 'CONFIRMED_SENT',
              message: 'Comment posted and verified on profile despite network error'
            };
          }
          if (verifyStatus === 'MODERATION_PENDING') {
            return {
              status: 'MODERATION_PENDING',
              confirmationStatus: 'SENT_MODERATION_PENDING',
              message: 'Comment submitted but awaiting Steam content check'
            };
          }
          return {
            status: 'UNCERTAIN',
            confirmationStatus: 'SEND_RESULT_UNCERTAIN',
            message: classified.message || 'Network error during Steam HTTP POST'
          };
        }

        case 'POTENTIAL_SESSION_INVALID': {
          // Authoritative Session Re-check
          this.logger.warn('SEND_POTENTIAL_SESSION_INVALID', {
            targetProfileUrl,
            rawError: classified.rawError
          });

          const recheck = await SteamSessionManager.checkLightweightSession(page);
          this.logger.info('SEND_SESSION_RECHECK', {
            valid: recheck.valid,
            steamId: recheck.steamId,
            hasSessionId: recheck.hasSessionId,
            hasLoginCookie: recheck.hasLoginCookie
          });

          if (!recheck.valid) {
            // Truly unauthenticated session
            return {
              status: 'SESSION_INVALID',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: classified.message || 'Steam session invalid or expired'
            };
          }

          // Session is actually VALID! Do NOT classify as SESSION_INVALID!
          this.logger.info('SEND_SESSION_RECHECK_PASSED', {
            targetProfileUrl,
            reason: 'Session confirmed healthy upon recheck, verifying target profile with dual check'
          });

          return await this.verifyTransientRejectionWithDualCheck(
            page,
            targetProfileUrl,
            resolvedSteamId,
            verifyOpts,
            classified
          );
        }

        case 'UNKNOWN_STEAM_ERROR':
        default: {
          // Perform lightweight session recheck to avoid any false positive session invalidation
          const recheck = await SteamSessionManager.checkLightweightSession(page);
          if (!recheck.valid) {
            return {
              status: 'SESSION_INVALID',
              confirmationStatus: 'SEND_RESULT_UNCERTAIN',
              message: classified.message || 'Steam session invalid'
            };
          }

          this.logger.error('SEND_FAILED', {
            targetProfileUrl,
            error: classified.rawError,
            reason: 'UNKNOWN_STEAM_ERROR'
          });
          return {
            status: 'FAILED',
            confirmationStatus: 'SEND_RESULT_UNCERTAIN',
            failureClass: 'UNKNOWN',
            postAttempted: true,
            message: classified.message || 'Unknown Steam comment failure'
          };
        }
      }
    } catch (e: any) {
      const latencyMs = Date.now() - sendStartedAt;
      if (!postAttempted) {
        this.logger.warn('SEND_FAILURE_CLASSIFIED', {
          class: 'TRANSPORT_PRE_SEND_FAILURE',
          phase: 'CONNECT',
          errorCode: e.code || 'CONNECT_ERROR',
          targetProfileUrl,
          postAttempted: false,
          retryable: true,
          error: e.message,
          latencyMs
        });
        return {
          status: 'FAILED_RETRYABLE',
          confirmationStatus: 'CONFIRMED_NOT_SENT',
          message: `POST_NOT_ATTEMPTED: ${e.message}`,
          failureClass: 'TRANSPORT_PRE_SEND_FAILURE',
          postAttempted: false,
          transportPhase: 'CONNECT',
          errorCode: e.code || 'CONNECT_ERROR',
          latencyMs
        };
      }

      this.logger.warn('SEND_FAILURE_CLASSIFIED', {
        class: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
        phase: 'POST_RESPONSE',
        errorCode: e.code || 'POST_RESPONSE_ERROR',
        targetProfileUrl,
        postAttempted: true,
        retryable: false,
        error: e.message,
        latencyMs
      });
      return {
        status: 'UNCERTAIN',
        confirmationStatus: 'SEND_RESULT_UNCERTAIN',
        message: e.message,
        failureClass: 'TRANSPORT_POST_ATTEMPTED_UNKNOWN',
        postAttempted: true,
        transportPhase: 'POST_RESPONSE',
        errorCode: e.code || 'POST_RESPONSE_ERROR',
        latencyMs
      };
    } finally {
      await this.closePageSafely(page, 'HYBRID_SEND_PAGE_CLOSE');
    }
  }

  /**
   * Safe wrapper around target profile verification to handle different verifier implementations or mock verifiers.
   */
  private async doVerifyOnTargetProfile(
    page: any,
    targetProfileUrl: string,
    opts: VerifyCommentOptions
  ): Promise<PageVerificationResult> {
    if (this.verifier && typeof this.verifier.verifyOnTargetProfile === 'function') {
      return this.verifier.verifyOnTargetProfile(page, targetProfileUrl, opts, opts.parsedCommentId, this.browserManager);
    }
    if (this.verifier && typeof this.verifier.verifyCommentInPage === 'function') {
      return this.verifier.verifyCommentInPage(page, opts);
    }
    return 'VERIFY_FAILED';
  }

  /**
   * Safety Rule 1: Executes dual independent fresh verifications before concluding TRANSIENT_COMMENT_REJECTION.
   */
  private async verifyTransientRejectionWithDualCheck(
    page: any,
    targetProfileUrl: string,
    resolvedSteamId: string,
    verifyOpts: VerifyCommentOptions,
    classified: any
  ): Promise<SendResult> {
    // 1. First verification on target profile
    const verifyStatus1 = await this.doVerifyOnTargetProfile(page, targetProfileUrl, verifyOpts);

    if (verifyStatus1 === 'FOUND') {
      this.logger.info('SEND_OVERRIDDEN_API_FALSE_BUT_COMMENT_FOUND', {
        targetProfileUrl,
        verifiedStatus: 'CONFIRMED_ON_TARGET_PROFILE'
      });
      return {
        status: 'SUCCESS',
        confirmationStatus: 'CONFIRMED_SENT',
        message: 'Comment posted and verified on profile despite Steam API rejection response'
      };
    }

    if (verifyStatus1 === 'MODERATION_PENDING') {
      this.logger.warn('SEND_OVERRIDDEN_API_FALSE_BUT_MODERATION_PENDING', {
        targetProfileUrl,
        reason: 'Steam API reported error but target profile exhibits automated moderation placeholder'
      });
      return {
        status: 'MODERATION_PENDING',
        confirmationStatus: 'SENT_MODERATION_PENDING',
        message: 'Comment submitted but awaiting Steam content check'
      };
    }

    if (verifyStatus1 === 'VERIFY_FAILED') {
      this.logger.warn('SEND_VERIFY_TIMED_OUT_UNCERTAIN', {
        targetProfileUrl,
        reason: 'Verification on target profile failed or timed out after POST'
      });
      return {
        status: 'UNCERTAIN',
        confirmationStatus: 'SEND_RESULT_UNCERTAIN',
        message: 'Send state uncertain: verification failed after POST'
      };
    }

    // Check if target profile DOM has confirmed restriction elements (e.g. comments closed or friends-only)
    // or error explicitly indicates friends-only / locked thread
    const isExplicitRestriction =
      Boolean(classified.rawError) &&
      (classified.rawError.toLowerCase().includes('friends to post comments') ||
        classified.rawError.toLowerCase().includes('only allow friends') ||
        classified.rawError.toLowerCase().includes('only friends') ||
        classified.rawError.toLowerCase().includes('thread is locked') ||
        classified.rawError.toLowerCase().includes('commenting has been disabled'));

    const domRestricted1 = await this.verifier.checkTargetDomRestricted(page);
    if (domRestricted1 || isExplicitRestriction) {
      this.logger.warn('SEND_RESULT_CLASSIFIED', {
        targetProfileUrl,
        targetSteamId: resolvedSteamId,
        result: 'TARGET_REJECTED',
        confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
        steamError: classified.rawError,
        globalSessionInvalid: false
      });
      return {
        status: 'PERMISSION_DENIED',
        confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
        message: `TARGET_REJECTION_CONFIRMED: ${classified.message || 'Target user settings do not allow comments'}`
      };
    }

    // Safety Rule 1: First check yielded NOT_FOUND on an open profile.
    // MUST perform a SECOND independent fresh verification before concluding TRANSIENT_COMMENT_REJECTION!
    this.logger.info('SEND_VERIFY_SECOND_CHECK_STARTED', {
      targetProfileUrl,
      reason: 'First verification yielded NOT_FOUND on open profile. Waiting short window for second fresh verification.'
    });

    if (typeof page.waitForTimeout === 'function') {
      await page.waitForTimeout(2000).catch(() => {});
    }

    const verifyStatus2 = await this.doVerifyOnTargetProfile(page, targetProfileUrl, {
      ...verifyOpts,
      verifyStartedAt: Date.now()
    });

    if (verifyStatus2 === 'FOUND') {
      this.logger.info('SEND_OVERRIDDEN_API_FALSE_BUT_COMMENT_FOUND_ON_RECHECK', {
        targetProfileUrl,
        verifiedStatus: 'CONFIRMED_ON_TARGET_PROFILE'
      });
      return {
        status: 'SUCCESS',
        confirmationStatus: 'CONFIRMED_SENT',
        message: 'Comment posted and verified on profile on second check'
      };
    }

    if (verifyStatus2 === 'MODERATION_PENDING') {
      this.logger.warn('SEND_OVERRIDDEN_API_FALSE_BUT_MODERATION_PENDING_ON_RECHECK', {
        targetProfileUrl
      });
      return {
        status: 'MODERATION_PENDING',
        confirmationStatus: 'SENT_MODERATION_PENDING',
        message: 'Comment submitted but awaiting Steam content check (detected on second check)'
      };
    }

    if (verifyStatus2 === 'VERIFY_FAILED') {
      this.logger.warn('SEND_VERIFY_SECOND_CHECK_FAILED_UNCERTAIN', {
        targetProfileUrl,
        reason: 'Second verification on target profile failed or timed out'
      });
      return {
        status: 'UNCERTAIN',
        confirmationStatus: 'SEND_RESULT_UNCERTAIN',
        message: 'Send state uncertain: second verification failed after POST'
      };
    }

    const domRestricted2 = await this.verifier.checkTargetDomRestricted(page);
    if (domRestricted2) {
      return {
        status: 'PERMISSION_DENIED',
        confirmationStatus: 'TARGET_REJECTION_CONFIRMED',
        message: `TARGET_REJECTION_CONFIRMED: ${classified.message || 'Target user settings do not allow comments'}`
      };
    }

    // Both independent fresh checks cleanly confirmed:
    // - No Bot comment
    // - No moderation pending
    // - Page loaded normally
    // - Comment area explicitly open
    // - No confirmed target restriction
    this.logger.warn('SEND_TRANSIENT_COMMENT_REJECTION', {
      targetProfileUrl,
      targetSteamId: resolvedSteamId,
      error: classified.rawError,
      checksCompleted: 2
    });
    return {
      status: 'FAILED_RETRYABLE',
      confirmationStatus: 'TRANSIENT_COMMENT_REJECTION',
      message: `TRANSIENT_COMMENT_REJECTION: ${classified.message || 'Transient comment rejection on open profile verified twice'}`
    };
  }

  private checkModerationInHtml(html: string): boolean {
    return (
      html.includes('等待我们的自动内容检查系统分析') ||
      html.includes('awaiting analysis by our automated content check system')
    );
  }

  /**
   * Public check for existing comment on target profile (for crash recovery / idempotency / pre-retry safety gate).
   */
  public async checkTargetProfileForExistingComment(
    targetProfileUrl: string,
    expectedText: string,
    parsedCommentIdOrOptions?: string | {
      targetSteamId?: string;
      ourSteamId?: string;
      startedAt?: string;
      parsedCommentId?: string;
      replyFingerprint?: string;
      expectedFingerprint?: string;
      postAttemptedAt?: number;
      maxExtraPages?: number;
    }
  ): Promise<'FOUND' | 'NOT_FOUND' | 'MODERATION_PENDING' | 'RESTRICTED' | 'UNCERTAIN'> {
    const opts = typeof parsedCommentIdOrOptions === 'object' && parsedCommentIdOrOptions !== null
      ? parsedCommentIdOrOptions
      : { parsedCommentId: parsedCommentIdOrOptions };

    // V2.2 PublishedFile recovery check when target URL is a sharedfiles/filedetails link
    const sharedFileId = SteamHttpClient.parseSharedFileId(targetProfileUrl);
    if (sharedFileId && this.httpClient) {
      try {
        let ownerId = opts.targetSteamId && /^\d{17}$/.test(opts.targetSteamId.trim()) ? opts.targetSteamId.trim() : '';
        if (!ownerId) {
          const meta = await this.httpClient.inspectPublishedFile(sharedFileId);
          ownerId = meta?.ownerSteamId64 || '';
        }
        if (!ownerId) return 'UNCERTAIN';
        const postAttemptedAtMs =
          opts.postAttemptedAt || (opts.startedAt ? new Date(opts.startedAt).getTime() : undefined);
        const stored = this.httpClient.getStoredSession();
        const verifyRes = await this.httpClient.verifyCommentOnPublishedFile(
          ownerId,
          sharedFileId,
          {
            expectedText,
            parsedCommentId: opts.parsedCommentId,
            botSteamId: opts.ourSteamId || this.mySteamId || stored?.steamId64,
            botProfileUrl: this.myProfileUrl || stored?.profileUrl || '',
            targetSteamId: ownerId,
            targetProfileUrl,
            postAttemptedAt: postAttemptedAtMs
          },
          25
        );
        if (verifyRes.result === 'FOUND' || verifyRes.result === 'MODERATION_PENDING') {
          return verifyRes.result;
        }
        return verifyRes.result === 'NOT_FOUND' ? 'NOT_FOUND' : 'UNCERTAIN';
      } catch {
        return 'UNCERTAIN';
      }
    }

    // V2.0 Pure HTTP Engine Path: zero browser launched for recovery verification
    if (this.httpClient && this.isUsingHttpEngine()) {
      try {
        let targetId = opts.targetSteamId && /^\d{17}$/.test(opts.targetSteamId.trim()) ? opts.targetSteamId.trim() : '';
        if (!targetId) {
          targetId = (await this.httpClient.resolveVanityToSteamId64(targetProfileUrl)) || '';
        }
        if (!targetId) {
          return 'UNCERTAIN';
        }
        const postAttemptedAtMs =
          opts.postAttemptedAt || (opts.startedAt ? new Date(opts.startedAt).getTime() : undefined);
        const stored = this.httpClient.getStoredSession();
        const verifyRes = await this.httpClient.verifyCommentOnProfile(
          targetId,
          {
            expectedText,
            parsedCommentId: opts.parsedCommentId,
            botSteamId: opts.ourSteamId || this.mySteamId || stored?.steamId64,
            botProfileUrl: this.myProfileUrl || stored?.profileUrl || '',
            targetSteamId: targetId,
            targetProfileUrl,
            postAttemptedAt: postAttemptedAtMs
          },
          25
        );
        if (verifyRes.result === 'FOUND' || verifyRes.result === 'MODERATION_PENDING') {
          return verifyRes.result;
        }
        if (verifyRes.result === 'NOT_FOUND') {
          const restricted = await this.httpClient.checkProfileCommentRestricted(targetProfileUrl).catch(() => false);
          if (restricted) return 'RESTRICTED';
          return 'NOT_FOUND';
        }
        return 'UNCERTAIN';
      } catch (e: any) {
        this.logger.warn('CHECK_EXISTING_COMMENT_HTTP_ERROR', { error: e?.message || String(e) });
        return 'UNCERTAIN';
      }
    }

    let page: any = null;
    try {
      page = await this.browserManager.openEphemeralPage();
      const buildFreshUrl = () => {
        if (targetProfileUrl.includes('?')) {
          return `${targetProfileUrl}&_t=${Date.now()}`;
        }
        const withSlash = targetProfileUrl.endsWith('/') ? targetProfileUrl : `${targetProfileUrl}/`;
        return `${withSlash}?_t=${Date.now()}`;
      };

      try {
        await page.goto(buildFreshUrl(), {
          waitUntil: 'domcontentloaded',
          timeout: this.navigationTimeoutMs
        });
      } catch (gotoErr: any) {
        const gotoMsg = gotoErr?.message || String(gotoErr);
        const isTimeout = /Timeout|timed out/i.test(gotoMsg);
        const committedSteam =
          typeof page?.url === 'function' && page.url().includes('steamcommunity.com');
        if (
          isTimeout &&
          committedSteam &&
          typeof (this.browserManager as any).enableFastHtmlFallback === 'function'
        ) {
          this.logger.warn('CHECK_EXISTING_CDN_TIMEOUT_FAST_FALLBACK', {
            targetProfileUrl,
            url: page.url(),
            error: gotoMsg,
            action: 'Enabling fast HTML script bypass and retrying target profile comment inspection'
          });
          (this.browserManager as any).enableFastHtmlFallback();
          await this.closePageSafely(page, 'CHECK_EXISTING_RETRY_CLOSE');
          page = await this.browserManager.openEphemeralPage();
          await page.goto(buildFreshUrl(), {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(this.navigationTimeoutMs, 20000)
          });
        } else if (isTimeout && committedSteam) {
          this.logger.warn('CHECK_EXISTING_TIMEOUT_DOM_CONTINUE', {
            targetProfileUrl,
            url: page.url(),
            error: gotoMsg
          });
        } else {
          throw gotoErr;
        }
      }

      // Check if target profile comment section is confirmed restricted
      const isRestricted = await this.verifier.checkTargetDomRestricted(page).catch(() => false);
      if (isRestricted) {
        return 'RESTRICTED';
      }

      await page.waitForSelector('.commentthread_comments, .profile_comment_area', { timeout: 10000 }).catch(() => {});

      const postAttemptedAtMs = opts.postAttemptedAt || (opts.startedAt ? new Date(opts.startedAt).getTime() : undefined);

      // Resolve targetSteamId64 if available for official /comment/Profile/render/ fallback
      let effectiveTargetSteamId =
        opts.targetSteamId && /^\d{17}$/.test(opts.targetSteamId.trim()) ? opts.targetSteamId.trim() : '';
      if (!effectiveTargetSteamId && targetProfileUrl) {
        const m = targetProfileUrl.match(/\/profiles\/(\d{17})/);
        if (m) effectiveTargetSteamId = m[1];
      }
      if (!effectiveTargetSteamId) {
        try {
          const domId = await this.extractSteamIdFromProfileDom(page);
          if (domId && domId.steamId && /^\d{17}$/.test(domId.steamId)) {
            effectiveTargetSteamId = domId.steamId;
          }
        } catch {}
      }

      const inspectOpts = {
        expectedText,
        parsedCommentId: opts.parsedCommentId,
        botSteamId: opts.ourSteamId || this.mySteamId,
        botProfileUrl: this.myProfileUrl,
        targetSteamId: effectiveTargetSteamId || undefined,
        targetProfileUrl,
        postAttemptedAt: postAttemptedAtMs
      };

      // Page 1 verification
      let res = await this.verifier.verifyCommentInPage(page, inspectOpts);

      if (res === 'FOUND' || res === 'MODERATION_PENDING') {
        return res;
      }

      // If HTML inspection returned VERIFY_FAILED (e.g. broken 0-comment HTML) or NOT_FOUND on high-traffic profile,
      // query Steam's official live /comment/Profile/render/{steamId}/-1/ endpoint directly!
      if (
        effectiveTargetSteamId &&
        typeof (this.verifier as any).verifyViaCommentRenderApi === 'function'
      ) {
        const apiRes = await (this.verifier as any).verifyViaCommentRenderApi(
          page,
          effectiveTargetSteamId,
          inspectOpts,
          18
        );
        if (apiRes === 'FOUND' || apiRes === 'MODERATION_PENDING') {
          return apiRes;
        }
        if (res === 'VERIFY_FAILED' && apiRes === 'NOT_FOUND') {
          // Render API cleanly verified live comments and confirmed comment is genuinely absent
          res = 'NOT_FOUND';
        }
      }

      // Unified Catch-Up Pagination: Reuse CommentMonitor.triggerNextPage
      // Search backwards through comment thread within target time window up to max safety cap
      const maxTotalPages = opts.maxExtraPages !== undefined ? Math.max(1, 1 + opts.maxExtraPages) : 10;
      if ((res === 'NOT_FOUND' || res === 'VERIFY_FAILED') && maxTotalPages > 1) {
        let verifyPage = 1;

        while (verifyPage < maxTotalPages) {
          const paged = await CommentMonitor.triggerNextPage(page);
          if (!paged) {
            // No more pages / disabled next button; reached natural end of thread
            break;
          }
          verifyPage++;

          const deeperRes = await this.verifier.verifyCommentInPage(page, {
            expectedText,
            parsedCommentId: opts.parsedCommentId,
            botSteamId: opts.ourSteamId || this.mySteamId,
            botProfileUrl: this.myProfileUrl,
            postAttemptedAt: postAttemptedAtMs
          });

          if (deeperRes === 'FOUND' || deeperRes === 'MODERATION_PENDING') {
            return deeperRes;
          }

          if (deeperRes === 'VERIFY_FAILED') {
            // Page verification failed or had network/DOM glitch: strictly return UNCERTAIN!
            return 'UNCERTAIN';
          }

          // Check if comments on this page have moved past the postAttemptedAt time window
          if (postAttemptedAtMs) {
            const minTimestampSec = Math.floor(postAttemptedAtMs / 1000) - 120;
            const commentsOnPage = await page.$$eval(
              '.commentthread_comment, [data-timestamp]',
              (elements: any[]) => {
                const ts: number[] = [];
                for (const el of elements) {
                  const tEl = el.querySelector ? el.querySelector('[data-timestamp]') : null;
                  const raw = (tEl ? tEl.getAttribute('data-timestamp') : null) || (el.getAttribute ? el.getAttribute('data-timestamp') : null);
                  if (raw) {
                    const parsed = parseInt(raw, 10);
                    if (!isNaN(parsed)) ts.push(parsed);
                  }
                }
                return ts;
              }
            ).catch(() => []);

            if (commentsOnPage.length > 0) {
              const allOlder = commentsOnPage.every((ts: number) => ts < minTimestampSec);
              if (allOlder) {
                // Reached comments older than send window; safe to stop searching
                break;
              }
            }
          }
        }
      }

      if (res === 'VERIFY_FAILED') return 'UNCERTAIN';
      return res;
    } catch (e: any) {
      this.logger.warn('CHECK_EXISTING_COMMENT_ERROR', { error: e.message, isNetworkError: true });
      return 'UNCERTAIN';
    } finally {
      await this.closePageSafely(page, 'CHECK_EXISTING_PAGE_CLOSE');
    }
  }

  /**
   * Single-shot native DOM form submission fallback used strictly when direct fetch()
   * receives an explicit HTTP 406 pre-processing rejection (e.g., "Unknown Client").
   */
  private async tryNativeDomFallbackOnLoadedPage(
    page: any,
    targetProfileUrl: string,
    replyText: string,
    verifyOpts: VerifyCommentOptions
  ): Promise<SendResult | null> {
    try {
      const textareaSelector = [
        'textarea.commentthread_textarea',
        '.commentthread_entry_area textarea',
        'textarea[name="comment"]'
      ].join(', ');
      const textareaEl = await page.waitForSelector(textareaSelector, { timeout: 4000 }).catch(() => null);
      if (!textareaEl || typeof textareaEl.fill !== 'function') {
        const domDiag =
          typeof page.evaluate === 'function'
            ? await page
                .evaluate(() => ({
                  readyState: typeof document !== 'undefined' ? document.readyState : 'unknown',
                  url: typeof location !== 'undefined' ? location.href : '',
                  hasCommentArea: Boolean(document.querySelector('.profile_comment_area, .commentthread_area')),
                  hasRestricted: Boolean(document.querySelector('.commentthread_restricted, .profile_comment_area_restricted')),
                  hasCommentThreadsObj: Boolean((window as any).g_rgCommentThreads),
                  bodyLen: document.body ? (document.body.innerHTML || '').length : 0
                }))
                .catch(() => null)
            : null;
        this.logger.warn('SEND_HTTP406_DOM_FALLBACK_SKIPPED', {
          targetProfileUrl,
          reason: 'TEXTAREA_NOT_FOUND',
          domDiag
        });
        return null;
      }

      this.logger.info('SEND_HTTP406_DOM_FALLBACK_ATTEMPT', {
        targetProfileUrl,
        textLength: replyText.length
      });

      await textareaEl.click().catch(() => {});
      await textareaEl.fill(replyText);

      const submitSelector = [
        'span.btn_green_white_innerfade[id$="_submit"]',
        'a.commentthread_comment_submitbtn',
        '.commentthread_entry_area .btn_green_white_innerfade',
        '.commentthread_entry_area [id*="submit"]'
      ].join(', ');
      const submitEl = await page.waitForSelector(submitSelector, { timeout: 4000 }).catch(() => null);

      if (submitEl && typeof submitEl.click === 'function') {
        await submitEl.click();
      } else {
        const triggered = await page
          .evaluate(() => {
            const threads = (window as any).g_rgCommentThreads;
            if (threads) {
              for (const k of Object.keys(threads)) {
                if (threads[k] && typeof threads[k].OnSubmit === 'function') {
                  threads[k].OnSubmit();
                  return true;
                }
              }
            }
            return false;
          })
          .catch(() => false);
        if (!triggered) {
          this.logger.warn('SEND_HTTP406_DOM_FALLBACK_SKIPPED', {
            targetProfileUrl,
            reason: 'SUBMIT_CONTROL_NOT_FOUND'
          });
          return null;
        }
      }

      if (typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(3500).catch(() => {});
      }

      const verifyStatus = await this.doVerifyOnTargetProfile(page, targetProfileUrl, {
        ...verifyOpts,
        postAttemptedAt: Date.now(),
        verifyStartedAt: Date.now()
      });

      if (verifyStatus === 'FOUND') {
        this.logger.info('SEND_HTTP406_DOM_FALLBACK_SUCCESS', { targetProfileUrl });
        return {
          status: 'SUCCESS',
          confirmationStatus: 'CONFIRMED_SENT',
          message: 'Comment posted and verified via native DOM fallback after HTTP 406'
        };
      }
      if (verifyStatus === 'MODERATION_PENDING') {
        this.logger.warn('SEND_HTTP406_DOM_FALLBACK_MODERATION_PENDING', { targetProfileUrl });
        return {
          status: 'MODERATION_PENDING',
          confirmationStatus: 'SENT_MODERATION_PENDING',
          message: 'Comment submitted via native DOM fallback and awaiting Steam content check'
        };
      }
      return null;
    } catch (e: any) {
      this.logger.warn('SEND_HTTP406_DOM_FALLBACK_ERROR', {
        targetProfileUrl,
        error: e?.message || String(e)
      });
      return null;
    }
  }

  /**
   * Legacy Fallback Mechanism: Playwright DOM typing & button click.
   */
  private async sendReplyViaDom(targetProfileUrl: string, replyText: string): Promise<SendResult> {
    let page: any = null;

    try {
      page = await this.browserManager.openEphemeralPage({ allowScripts: true });
      this.logger.info('SEND_OPEN_TARGET', {
        targetProfileUrl,
        textPreview: replyText.substring(0, 30),
        method: 'dom_legacy'
      });

      await page.goto(targetProfileUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });

      const commentsRestricted = await this.verifier.checkTargetDomRestricted(page);
      if (commentsRestricted) {
        this.logger.warn('SEND_PERMISSION_DENIED', { targetProfileUrl });
        return {
          status: 'TARGET_REJECTED',
          message: 'Target profile comments are restricted to friends or private.'
        };
      }

      const textareaSelector = [
        'textarea.commentthread_textarea',
        '.commentthread_entry_area textarea',
        '#commentthread_Profile_0_textarea',
        'textarea[name="comment"]'
      ].join(', ');

      const textareaEl = await page.waitForSelector(textareaSelector, { timeout: 10000 }).catch(() => null);
      if (!textareaEl) {
        this.logger.warn('SEND_UNCERTAIN', { targetProfileUrl, reason: 'Textarea not found or comments disabled' });
        return {
          status: 'UNCERTAIN',
          message: 'Comment textarea not found on target profile'
        };
      }

      await textareaEl.click();
      await textareaEl.fill(replyText);

      const submitSelector = [
        'a.commentthread_comment_submitbtn',
        '.commentthread_entry_area .btn_green_white_innerfade',
        '#commentthread_Profile_0_submit',
        '.commentthread_entry_area a[href*="PostComment"]',
        '.commentthread_entry_area button',
        '.commentthread_entry_area [id*="submit"]'
      ].join(', ');

      const submitEl = await page.waitForSelector(submitSelector, { timeout: 8000 }).catch(() => null);
      if (!submitEl) {
        await textareaEl.dispatchEvent('input').catch(() => {});
        await textareaEl.dispatchEvent('change').catch(() => {});
      }

      const finalSubmitEl = submitEl || (await page.waitForSelector(submitSelector, { timeout: 4000 }).catch(() => null));
      this.logger.info('SEND_POSTING', { targetProfileUrl, method: 'dom_legacy' });

      if (finalSubmitEl) {
        await finalSubmitEl.click();
      } else {
        await page.evaluate(() => {
          const btn = document.querySelector('.commentthread_comment_submitbtn') as HTMLElement;
          if (btn) btn.click();
        });
      }

      this.logger.info('SEND_SUBMITTED', { targetProfileUrl, method: 'dom_legacy' });
      await page.waitForTimeout(4000);

      const verified = await this.verifier.verifyOnTargetProfile(page, targetProfileUrl, replyText);

      if (verified === 'FOUND') {
        this.logger.info('SEND_VERIFIED', { targetProfileUrl });
        return { status: 'SUCCESS' };
      } else if (verified === 'MODERATION_PENDING') {
        this.logger.warn('SEND_VERIFY_MODERATION_PENDING', { targetProfileUrl });
        return {
          status: 'MODERATION_PENDING',
          message: 'Comment submitted but awaiting Steam content check'
        };
      } else {
        this.logger.warn('SEND_UNCERTAIN', { targetProfileUrl, reason: 'Comment not found in thread after DOM submit' });
        return { status: 'UNCERTAIN', message: 'Comment not found in thread after DOM submit' };
      }
    } catch (e: any) {
      this.logger.error('SEND_FAILED', { targetProfileUrl, error: e.message });
      return { status: 'UNCERTAIN', message: e.message };
    } finally {
      await this.closePageSafely(page, 'DOM_SEND_PAGE_CLOSE');
    }
  }
}

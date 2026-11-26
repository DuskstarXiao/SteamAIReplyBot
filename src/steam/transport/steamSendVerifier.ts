import { Logger } from '../../utils/logger';
import { SteamModerationDetector } from '../../rules/moderationDetector';

export type PageVerificationResult =
  | 'FOUND'
  | 'MODERATION_PENDING'
  | 'NOT_FOUND'
  | 'VERIFY_FAILED';

export interface VerifyCommentOptions {
  expectedText: string;
  parsedCommentId?: string;
  botSteamId?: string;
  botProfileUrl?: string;
  targetSteamId?: string;
  sendStartedAt?: number;
  postAttemptedAt?: number;
  verifyStartedAt?: number;
  windowSecondsBefore?: number;
  windowSecondsAfter?: number;
  targetProfileUrl?: string;
}

export interface TargetProfileInspectSnapshot {
  checkedAt: string;
  targetProfileUrl: string;
  result: PageVerificationResult;
  commentsCount: number;
  usedFastHtmlFallback: boolean;
  viaRenderApi?: boolean;
  hasCommentContainer?: boolean;
  totalCountHint?: number;
  pageTitle?: string;
  bodyPreview?: string;
  topComments: Array<{
    id: string;
    author: string;
    profileUrl: string;
    isBotAuthor: boolean;
    dataTimestamp: number | null;
    textPreview: string;
  }>;
  error?: string;
}

export class SteamSendVerifier {
  private lastVerifyDiagnostic: TargetProfileInspectSnapshot | null = null;

  constructor(
    private myProfileUrl: string,
    private logger: Logger,
    private mySteamId?: string
  ) {}

  public getLastVerifyDiagnostic(): TargetProfileInspectSnapshot | null {
    return this.lastVerifyDiagnostic;
  }

  public setBotSteamId(steamId: string): void {
    this.mySteamId = steamId;
  }

  /**
   * Normalizes text for resilient Steam comment verification across minor Steam formatting
   * differences (whitespace collapse, fullwidth tilde/punctuation, invisible characters).
   */
  public static normalizeForMatch(text: string): string {
    return (text || '')
      .replace(/[\u200B-\u200D\uFEFF\u2800]/g, '')
      .replace(/[～〜]/g, '~')
      .replace(/[！]/g, '!')
      .replace(/[？]/g, '?')
      .replace(/[，]/g, ',')
      .replace(/[。]/g, '.')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /**
   * Checks whether an observed comment text matches the expected reply text.
   * Supports exact/substring match plus resilient normalized matching (e.g. Steam collapsing
   * newlines or emoticon spacing on visual replies).
   */
  public static isTextMatched(actualText: string, expectedText: string): boolean {
    const cleanActual = (actualText || '').trim().replace(/\s+/g, ' ');
    const cleanExpected = (expectedText || '').trim().replace(/\s+/g, ' ');
    if (!cleanExpected) return false;
    if (cleanActual === cleanExpected || cleanActual.includes(cleanExpected)) {
      return true;
    }

    const normActual = SteamSendVerifier.normalizeForMatch(cleanActual);
    const normExpected = SteamSendVerifier.normalizeForMatch(cleanExpected);
    if (!normActual || !normExpected) return false;
    if (normActual === normExpected || normActual.includes(normExpected)) {
      return true;
    }

    // Compact comparison ignoring all spaces (helps with multiline emoticon/ASCII art)
    const compactActual = normActual.replace(/\s+/g, '');
    const compactExpected = normExpected.replace(/\s+/g, '');
    if (compactExpected.length >= 4 && (compactActual === compactExpected || compactActual.includes(compactExpected))) {
      return true;
    }

    return false;
  }

  /**
   * Helper: Matches whether a comment author matches the Bot's identity (URL or SteamID).
   */
  public static isSameAuthor(
    authorProfileUrl: string,
    authorMiniProfile: string,
    botProfileUrl: string,
    botSteamId?: string
  ): boolean {
    if (!botProfileUrl && !botSteamId) {
      return true; // No bot identity provided, cannot exclude
    }

    const normAuthor = authorProfileUrl ? authorProfileUrl.replace(/\/+$/, '').toLowerCase() : '';
    const normBot = botProfileUrl ? botProfileUrl.replace(/\/+$/, '').toLowerCase() : '';

    if (normAuthor && normBot && (normAuthor === normBot || normAuthor.endsWith(normBot) || normBot.endsWith(normAuthor))) {
      return true;
    }

    if (botSteamId) {
      if (authorProfileUrl && authorProfileUrl.includes(botSteamId)) {
        return true;
      }
      if (authorMiniProfile) {
        const trimmed = authorMiniProfile.trim();
        if (/^\d{17}$/.test(trimmed) && trimmed === botSteamId) {
          return true;
        }
        if (/^\d{1,10}$/.test(trimmed)) {
          try {
            const id64 = (76561197960265728n + BigInt(trimmed)).toString();
            if (id64 === botSteamId) {
              return true;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    return false;
  }

  /**
   * Helper: Checks if the comment's timestamp falls within the reasonable postAttempted window.
   */
  public static isWithinTimeWindow(
    dataTimestamp: number | null,
    postAttemptedAt?: number,
    windowBeforeSec = 60,
    windowAfterSec = 180
  ): boolean {
    if (!postAttemptedAt) {
      return true; // No time window provided
    }
    if (dataTimestamp === null || dataTimestamp === undefined || isNaN(dataTimestamp)) {
      return true; // Timestamp missing on element, do not rule out
    }
    const postAttemptSec = Math.floor(postAttemptedAt / 1000);
    const minSec = postAttemptSec - windowBeforeSec;
    const maxSec = postAttemptSec + windowAfterSec;
    return dataTimestamp >= minSec && dataTimestamp <= maxSec;
  }

  /**
   * Checks if target profile DOM has confirmed restriction elements before sending.
   */
  public async checkTargetDomRestricted(page: any): Promise<boolean> {
    try {
      const isRestricted = await page
        .$eval(
          '.commentthread_restricted, .profile_comment_area_restricted, #commentthread_Profile_empty_restricted',
          () => true
        )
        .catch(() => false);
      return Boolean(isRestricted);
    } catch {
      return false;
    }
  }

  /**
   * Reloads and verifies whether the posted comment or a moderation placeholder appears on the target profile.
   * Uses a fast-HTML (script-bypassed) read-only page whenever CDN script timeouts occur so verification
   * reliably reads server-rendered Steam profile comments instead of falsely dropping into UNCERTAIN.
   */
  public async verifyOnTargetProfile(
    page: any,
    targetProfileUrl: string,
    expectedTextOrOptions: string | VerifyCommentOptions,
    parsedCommentId?: string,
    browserManager?: any
  ): Promise<PageVerificationResult> {
    const baseOpts: VerifyCommentOptions =
      typeof expectedTextOrOptions === 'string'
        ? { expectedText: expectedTextOrOptions, parsedCommentId }
        : expectedTextOrOptions;
    const opts: VerifyCommentOptions = {
      ...baseOpts,
      targetProfileUrl: baseOpts.targetProfileUrl || targetProfileUrl
    };

    this.logger.info('SEND_VERIFYING', {
      targetProfileUrl,
      parsedCommentId: opts.parsedCommentId || parsedCommentId,
      expectedTextPreview: (opts.expectedText || '').substring(0, 30),
      postAttemptedAt: opts.postAttemptedAt
    });

    let ephemeralVerifyPage: any = null;
    let usedFastHtmlFallback = false;

    try {
      if (typeof page?.waitForTimeout === 'function') {
        await page.waitForTimeout(2000).catch(() => {});
      }

      const buildReloadUrl = () => {
        if (targetProfileUrl.includes('?')) {
          return `${targetProfileUrl}&_v=${Date.now()}`;
        }
        const withSlash = targetProfileUrl.endsWith('/') ? targetProfileUrl : `${targetProfileUrl}/`;
        return `${withSlash}?_v=${Date.now()}`;
      };

      // Primary fast & authoritative verification: query Steam's live /comment/Profile/render/{steamId}/-1/
      // JSON endpoint independently inside the authenticated browser context (~300ms, 15 latest comments,
      // immune to broken/empty full-profile HTML renders on proxy/CDN).
      if (
        opts.targetSteamId &&
        /^\d{17}$/.test(opts.targetSteamId) &&
        typeof page?.evaluate === 'function'
      ) {
        const apiRes = await this.verifyViaCommentRenderApi(page, opts.targetSteamId, opts, 15);
        if (apiRes === 'FOUND' || apiRes === 'MODERATION_PENDING') {
          return apiRes;
        }
      }

      // If fast HTML fallback is already active and we have a browserManager, prefer a clean read-only
      // ephemeral page (which skips slow steamstatic.com scripts) so verification finishes in ~1-2s.
      let activePage = page;
      if (
        browserManager &&
        typeof browserManager.isFastHtmlFallbackEnabled === 'function' &&
        browserManager.isFastHtmlFallbackEnabled() &&
        typeof browserManager.openEphemeralPage === 'function'
      ) {
        try {
          ephemeralVerifyPage = await browserManager.openEphemeralPage();
          activePage = ephemeralVerifyPage;
          usedFastHtmlFallback = true;
        } catch {
          activePage = page;
        }
      }

      try {
        await activePage.goto(buildReloadUrl(), { waitUntil: 'domcontentloaded', timeout: 20000 });
      } catch (gotoErr: any) {
        const gotoMsg = gotoErr?.message || String(gotoErr);
        const isTimeout = /Timeout|timed out/i.test(gotoMsg);

        if (
          isTimeout &&
          browserManager &&
          typeof browserManager.enableFastHtmlFallback === 'function' &&
          typeof browserManager.openEphemeralPage === 'function'
        ) {
          this.logger.warn('SEND_VERIFY_CDN_TIMEOUT_FAST_FALLBACK', {
            targetProfileUrl,
            error: gotoMsg,
            action: 'Switching verification to fast HTML page without blocking CDN scripts'
          });
          browserManager.enableFastHtmlFallback();
          if (ephemeralVerifyPage && typeof ephemeralVerifyPage.close === 'function') {
            await ephemeralVerifyPage.close().catch(() => {});
            ephemeralVerifyPage = null;
          }
          ephemeralVerifyPage = await browserManager.openEphemeralPage();
          activePage = ephemeralVerifyPage;
          usedFastHtmlFallback = true;
          await activePage.goto(buildReloadUrl(), { waitUntil: 'domcontentloaded', timeout: 20000 });
        } else if (
          isTimeout &&
          typeof activePage?.url === 'function' &&
          activePage.url().includes('steamcommunity.com')
        ) {
          // Main HTML already committed; inspect comments already parsed in DOM
          this.logger.warn('SEND_VERIFY_TIMEOUT_DOM_CONTINUE', {
            targetProfileUrl,
            url: activePage.url(),
            error: gotoMsg
          });
        } else {
          throw gotoErr;
        }
      }

      await activePage.waitForSelector('.commentthread_comments, .profile_comment_area', { timeout: 6000 }).catch(() => {});

      const result = await this.verifyCommentInPage(activePage, opts);
      if (this.lastVerifyDiagnostic) {
        this.lastVerifyDiagnostic.usedFastHtmlFallback = usedFastHtmlFallback;
      }

      // Secondary fallback: if full-page HTML failed to render comments (VERIFY_FAILED) and we have targetSteamId,
      // try Steam's official /comment/Profile/render/ JSON endpoint on the reloaded page as well.
      if (
        result === 'VERIFY_FAILED' &&
        opts.targetSteamId &&
        /^\d{17}$/.test(opts.targetSteamId) &&
        typeof activePage?.evaluate === 'function'
      ) {
        const apiFallback = await this.verifyViaCommentRenderApi(activePage, opts.targetSteamId, opts, 15);
        if (apiFallback === 'FOUND' || apiFallback === 'MODERATION_PENDING') {
          return apiFallback;
        }
      }
      return result;
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      this.logger.warn('SEND_VERIFY_EXCEPTION', {
        targetProfileUrl,
        error: errMsg
      });
      this.lastVerifyDiagnostic = {
        checkedAt: new Date().toISOString(),
        targetProfileUrl,
        result: 'VERIFY_FAILED',
        commentsCount: 0,
        usedFastHtmlFallback,
        topComments: [],
        error: errMsg
      };
      return 'VERIFY_FAILED';
    } finally {
      if (ephemeralVerifyPage && typeof ephemeralVerifyPage.close === 'function') {
        await ephemeralVerifyPage.close().catch(() => {});
      }
    }
  }

  /**
   * Scans existing comments in page DOM to confirm author, text, timestamp, or moderation notices.
   */
  public async verifyCommentInPage(
    page: any,
    expectedTextOrOptions: string | VerifyCommentOptions,
    parsedCommentId?: string
  ): Promise<PageVerificationResult> {
    try {
      const opts: VerifyCommentOptions =
        typeof expectedTextOrOptions === 'string'
          ? { expectedText: expectedTextOrOptions, parsedCommentId }
          : expectedTextOrOptions;

      const cleanExpected = (opts.expectedText || '').trim().replace(/\s+/g, ' ');
      const targetCommentId = opts.parsedCommentId || parsedCommentId;
      const botUrl = opts.botProfileUrl || this.myProfileUrl;
      const botId = opts.botSteamId || this.mySteamId;

      // 1. Direct parsedCommentId DOM existence check (Strongest proof of creation)
      if (targetCommentId && typeof page.$ === 'function') {
        const commentIdSelector = targetCommentId.startsWith('#')
          ? targetCommentId
          : `#${targetCommentId}`;
        const hasElement = await page.$(commentIdSelector).catch(() => null);
        if (hasElement) {
          const elText =
            (typeof hasElement.textContent === 'function'
              ? await hasElement.textContent().catch(() => '')
              : '') || '';
          const mod = SteamModerationDetector.detect(elText);
          if (mod.isModerationPending) {
            this.logger.info('SEND_VERIFY_COMMENT_ID_MODERATION', { parsedCommentId: targetCommentId });
            return 'MODERATION_PENDING';
          }
          const cleanActual = elText.trim().replace(/\s+/g, ' ');
          if (cleanActual === cleanExpected || cleanActual.includes(cleanExpected)) {
            this.logger.info('SEND_VERIFY_COMMENT_ID_MATCH', { parsedCommentId: targetCommentId });
            return 'FOUND';
          }
          // Element with the exact ID created by Steam exists in DOM! Even if text is hidden, it is under moderation
          this.logger.info('SEND_VERIFY_COMMENT_ID_EXISTS_UNDER_MODERATION', { parsedCommentId: targetCommentId });
          return 'MODERATION_PENDING';
        }
      }

      // 2. Scan individual comment items on target profile
      const comments = await page
        .$$eval('.commentthread_comment, .profile_comment_area .comment', (els: any[]) => {
          return els.map((el) => {
            if (!el) return null;
            // Support pre-parsed mock comment objects in unit tests
            if (typeof el === 'object' && el.text !== undefined && el.profileUrl !== undefined) {
              return el;
            }

            const authorLink = typeof el.querySelector === 'function'
              ? el.querySelector('.commentthread_author_link, .author a, .commentthread_comment_author a')
              : null;
            const avatarLink = typeof el.querySelector === 'function'
              ? el.querySelector('.commentthread_comment_avatar a, .commentthread_avatar a')
              : null;
            const authorText = authorLink ? authorLink.textContent?.trim() : '';
            const authorHref = authorLink
              ? ((authorLink as any).href || (typeof authorLink.getAttribute === 'function' ? authorLink.getAttribute('href') : '') || (typeof authorLink.getAttribute === 'function' ? authorLink.getAttribute('') : ''))
              : '';
            const avatarHref = avatarLink
              ? ((avatarLink as any).href || (typeof avatarLink.getAttribute === 'function' ? avatarLink.getAttribute('href') : ''))
              : '';

            // miniprofile or author steamid
            const rawMini =
              (authorLink && typeof authorLink.getAttribute === 'function' ? authorLink.getAttribute('data-miniprofile') : null) ||
              (avatarLink && typeof avatarLink.getAttribute === 'function' ? avatarLink.getAttribute('data-miniprofile') : null) ||
              (typeof el.getAttribute === 'function' ? el.getAttribute('data-miniprofile') : null) ||
              '';

            // timestamp from data-timestamp
            const timeEl = typeof el.querySelector === 'function'
              ? el.querySelector('.commentthread_comment_timestamp, [data-timestamp]')
              : null;
            const dataTimestampStr = timeEl && typeof timeEl.getAttribute === 'function'
              ? timeEl.getAttribute('data-timestamp')
              : null;
            const dataTimestamp = dataTimestampStr ? parseInt(dataTimestampStr, 10) : null;
            const timeTitle = timeEl && typeof timeEl.getAttribute === 'function' ? timeEl.getAttribute('title') : '';
            const timeText = timeEl ? timeEl.textContent?.trim() : '';

            const contentEl = typeof el.querySelector === 'function'
              ? el.querySelector('.commentthread_comment_text, .comment_text')
              : null;
            let text = '';
            if (contentEl) {
              if (typeof contentEl.cloneNode === 'function') {
                const clone = contentEl.cloneNode(true);
                if (typeof clone.querySelectorAll === 'function') {
                  const imgs = clone.querySelectorAll('img');
                  for (let i = 0; i < imgs.length; i++) {
                    const img = imgs[i];
                    const alt = (img.getAttribute && img.getAttribute('alt')) || '';
                    const src = (img.getAttribute && img.getAttribute('src')) || '';
                    let token = alt.trim();
                    if (!token && src) {
                      const m = src.match(/\/economy\/(?:emoticon|sticker)\/([^/?#]+)/i);
                      if (m) token = `:${m[1]}:`;
                    }
                    if (token && img.parentNode && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
                      img.parentNode.replaceChild(document.createTextNode(token), img);
                    }
                  }
                  const brs = clone.querySelectorAll('br');
                  for (let i = 0; i < brs.length; i++) {
                    const br = brs[i];
                    if (br.parentNode && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
                      br.parentNode.replaceChild(document.createTextNode('\n'), br);
                    }
                  }
                }
                text = (clone.textContent || '').trim();
              } else {
                text = contentEl.textContent?.trim() || '';
              }
            }
            const fullText = el.textContent?.trim() || '';

            return {
              id: el.id || '',
              author: authorText,
              profileUrl: authorHref || avatarHref || '',
              rawMini: rawMini || '',
              dataTimestamp,
              timeTitle,
              timeText,
              text,
              fullText
            };
          }).filter(Boolean);
        })
        .catch(() => []);

      const recordInspection = (
        result: PageVerificationResult,
        extra?: {
          hasCommentContainer?: boolean;
          totalCountHint?: number;
          pageTitle?: string;
          bodyPreview?: string;
          viaRenderApi?: boolean;
        }
      ): PageVerificationResult => {
        const targetUrl =
          opts.targetProfileUrl ||
          (typeof page?.url === 'function' ? page.url() : '') ||
          '';
        const topComments = (comments || []).slice(0, 5).map((c: any) => ({
          id: String(c.id || ''),
          author: String(c.author || ''),
          profileUrl: String(c.profileUrl || ''),
          isBotAuthor: SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId),
          dataTimestamp: c.dataTimestamp ?? null,
          textPreview: String(c.text || c.fullText || '').replace(/\s+/g, ' ').trim().substring(0, 80)
        }));
        this.lastVerifyDiagnostic = {
          checkedAt: new Date().toISOString(),
          targetProfileUrl: targetUrl,
          result,
          commentsCount: (comments || []).length,
          usedFastHtmlFallback: false,
          viaRenderApi: extra?.viaRenderApi,
          hasCommentContainer: extra?.hasCommentContainer,
          totalCountHint: extra?.totalCountHint,
          pageTitle: extra?.pageTitle,
          bodyPreview: extra?.bodyPreview,
          topComments
        };
        this.logger.info('TARGET_PROFILE_COMMENTS_INSPECTED', {
          targetProfileUrl: targetUrl,
          result,
          commentsCount: (comments || []).length,
          hasCommentContainer: extra?.hasCommentContainer,
          totalCountHint: extra?.totalCountHint,
          pageTitle: extra?.pageTitle,
          bodyPreview: extra?.bodyPreview,
          topComments
        });
        return result;
      };

      let skippedOtherModerationCount = 0;

      for (const c of comments) {
        // A. Match parsedCommentId if present in scanned list
        if (targetCommentId && c.id === targetCommentId) {
          const modDetect =
            SteamModerationDetector.detect(c.text || '') ||
            SteamModerationDetector.detect(c.fullText || '');
          if (modDetect.isModerationPending) {
            return recordInspection('MODERATION_PENDING');
          }
          if (SteamSendVerifier.isTextMatched(c.text || c.fullText || '', cleanExpected)) {
            return recordInspection('FOUND');
          }
          return recordInspection('MODERATION_PENDING');
        }

        // B. Moderation Placeholder Check (Must bind to current send per Safety Rule 2)
        const textMod = SteamModerationDetector.detect(c.text || '');
        const fullMod = SteamModerationDetector.detect(c.fullText || '');
        const hasModNotice = textMod.isModerationPending || fullMod.isModerationPending;

        if (hasModNotice) {
          // 1. Direct comment ID match
          if (targetCommentId && c.id === targetCommentId) {
            this.logger.info('SEND_VERIFY_MODERATION_COMMENT_ID_MATCH', { commentId: c.id });
            return recordInspection('MODERATION_PENDING');
          }

          const isAuthorMatched = SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId);
          const isTimeMatched = SteamSendVerifier.isWithinTimeWindow(
            c.dataTimestamp,
            opts.postAttemptedAt,
            opts.windowSecondsBefore ?? 60,
            opts.windowSecondsAfter ?? 180
          );

          // 2. Author and time window match
          if (isAuthorMatched && isTimeMatched) {
            this.logger.info('SEND_VERIFY_MODERATION_BOUND_MATCH', {
              commentId: c.id,
              author: c.author,
              profileUrl: c.profileUrl
            });
            return recordInspection('MODERATION_PENDING');
          }

          // 3. Foreign user or old historical moderation notice
          const isExplicitOtherAuthor = Boolean(c.profileUrl) && !isAuthorMatched;
          const isHistorical = c.dataTimestamp !== null && c.dataTimestamp !== undefined && !isTimeMatched;
          if (isExplicitOtherAuthor || isHistorical) {
            skippedOtherModerationCount++;
            this.logger.info('SEND_VERIFY_OTHER_MODERATION_SKIPPED', {
              commentId: c.id,
              author: c.author,
              profileUrl: c.profileUrl,
              dataTimestamp: c.dataTimestamp
            });
            continue;
          }

          // 4. Anonymous / unbound moderation placeholder -> cannot authoritatively bind to this send!
          // Per requirement: lower confidence, if insufficient evidence -> VERIFY_FAILED (maps to UNCERTAIN)
          this.logger.warn('SEND_VERIFY_MODERATION_UNBOUND_INSUFFICIENT', {
            commentId: c.id,
            reason: 'Moderation notice found but cannot be authoritatively bound to current send'
          });
          return recordInspection('VERIFY_FAILED');
        }

        // C. Check Text Match (exact, substring, or normalized Steam-formatting match)
        const isTextMatched = SteamSendVerifier.isTextMatched(c.text || '', cleanExpected);
        if (!isTextMatched) {
          continue;
        }

        // D. Identity Constraint Check: MUST be authored by the Bot!
        const isAuthorMatched = SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId);
        if (!isAuthorMatched) {
          this.logger.info('SEND_VERIFY_OTHER_USER_SAME_TEXT_SKIPPED', {
            commentId: c.id,
            author: c.author,
            profileUrl: c.profileUrl,
            expectedAuthor: botUrl
          });
          continue;
        }

        // E. Time Window Constraint Check: MUST be within postAttemptedAt reasonable window!
        const isTimeMatched = SteamSendVerifier.isWithinTimeWindow(
          c.dataTimestamp,
          opts.postAttemptedAt,
          opts.windowSecondsBefore ?? 60,
          opts.windowSecondsAfter ?? 180
        );
        if (!isTimeMatched) {
          this.logger.info('SEND_VERIFY_HISTORICAL_COMMENT_SKIPPED', {
            commentId: c.id,
            commentTimestamp: c.dataTimestamp,
            postAttemptedAt: opts.postAttemptedAt
          });
          continue;
        }

        // All 3 constraints satisfied: Content + Bot Identity + Time Window!
        this.logger.info('SEND_VERIFY_CONFIRMED_MATCH', {
          commentId: c.id,
          author: c.author,
          timestamp: c.dataTimestamp
        });
        return recordInspection('FOUND');
      }

      // 3 & 4. Fallback container/body moderation checks ONLY when Step 2 did NOT already evaluate
      // individual comment elements (prevents another user's or historical moderated comment from
      // falsely matching the bot's failed/unsubmitted reply as MODERATION_PENDING).
      if (comments.length === 0 && skippedOtherModerationCount === 0) {
        const threadText =
          typeof page.$eval === 'function'
            ? await page
                .$eval(
                  '.commentthread_comments, .profile_comment_area, .commentthread_area',
                  (el: any) => {
                    if (!el) return '';
                    if (typeof el.cloneNode === 'function') {
                      const clone = el.cloneNode(true);
                      if (typeof clone.querySelectorAll === 'function') {
                        const items = clone.querySelectorAll('.commentthread_comment, .comment');
                        for (const item of items) item.remove();
                      }
                      return clone.textContent || '';
                    }
                    return el.textContent || '';
                  }
                )
                .catch(() => '')
            : '';
        if (typeof threadText === 'string' && threadText) {
          const threadMod = SteamModerationDetector.detect(threadText);
          if (threadMod.isModerationPending) {
            this.logger.info('SEND_VERIFY_THREAD_MODERATION_DETECTED', {
              matchedPattern: threadMod.matchedPattern
            });
            return recordInspection('MODERATION_PENDING');
          }
        }

        const pageBodyText =
          typeof page.evaluate === 'function'
            ? await page
                .evaluate(() => {
                  if (!document.body) return '';
                  const clone = document.body.cloneNode(true) as HTMLElement;
                  const items = clone.querySelectorAll('.commentthread_comment, .profile_comment_area .comment');
                  for (const item of Array.from(items)) item.remove();
                  return clone.innerText || clone.textContent || '';
                })
                .catch(() => '')
            : '';
        if (typeof pageBodyText === 'string' && pageBodyText) {
          const bodyMod = SteamModerationDetector.detect(pageBodyText);
          if (bodyMod.isModerationPending) {
            this.logger.info('SEND_VERIFY_BODY_MODERATION_DETECTED', {
              matchedPattern: bodyMod.matchedPattern
            });
            return recordInspection('MODERATION_PENDING');
          }
        }

        // Empty-DOM Safety Guard:
        // If 0 comments were found in a real browser DOM, verify whether Steam's comment container
        // actually rendered (and didn't claim totalcount > 0). NEVER treat a broken/429/502/empty
        // HTML page as authoritative NOT_FOUND (which would falsely trigger duplicate resends!).
        if (typeof page.evaluate === 'function') {
          const domProbe: any = await page
            .evaluate(() => {
              if (typeof document === 'undefined' || !document.body) return null;
              const container = document.querySelector(
                '.commentthread_comments, .profile_comment_area, .commentthread_area'
              );
              const totalEl = document.querySelector('[id$="_totalcount"]');
              const totalCountHint = totalEl
                ? parseInt((totalEl.textContent || '').replace(/[^\d]/g, ''), 10) || 0
                : 0;
              const restrictedEl = document.querySelector(
                '.commentthread_restricted, .profile_comment_area_restricted, #commentthread_Profile_empty_restricted'
              );
              return {
                isDomProbe: true,
                pageTitle: document.title || '',
                hasCommentContainer: Boolean(container),
                totalCountHint,
                isRestricted: Boolean(restrictedEl),
                bodyPreview: (document.body.innerText || document.body.textContent || '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 180)
              };
            })
            .catch(() => null);

          if (domProbe && domProbe.isDomProbe === true) {
            if ((!domProbe.hasCommentContainer && !domProbe.isRestricted) || domProbe.totalCountHint > 0) {
              this.logger.warn('SEND_VERIFY_EMPTY_OR_BROKEN_DOM', {
                targetProfileUrl: opts.targetProfileUrl,
                hasCommentContainer: domProbe.hasCommentContainer,
                totalCountHint: domProbe.totalCountHint,
                pageTitle: domProbe.pageTitle,
                bodyPreview: domProbe.bodyPreview
              });
              return recordInspection('VERIFY_FAILED', {
                hasCommentContainer: domProbe.hasCommentContainer,
                totalCountHint: domProbe.totalCountHint,
                pageTitle: domProbe.pageTitle,
                bodyPreview: domProbe.bodyPreview
              });
            }
          }
        }
      }

      return recordInspection('NOT_FOUND');
    } catch (err: any) {
      this.logger.warn('SEND_VERIFY_IN_PAGE_EXCEPTION', {
        error: err.message || String(err)
      });
      return 'VERIFY_FAILED';
    }
  }

  /**
   * Authoritative Steam JSON API Verification:
   * Queries GET /comment/Profile/render/{targetSteamId64}/-1/?start=0&count=N inside the
   * authenticated browser context and inspects the live comments_html returned by Steam.
   * Immune to full-profile HTML CDN timeouts, WattToolkit/hosts HTML glitches, and high-traffic walls.
   */
  public async verifyViaCommentRenderApi(
    page: any,
    targetSteamId64: string,
    opts: VerifyCommentOptions,
    count: number = 15
  ): Promise<PageVerificationResult> {
    if (!targetSteamId64 || !/^\d{17}$/.test(targetSteamId64) || typeof page?.evaluate !== 'function') {
      return 'VERIFY_FAILED';
    }

    try {
      const apiPayload: any = await page
        .evaluate(
          ({ steamId, limit }: { steamId: string; limit: number }) => {
            return new Promise((resolve) => {
              if (
                typeof XMLHttpRequest !== 'function' ||
                typeof DOMParser !== 'function' ||
                (typeof location === 'object' &&
                  location.hostname &&
                  !location.hostname.endsWith('steamcommunity.com'))
              ) {
                resolve({ isRenderApiResult: false });
                return;
              }
              try {
                const xhr = new XMLHttpRequest();
                xhr.open(
                  'GET',
                  `/comment/Profile/render/${steamId}/-1/?start=0&count=${limit}&_r=${Date.now()}`,
                  true
                );
                xhr.withCredentials = true;
                xhr.timeout = 10000;
                xhr.setRequestHeader('Accept', 'application/json, text/javascript, */*; q=0.01');
                xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
                xhr.onload = () => {
                  const httpStatus = xhr.status;
                  if (httpStatus < 200 || httpStatus >= 300) {
                    resolve({ isRenderApiResult: true, ok: false, httpStatus, error: `HTTP_${httpStatus}` });
                    return;
                  }
                  try {
                    const json = JSON.parse(xhr.responseText || '');
                    if (!json || !json.success || typeof json.comments_html !== 'string') {
                      resolve({
                        isRenderApiResult: true,
                        ok: false,
                        httpStatus,
                        error: (json && json.error) || 'RENDER_API_NOT_SUCCESS'
                      });
                      return;
                    }

                    const doc = new DOMParser().parseFromString(json.comments_html, 'text/html');
                    const els = Array.from(doc.querySelectorAll('.commentthread_comment, .comment'));
                    const comments = els.map((el: any) => {
                      const authorLink = el.querySelector('.commentthread_author_link, .author a, .commentthread_comment_author a');
                      const avatarLink = el.querySelector('.commentthread_comment_avatar a, .commentthread_avatar a');
                      const authorText = authorLink ? (authorLink.textContent || '').trim() : '';
                      const authorHref = authorLink ? (authorLink.getAttribute('href') || '') : '';
                      const avatarHref = avatarLink ? (avatarLink.getAttribute('href') || '') : '';
                      const rawMini =
                        (authorLink && authorLink.getAttribute('data-miniprofile')) ||
                        (avatarLink && avatarLink.getAttribute('data-miniprofile')) ||
                        el.getAttribute('data-miniprofile') ||
                        '';
                      const timeEl = el.querySelector('.commentthread_comment_timestamp, [data-timestamp]');
                      const dataTimestampStr = timeEl ? timeEl.getAttribute('data-timestamp') : null;
                      const dataTimestamp = dataTimestampStr ? parseInt(dataTimestampStr, 10) : null;

                      const contentEl = el.querySelector('.commentthread_comment_text, .comment_text');
                      let text = '';
                      if (contentEl) {
                        const clone = contentEl.cloneNode(true);
                        const imgs = clone.querySelectorAll('img');
                        for (let i = 0; i < imgs.length; i++) {
                          const img = imgs[i];
                          const alt = (img.getAttribute && img.getAttribute('alt')) || '';
                          const src = (img.getAttribute && img.getAttribute('src')) || '';
                          let token = alt.trim();
                          if (!token && src) {
                            const m = src.match(/\/economy\/(?:emoticon|sticker)\/([^/?#]+)/i);
                            if (m) token = `:${m[1]}:`;
                          }
                          if (token && img.parentNode) {
                            img.parentNode.replaceChild(doc.createTextNode(token), img);
                          }
                        }
                        const brs = clone.querySelectorAll('br');
                        for (let i = 0; i < brs.length; i++) {
                          const br = brs[i];
                          if (br.parentNode) br.parentNode.replaceChild(doc.createTextNode('\n'), br);
                        }
                        text = (clone.textContent || '').trim();
                      }

                      return {
                        id: el.id || '',
                        author: authorText,
                        profileUrl: authorHref || avatarHref || '',
                        rawMini: rawMini || '',
                        dataTimestamp,
                        text,
                        fullText: (el.textContent || '').trim()
                      };
                    });

                    resolve({
                      isRenderApiResult: true,
                      ok: true,
                      httpStatus,
                      totalCount: typeof json.total_count === 'number'
                        ? json.total_count
                        : parseInt(String(json.total_count || '0'), 10) || 0,
                      comments
                    });
                  } catch (parseErr: any) {
                    resolve({
                      isRenderApiResult: true,
                      ok: false,
                      httpStatus,
                      error: parseErr?.message || 'JSON_PARSE_ERROR'
                    });
                  }
                };
                xhr.onerror = () => resolve({ isRenderApiResult: true, ok: false, error: 'XHR_NETWORK_ERROR' });
                xhr.ontimeout = () => resolve({ isRenderApiResult: true, ok: false, error: 'XHR_TIMEOUT_10000MS' });
                xhr.send();
              } catch (e: any) {
                resolve({ isRenderApiResult: true, ok: false, error: e?.message || String(e) });
              }
            });
          },
          { steamId: targetSteamId64, limit: count }
        )
        .catch(() => null);

      if (!apiPayload || apiPayload.isRenderApiResult !== true) {
        return 'VERIFY_FAILED';
      }

      if (!apiPayload.ok) {
        this.logger.warn('TARGET_PROFILE_RENDER_API_FAILED', {
          targetSteamId64,
          targetProfileUrl: opts.targetProfileUrl,
          httpStatus: apiPayload.httpStatus,
          error: apiPayload.error
        });
        return 'VERIFY_FAILED';
      }

      const comments: any[] = Array.isArray(apiPayload.comments) ? apiPayload.comments : [];
      const totalCount: number = typeof apiPayload.totalCount === 'number' ? apiPayload.totalCount : 0;
      const cleanExpected = (opts.expectedText || '').trim().replace(/\s+/g, ' ');
      const targetCommentId = opts.parsedCommentId;
      const botUrl = opts.botProfileUrl || this.myProfileUrl;
      const botId = opts.botSteamId || this.mySteamId;

      const recordApiResult = (result: PageVerificationResult): PageVerificationResult => {
        const topComments = comments.slice(0, 5).map((c: any) => ({
          id: String(c.id || ''),
          author: String(c.author || ''),
          profileUrl: String(c.profileUrl || ''),
          isBotAuthor: SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId),
          dataTimestamp: c.dataTimestamp ?? null,
          textPreview: String(c.text || c.fullText || '').replace(/\s+/g, ' ').trim().substring(0, 80)
        }));
        this.lastVerifyDiagnostic = {
          checkedAt: new Date().toISOString(),
          targetProfileUrl: opts.targetProfileUrl || `https://steamcommunity.com/profiles/${targetSteamId64}`,
          result,
          commentsCount: comments.length,
          usedFastHtmlFallback: false,
          viaRenderApi: true,
          hasCommentContainer: true,
          totalCountHint: totalCount,
          topComments
        };
        this.logger.info('TARGET_PROFILE_RENDER_API_INSPECTED', {
          targetSteamId64,
          targetProfileUrl: opts.targetProfileUrl,
          result,
          totalCount,
          commentsCount: comments.length,
          topComments
        });
        return result;
      };

      for (const c of comments) {
        if (targetCommentId && c.id === targetCommentId) {
          const modDetect =
            SteamModerationDetector.detect(c.text || '') ||
            SteamModerationDetector.detect(c.fullText || '');
          if (modDetect.isModerationPending) {
            return recordApiResult('MODERATION_PENDING');
          }
          if (SteamSendVerifier.isTextMatched(c.text || c.fullText || '', cleanExpected)) {
            return recordApiResult('FOUND');
          }
          return recordApiResult('MODERATION_PENDING');
        }

        const textMod = SteamModerationDetector.detect(c.text || '');
        const fullMod = SteamModerationDetector.detect(c.fullText || '');
        if (textMod.isModerationPending || fullMod.isModerationPending) {
          const isAuthorMatched = SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId);
          const isTimeMatched = SteamSendVerifier.isWithinTimeWindow(
            c.dataTimestamp,
            opts.postAttemptedAt,
            opts.windowSecondsBefore ?? 60,
            opts.windowSecondsAfter ?? 180
          );
          if (isAuthorMatched && isTimeMatched) {
            return recordApiResult('MODERATION_PENDING');
          }
          continue;
        }

        if (!SteamSendVerifier.isTextMatched(c.text || '', cleanExpected)) continue;
        if (!SteamSendVerifier.isSameAuthor(c.profileUrl, c.rawMini, botUrl, botId)) continue;
        if (
          !SteamSendVerifier.isWithinTimeWindow(
            c.dataTimestamp,
            opts.postAttemptedAt,
            opts.windowSecondsBefore ?? 60,
            opts.windowSecondsAfter ?? 180
          )
        ) {
          continue;
        }
        return recordApiResult('FOUND');
      }

      if (comments.length === 0 && totalCount > 0) {
        return recordApiResult('VERIFY_FAILED');
      }

      return recordApiResult('NOT_FOUND');
    } catch (err: any) {
      this.logger.warn('TARGET_PROFILE_RENDER_API_EXCEPTION', {
        targetSteamId64,
        error: err?.message || String(err)
      });
      return 'VERIFY_FAILED';
    }
  }
}

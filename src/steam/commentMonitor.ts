import { SteamBrowserManager } from './browser';
import { Logger } from '../utils/logger';
import { SteamSessionManager } from './session';
import type { SteamHttpClient } from './steamHttpClient';

export interface DiscoveredComment {
  commentId: string;
  commenterName: string;
  commenterProfileUrl: string;
  commenterSteamId: string;
  content: string;
  timestampStr?: string;
  sourceBoardKey?: string;
  sourceBoardTitle?: string;
}

export class CommentMonitor {
  private lastSessionValid: boolean = true;
  public hasSessionCheckResult: boolean = false;
  public catchupLimitExceeded: boolean = false;
  public lastFetchComplete: boolean = true;
  public lastFetchError: { message: string; isLifecycleError: boolean } | null = null;
  public lastCatchupStats: {
    fetchedCount: number;
    pageCount: number;
    oldestId: string | null;
    newestId: string | null;
  } = {
    fetchedCount: 0,
    pageCount: 0,
    oldestId: null,
    newestId: null
  };

  private navigationTimeoutMs: number;
  private httpClient: SteamHttpClient | null = null;
  private shouldUseHttpEngineFn: (() => boolean) | null = null;

  constructor(
    private browserManager: SteamBrowserManager,
    private myProfileUrl: string,
    private logger: Logger,
    navigationTimeoutMs: number = 35000
  ) {
    this.navigationTimeoutMs = Math.max(10000, navigationTimeoutMs);
  }

  public setProfileUrl(url: string): void {
    this.myProfileUrl = url || '';
  }

  public setNavigationTimeoutMs(timeoutMs: number): void {
    if (timeoutMs && timeoutMs >= 10000) {
      this.navigationTimeoutMs = timeoutMs;
    }
  }

  public setHttpClient(client: SteamHttpClient | null, shouldUseHttpEngine?: () => boolean): void {
    this.httpClient = client;
    this.shouldUseHttpEngineFn = shouldUseHttpEngine || null;
  }

  private isUsingHttpEngine(): boolean {
    if (!this.httpClient) return false;
    if (this.shouldUseHttpEngineFn) return Boolean(this.shouldUseHttpEngineFn());
    return this.httpClient.isAuthenticatedReady();
  }

  public isSessionValid(): boolean {
    return this.lastSessionValid;
  }

  public setSessionValid(valid: boolean): void {
    this.lastSessionValid = valid;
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

  public async extractCommentsFromPage(page: any): Promise<DiscoveredComment[]> {
    return await CommentMonitor.raceWithTimeout(
      page.$$eval(
        '.commentthread_comment',
        (elements: any[]) => {
          const results: any[] = [];
          for (const el of elements) {
            // e.g. id="comment_123456789"
            const commentId = el.id || el.getAttribute('data-commentid') || '';
            const authorEl = el.querySelector('.commentthread_author_link');
            const commenterName = authorEl ? authorEl.textContent.trim() : '';
            const commenterProfileUrl = authorEl ? authorEl.getAttribute('href') : '';

            // Extract Steam ID from author avatar, profile link, or nested data attributes
            const avatarEl = el.querySelector('.commentthread_comment_avatar a');
            const miniEl = el.querySelector('[data-miniprofile]');
            const steamIdEl = el.querySelector('[data-steamid]');
            const profileUrl = commenterProfileUrl || (avatarEl ? avatarEl.getAttribute('href') : '') || '';

            // Extract steamid from data-steamid, miniprofile, or numeric profile URL
            let commenterSteamId = '';
            const rawSteamIdAttr =
              el.getAttribute('data-steamid') ||
              (authorEl ? authorEl.getAttribute('data-steamid') : null) ||
              (avatarEl ? avatarEl.getAttribute('data-steamid') : null) ||
              (steamIdEl ? steamIdEl.getAttribute('data-steamid') : null) ||
              '';
            if (/^\d{17}$/.test(String(rawSteamIdAttr).trim())) {
              commenterSteamId = String(rawSteamIdAttr).trim();
            }

            if (!commenterSteamId) {
              const rawMini =
                (authorEl ? authorEl.getAttribute('data-miniprofile') : null) ||
                (avatarEl ? avatarEl.getAttribute('data-miniprofile') : null) ||
                el.getAttribute('data-miniprofile') ||
                (miniEl ? miniEl.getAttribute('data-miniprofile') : null) ||
                '';

              if (rawMini) {
                const trimmedMini = String(rawMini).trim();
                if (/^\d{17}$/.test(trimmedMini)) {
                  commenterSteamId = trimmedMini;
                } else if (/^\d{1,10}$/.test(trimmedMini)) {
                  try {
                    const id64 = (76561197960265728n + BigInt(trimmedMini)).toString();
                    if (/^\d{17}$/.test(id64)) {
                      commenterSteamId = id64;
                    }
                  } catch {}
                }
              }
            }

            if (!commenterSteamId && profileUrl) {
              const match = profileUrl.match(/\/profiles\/(\d{17})/);
              if (match) {
                commenterSteamId = match[1];
              }
            }

            const textEl = el.querySelector('.commentthread_comment_text');
            let content = '';
            if (textEl) {
              const clone = textEl.cloneNode(true);
              // Preserve Steam emoticon / sticker <img> elements via their :name: alt text or src basename
              const imgs = clone.querySelectorAll('img');
              for (const img of imgs) {
                const alt = (img.getAttribute('alt') || '').trim();
                let token = alt;
                if (!token) {
                  const src = img.getAttribute('src') || '';
                  const emMatch = src.match(/\/economy\/(?:emoticon|sticker)\/([^/?#]+)/i);
                  if (emMatch && emMatch[1]) {
                    token = `:${emMatch[1]}:`;
                  }
                }
                if (token) {
                  img.replaceWith(token);
                }
              }
              const brs = clone.querySelectorAll('br');
              for (const br of brs) {
                br.replaceWith('\n');
              }
              content = (clone.textContent || '').trim();
            }
            const timeEl = el.querySelector('.commentthread_comment_timestamp');
            const timestampStr = timeEl ? timeEl.textContent.trim() : '';

            if (commentId && content && profileUrl) {
              results.push({
                commentId,
                commenterName,
                commenterProfileUrl: profileUrl,
                commenterSteamId,
                content,
                timestampStr
              });
            }
          }
          return results;
        }
      ),
      15000,
      'EXTRACT_COMMENTS_EVAL'
    );
  }

  public static async triggerNextPage(page: any): Promise<boolean> {
    try {
      const paged: any = await CommentMonitor.raceWithTimeout(
        page.evaluate(async () => {
          const getSig = () => Array.from(document.querySelectorAll('.commentthread_comment'))
            .map((el: any) => el.id || el.getAttribute('data-commentid') || '')
            .filter(Boolean)
            .join(',');

          const prevSig = getSig();

          // Method 1: Check window.g_rgCommentThreads for native Steam comment thread instance
          const threads = (window as any).g_rgCommentThreads;
          if (threads) {
            for (const key of Object.keys(threads)) {
              const t = threads[key];
              if (t && typeof t.NextPage === 'function') {
                const prevPage = t.m_iCurrentPage;
                t.NextPage();
                return { triggered: true, fromDom: true, prevPage, prevSig };
              }
            }
          }

          // Method 2: Check pagination buttons in DOM
          const pageBtns = Array.from(document.querySelectorAll('.commentthread_pagelinks .pagebtn'));
          const nextBtn = pageBtns.find((el: any) =>
            el.textContent.includes('>') ||
            el.id.includes('next') ||
            (el.getAttribute('onclick') && el.getAttribute('onclick').includes('NextPage'))
          ) || pageBtns[pageBtns.length - 1];

          if (nextBtn && !nextBtn.classList.contains('disabled')) {
            (nextBtn as HTMLElement).click();
            return { triggered: true, fromDom: true, prevPage: null, prevSig };
          }
          return { triggered: false, fromDom: true };
        }),
        15000,
        'TRIGGER_NEXT_PAGE'
      );

      if (!paged || !paged.triggered) {
        return false;
      }

      // Real DOM: poll until comment list or m_iCurrentPage changes (up to 5000ms) instead of fixed blind sleep
      if (paged.fromDom && typeof page.evaluate === 'function') {
        const deadline = Date.now() + 5000;
        let settled = false;
        while (Date.now() < deadline) {
          if (typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(250);
          } else {
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          try {
            const state: any = await CommentMonitor.raceWithTimeout(
              page.evaluate((expected: { prevPage: any; prevSig: string }) => {
                const sig = Array.from(document.querySelectorAll('.commentthread_comment'))
                  .map((el: any) => el.id || el.getAttribute('data-commentid') || '')
                  .filter(Boolean)
                  .join(',');
                let currentPage: any = null;
                const threads = (window as any).g_rgCommentThreads;
                if (threads) {
                  for (const key of Object.keys(threads)) {
                    if (threads[key] && typeof threads[key].m_iCurrentPage !== 'undefined') {
                      currentPage = threads[key].m_iCurrentPage;
                      break;
                    }
                  }
                }
                const pageChanged = expected.prevPage !== null && expected.prevPage !== undefined && currentPage !== null && currentPage !== expected.prevPage;
                const sigChanged = Boolean(sig && sig !== expected.prevSig);
                return { changed: sigChanged || (pageChanged && sig.length > 0) };
              }, { prevPage: paged.prevPage, prevSig: paged.prevSig || '' }),
              5000,
              'POLL_NEXT_PAGE_DOM'
            );
            if (state && state.changed) {
              settled = true;
              break;
            }
          } catch {
            break;
          }
        }
        if (settled && typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(150);
        }
        return settled;
      } else if (typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(1500);
      }
      return true;
    } catch {
      return false;
    }
  }

  public async triggerNextPage(page: any): Promise<boolean> {
    return CommentMonitor.triggerNextPage(page);
  }

  public async fetchComments(
    lastSeenCommentId?: string,
    maxCatchup: number = 500,
    options?: { includeCommentIds?: string[] }
  ): Promise<DiscoveredComment[]> {
    const includeSet = new Set<string>(
      Array.isArray(options?.includeCommentIds) ? options!.includeCommentIds.filter(Boolean) : []
    );
    this.lastFetchComplete = true;
    this.lastFetchError = null;
    this.hasSessionCheckResult = false;

    const effectiveProfileUrl = this.myProfileUrl || this.httpClient?.getStoredSession()?.profileUrl || '';
    if (!effectiveProfileUrl) {
      this.logger.warn('MONITOR_SKIPPED', 'STEAM_PROFILE_URL is not configured');
      return [];
    }

    this.catchupLimitExceeded = false;
    this.lastCatchupStats = {
      fetchedCount: 0,
      pageCount: 1,
      oldestId: null,
      newestId: null
    };

    // V2.0 Pure HTTP Engine Path: directly polls Steam's live `/comment/Profile/render/` JSON API with zero browser
    if (this.httpClient && this.isUsingHttpEngine()) {
      try {
        this.logger.info('MONITOR_REFRESHING', {
          profileUrl: effectiveProfileUrl,
          lastSeenCommentId: lastSeenCommentId || null,
          maxCatchup,
          transport: 'pure_http',
          reason: 'NEW_CYCLE_POLL'
        });

        const httpResult = await this.httpClient.fetchMyCommentsCatchup(
          effectiveProfileUrl,
          lastSeenCommentId || null,
          maxCatchup,
          Array.from(includeSet)
        );

        this.lastFetchComplete = httpResult.complete;
        this.lastSessionValid = true;
        this.hasSessionCheckResult = true;
        this.catchupLimitExceeded = !httpResult.complete && httpResult.comments.length >= maxCatchup;
        this.lastCatchupStats = {
          fetchedCount: httpResult.comments.length,
          pageCount: httpResult.pageCount || 1,
          oldestId: httpResult.comments.length > 0 ? httpResult.comments[httpResult.comments.length - 1].commentId : null,
          newestId: httpResult.comments.length > 0 ? httpResult.comments[0].commentId : null
        };

        this.logger.info('MONITOR_FETCHED', {
          count: httpResult.comments.length,
          commentIds: httpResult.comments.map((c) => c.commentId),
          latestCommentId: httpResult.comments.length > 0 ? httpResult.comments[0].commentId : null,
          latestAuthor: httpResult.comments.length > 0 ? httpResult.comments[0].commenterName : null,
          pageCount: httpResult.pageCount,
          transport: 'pure_http',
          catchupLimitExceeded: this.catchupLimitExceeded
        });

        return httpResult.comments;
      } catch (e: any) {
        const msg = e?.message || String(e);
        this.lastFetchComplete = false;
        this.lastFetchError = { message: msg, isLifecycleError: false };
        this.logger.error('MONITOR_FETCH_ERROR', { error: msg, transport: 'pure_http' });
        return [];
      }
    }

    let page: any = null;
    let cdpSession: any = null;
    try {
      for (let navAttempt = 1; navAttempt <= 2; navAttempt++) {
        page = await this.browserManager.openEphemeralPage();
        this.logger.info('MONITOR_REFRESHING', {
          profileUrl: this.myProfileUrl,
          lastSeenCommentId: lastSeenCommentId || null,
          maxCatchup,
          attempt: navAttempt,
          reason: 'NEW_CYCLE_POLL'
        });

        // 1. Disable HTTP caching on this request to ensure latest Steam comment state
        try {
          cdpSession = await page.context().newCDPSession(page);
          await cdpSession.send('Network.setCacheDisabled', { cacheDisabled: true });
        } catch {
          // Fallback for browsers without direct CDP session support
        }

        // 2. Fresh navigation to Steam profile with cache-busting timestamp parameter
        const freshUrl = this.myProfileUrl.includes('?')
          ? `${this.myProfileUrl}&_t=${Date.now()}`
          : `${this.myProfileUrl}?_t=${Date.now()}`;

        try {
          await page.goto(freshUrl, {
            waitUntil: 'domcontentloaded',
            timeout: this.navigationTimeoutMs
          });
          break;
        } catch (gotoErr: any) {
          const gotoMsg = gotoErr?.message || String(gotoErr);
          const isClosedErr = /Target page, context or browser has been closed|Browser.*closed|Protocol error|browserContext|Target closed/i.test(gotoMsg);
          const canRecover =
            navAttempt === 1 &&
            isClosedErr &&
            typeof (this.browserManager as any).resetContext === 'function' &&
            !(typeof (this.browserManager as any).isBrowserClosing === 'function' && (this.browserManager as any).isBrowserClosing());
          if (canRecover) {
            this.logger.warn('MONITOR_CONTEXT_RECOVERING_ON_GOTO', { error: gotoMsg });
            if (cdpSession && typeof cdpSession.detach === 'function') {
              await CommentMonitor.raceWithTimeout(cdpSession.detach().catch(() => {}), 2000, 'CDP_DETACH');
              cdpSession = null;
            }
            if (page && typeof page.close === 'function') {
              await CommentMonitor.raceWithTimeout(page.close().catch(() => {}), 2000, 'MONITOR_PAGE_CLOSE');
              page = null;
            }
            await (this.browserManager as any).resetContext();
            continue;
          }

          const timedOutOnCdn =
            navAttempt === 1 &&
            /Timeout|timed out/i.test(gotoMsg) &&
            typeof page?.url === 'function' &&
            page.url().includes('steamcommunity.com') &&
            typeof (this.browserManager as any).enableFastHtmlFallback === 'function';

          if (timedOutOnCdn) {
            this.logger.warn('MONITOR_CDN_TIMEOUT_FALLBACK', {
              error: gotoMsg,
              url: page.url(),
              action: 'Main profile HTML loaded; enabling fast HTML script bypass and retrying'
            });
            (this.browserManager as any).enableFastHtmlFallback();
            if (cdpSession && typeof cdpSession.detach === 'function') {
              await CommentMonitor.raceWithTimeout(cdpSession.detach().catch(() => {}), 2000, 'CDP_DETACH');
              cdpSession = null;
            }
            if (page && typeof page.close === 'function') {
              await CommentMonitor.raceWithTimeout(page.close().catch(() => {}), 2000, 'MONITOR_PAGE_CLOSE');
              page = null;
            }
            continue;
          }
          throw gotoErr;
        }
      }

      // 3. Wait for comments container or timeout
      await page.waitForSelector('.commentthread_comments, .profile_comment_area', { timeout: 15000 }).catch(() => {});

      // 4. Wait for comment entries to render if comments are present
      await page.waitForSelector('.commentthread_comment', { timeout: 5000 }).catch(() => {});

      this.logger.info('MONITOR_REFRESHED', {
        profileUrl: this.myProfileUrl,
        url: page.url()
      });

      // 5. Inspect session validity on monitor page
      const sessionCheck = await SteamSessionManager.checkLightweightSession(page);
      this.lastSessionValid = sessionCheck.valid;
      this.hasSessionCheckResult = true;
      if (!sessionCheck.valid) {
        this.logger.warn('LOGIN_REQUIRED', {
          reason: 'MONITOR_DETECTED_SESSION_INVALID',
          detail: sessionCheck.reason,
          profileUrl: this.myProfileUrl
        });
      } else {
        this.logger.info('MONITOR_SESSION_HEALTHY', {
          profileUrl: this.myProfileUrl,
          steamId: sessionCheck.steamId
        });
      }

      // 6. Page 1 initial comment extraction
      const allComments: DiscoveredComment[] = [];
      const seenIds = new Set<string>();

      const page1Comments = await this.extractCommentsFromPage(page);
      for (const c of page1Comments) {
        if (!seenIds.has(c.commentId)) {
          seenIds.add(c.commentId);
          allComments.push(c);
        }
      }

      let pageCount = 1;

      // 7. Incremental Pagination / Catch-up Loop
      const hasMissingIncludedIds = () => {
        for (const incId of includeSet) {
          if (!seenIds.has(incId)) return true;
        }
        return false;
      };
      const needsCursorCatchup = Boolean(lastSeenCommentId && !seenIds.has(lastSeenCommentId));
      const needsPendingRecheck = includeSet.size > 0 && hasMissingIncludedIds();
      const maxPendingRecheckPages = 3;

      if (needsCursorCatchup || needsPendingRecheck) {
        this.logger.info('MONITOR_CATCHUP_PAGINATING', {
          lastSeenCommentId,
          page1Count: allComments.length,
          pendingRecheckCount: includeSet.size
        });

        while (allComments.length < maxCatchup) {
          const cursorStillMissing = Boolean(lastSeenCommentId && !seenIds.has(lastSeenCommentId));
          const pendingStillMissing = includeSet.size > 0 && hasMissingIncludedIds() && pageCount < maxPendingRecheckPages;
          if (!cursorStillMissing && !pendingStillMissing) {
            break;
          }

          try {
            const hasNext = await this.triggerNextPage(page);
            if (!hasNext) {
              this.logger.info('MONITOR_PAGINATION_END_REACHED', {
                totalPages: pageCount,
                totalCommentsFetched: allComments.length
              });
              break;
            }

            pageCount++;
            const nextPageComments = await this.extractCommentsFromPage(page);
            if (nextPageComments.length === 0) break;

            let addedThisPage = 0;
            for (const c of nextPageComments) {
              if (!seenIds.has(c.commentId)) {
                seenIds.add(c.commentId);
                allComments.push(c);
                addedThisPage++;
              }
            }

            if (addedThisPage === 0) {
              // No new comments despite pagination; stop loop
              break;
            }

            if (lastSeenCommentId && seenIds.has(lastSeenCommentId) && (!hasMissingIncludedIds() || pageCount >= maxPendingRecheckPages)) {
              this.logger.info('MONITOR_CATCHUP_CURSOR_REACHED', {
                lastSeenCommentId,
                pagesRead: pageCount,
                totalCommentsFetched: allComments.length
              });
              break;
            }
          } catch (pageErr: any) {
            this.lastFetchComplete = false;
            this.logger.warn('MONITOR_PAGINATION_NETWORK_ERROR', {
              error: pageErr.message || String(pageErr),
              pagesRead: pageCount,
              commentsFetchedSoFar: allComments.length
            });
            break;
          }
        }
      }

      // Check safety cap
      if (allComments.length >= maxCatchup && lastSeenCommentId && !seenIds.has(lastSeenCommentId)) {
        this.catchupLimitExceeded = true;
        this.lastFetchComplete = false;
        this.logger.warn('CATCHUP_LIMIT_EXCEEDED', {
          lastSeenCommentId,
          fetchedCount: allComments.length,
          pageCount,
          oldestFetchedCommentId: allComments[allComments.length - 1]?.commentId || null,
          newestFetchedCommentId: allComments[0]?.commentId || null,
          maxCatchup
        });
      }

      // Record telemetry
      this.lastCatchupStats = {
        fetchedCount: allComments.length,
        pageCount,
        oldestId: allComments[allComments.length - 1]?.commentId || null,
        newestId: allComments[0]?.commentId || null
      };

      // 8. Truncate comments at lastSeenCommentId if found, while retaining any explicitly
      // tracked incoming STEAM_MODERATION_PENDING comments so they are re-evaluated once released.
      let finalComments = allComments;
      if (lastSeenCommentId && seenIds.has(lastSeenCommentId)) {
        const lastIdx = allComments.findIndex(c => c.commentId === lastSeenCommentId);
        if (lastIdx >= 0) {
          // Keep all comments newer than lastSeenCommentId, PLUS any pending-moderation comments at/after cursor
          const newerComments = allComments.slice(0, lastIdx);
          if (includeSet.size > 0) {
            const extraPending = allComments
              .slice(lastIdx)
              .filter(c => includeSet.has(c.commentId));
            finalComments = [...newerComments, ...extraPending];
          } else {
            finalComments = newerComments;
          }
        }
      } else if (allComments.length > maxCatchup) {
        finalComments = allComments.slice(0, maxCatchup);
      }

      this.logger.info('MONITOR_FETCHED', {
        count: finalComments.length,
        commentIds: finalComments.map(c => c.commentId),
        latestCommentId: finalComments.length > 0 ? finalComments[0].commentId : null,
        latestAuthor: finalComments.length > 0 ? finalComments[0].commenterName : null,
        pageCount,
        catchupLimitExceeded: this.catchupLimitExceeded
      });

      return finalComments;
    } catch (e: any) {
      const msg = e?.message || String(e);
      const isLifecycleError = Boolean(
        e?.isLifecycleError ||
        e?.name === 'BrowserLifecycleError' ||
        /Target page, context or browser has been closed|Browser.*closed|Protocol error|browserContext|Target closed/i.test(msg)
      );
      this.lastFetchComplete = false;
      this.lastFetchError = { message: msg, isLifecycleError };
      this.logger.error('MONITOR_FETCH_ERROR', { error: msg, isLifecycleError });
      return [];
    } finally {
      if (cdpSession && typeof cdpSession.detach === 'function') {
        try {
          await CommentMonitor.raceWithTimeout(cdpSession.detach(), 2000, 'CDP_DETACH');
        } catch {
          // Ignore detach error to ensure safe page cleanup and uninterrupted polling
        }
      }
      if (page && typeof page.close === 'function') {
        try {
          await CommentMonitor.raceWithTimeout(page.close(), 3000, 'MONITOR_PAGE_CLOSE');
        } catch {
          // Ignore
        }
      }
    }
  }
}

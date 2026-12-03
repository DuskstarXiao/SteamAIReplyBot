import { SteamBrowserManager } from './browser';
import { Logger } from '../utils/logger';
import type { SteamHttpClient } from './steamHttpClient';

export type SessionHealthStatus = 'SESSION_VALID' | 'SESSION_INVALID' | 'HEALTH_CHECK_UNAVAILABLE';

export interface SessionHealthResult {
  valid: boolean;
  status: SessionHealthStatus;
  steamId64: string | null;
  accountName: string | null;
  profileUrl: string | null;
  hasSessionIdCookie: boolean;
  hasSteamLoginSecure: boolean;
  redirectedToLogin: boolean;
  cookieSessionMismatch?: boolean;
  reason?: string;
  checkedAt: string;
  lastSuccessfulCheckedAt?: string | null;
}

export type LoginResultType = 'LOGIN_SUCCESS' | 'LOGIN_INVALID' | 'LOGIN_HEALTH_CHECK_UNAVAILABLE';

export interface LoginResult {
  type: LoginResultType;
  success: boolean;
  session?: SessionHealthResult;
  message?: string;
}

export class SteamSessionManager {
  private lastSuccessfulAuthCheck: string | null = null;
  private cachedSteamId64: string | null = null;
  private cachedAccountName: string | null = null;
  private cachedProfileUrl: string | null = null;
  private isLastCheckValid: boolean = false;
  private lastHealthResult: SessionHealthResult | null = null;
  private inFlightHealthCheck: Promise<SessionHealthResult> | null = null;
  private lastSilentRefreshAttemptAt: number = 0;
  private httpClient: SteamHttpClient | null = null;
  private shouldUseHttpEngineFn: (() => boolean) | null = null;

  private navigationTimeoutMs: number;

  constructor(
    private browserManager: SteamBrowserManager,
    private logger: Logger,
    navigationTimeoutMs: number = 35000
  ) {
    this.navigationTimeoutMs = Math.max(10000, navigationTimeoutMs);
  }

  public setHttpClient(client: SteamHttpClient | null, shouldUseHttpEngine?: () => boolean): void {
    this.httpClient = client;
    this.shouldUseHttpEngineFn = shouldUseHttpEngine || null;
  }

  public isUsingHttpEngine(): boolean {
    if (!this.httpClient) return false;
    if (this.shouldUseHttpEngineFn) return Boolean(this.shouldUseHttpEngineFn());
    return this.httpClient.isAuthenticatedReady();
  }

  private static isUnavailableError(errMsg: string): boolean {
    if (!errMsg) return false;
    return (
      errMsg.includes('Target.createTarget') ||
      errMsg.includes('Protocol error') ||
      errMsg.includes('Target closed') ||
      errMsg.includes('session closed') ||
      errMsg.includes('Browser has been closed') ||
      /net::ERR_|ERR_CERT_|ERR_PROXY_|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_SSL_|ERR_ABORTED|NS_ERROR_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Timeout|timed out|waiting until/i.test(errMsg)
    );
  }

  private static isClosedTargetError(errMsg: string): boolean {
    if (!errMsg) return false;
    return /Target page, context or browser has been closed|Target closed|session closed|Browser has been closed|Protocol error/i.test(errMsg);
  }

  public setNavigationTimeoutMs(timeoutMs: number): void {
    if (timeoutMs && timeoutMs >= 10000) {
      this.navigationTimeoutMs = timeoutMs;
    }
  }

  public getLastSuccessfulAuthCheck(): string | null {
    return this.lastSuccessfulAuthCheck;
  }

  public getCachedHealthSnapshot(): SessionHealthResult | null {
    return this.lastHealthResult;
  }

  private static withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallbackValue: T): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    return Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  public getCachedSessionInfo(): {
    steamId64: string | null;
    accountName: string | null;
    profileUrl: string | null;
    isLastCheckValid: boolean;
  } {
    return {
      steamId64: this.cachedSteamId64,
      accountName: this.cachedAccountName,
      profileUrl: this.cachedProfileUrl,
      isLastCheckValid: this.isLastCheckValid
    };
  }

  /**
   * Authenticated-session health check:
   * 1. Reuses caller-provided existingPage when explicitly supplied (e.g. interactive login)
   * 2. Otherwise always opens an isolated ephemeral page so background checks NEVER hijack active tabs
   * 3. Deduplicates concurrent non-existingPage checks via inFlightHealthCheck
   * 4. Distinguishes SESSION_VALID, SESSION_INVALID, and HEALTH_CHECK_UNAVAILABLE
   * 5. Checks g_steamID, account UI, and auxiliary cookies
   */
  public async checkSessionHealth(existingPage?: any): Promise<SessionHealthResult> {
    if (!existingPage && this.inFlightHealthCheck) {
      return this.inFlightHealthCheck;
    }

    const execCheck = async (): Promise<SessionHealthResult> => {
      const checkedAt = new Date().toISOString();
      let page: any = null;
      let shouldClosePage = false;
      let hasSessionIdCookie = false;
      let hasSteamLoginSecure = false;

      const finalize = (res: SessionHealthResult): SessionHealthResult => {
        const enriched: SessionHealthResult = {
          ...res,
          lastSuccessfulCheckedAt: res.valid ? res.checkedAt : this.lastSuccessfulAuthCheck
        };
        this.lastHealthResult = enriched;
        return enriched;
      };

      // V2.0 Pure HTTP Engine Path: zero Chromium launched when QR/token HTTP session is active
      if (!existingPage && this.httpClient && this.isUsingHttpEngine()) {
        const httpRes = await this.httpClient.verifySession();
        if (httpRes.valid) {
          this.isLastCheckValid = true;
          this.lastSuccessfulAuthCheck = httpRes.checkedAt;
          this.cachedSteamId64 = httpRes.steamId64;
          this.cachedAccountName = httpRes.accountName;
          this.cachedProfileUrl = httpRes.profileUrl;
        } else if (httpRes.status === 'SESSION_INVALID') {
          this.isLastCheckValid = false;
        }
        return finalize(httpRes);
      }

      try {
        const ctx = await this.browserManager.getContext();
        let cookies: any[] = [];
        try {
          cookies = await SteamSessionManager.withTimeout(ctx.cookies(), 5000, []);
        } catch {
          // Context might be restricted
        }

        hasSessionIdCookie = cookies.some((c: any) => c.name === 'sessionid' && c.value && c.value.length > 0);
        const loginCookie = cookies.find((c: any) => c.name === 'steamLoginSecure' && c.value && c.value.length > 10);
        hasSteamLoginSecure = Boolean(loginCookie);
        const steamLoginSecurePrefix = loginCookie ? loginCookie.value.substring(0, 17) + '...' : null;

        if (!hasSteamLoginSecure) {
          this.logger.warn('SESSION_COOKIE_MISSING', {
            reason: 'steamLoginSecure cookie is missing or invalid (health warning)'
          });
        }

        // Step 1: Resolve Page safely without hijacking active pages used by Monitor/Sender
        if (existingPage && typeof existingPage.isClosed === 'function' && !existingPage.isClosed()) {
          page = existingPage;
          shouldClosePage = false;
        } else {
          try {
            page = await this.browserManager.openEphemeralPage();
            shouldClosePage = true;
          } catch (err: any) {
            this.logger.warn('SESSION_HEALTH_TARGET_UNAVAILABLE', {
              error: err.message || String(err)
            });
            return finalize({
              valid: false,
              status: 'HEALTH_CHECK_UNAVAILABLE',
              steamId64: null,
              accountName: null,
              profileUrl: null,
              hasSessionIdCookie,
              hasSteamLoginSecure,
              redirectedToLogin: false,
              reason: `HEALTH_CHECK_UNAVAILABLE: ${err.message || 'Failed to open browser page'}`,
              checkedAt
            });
          }
        }

        // Step 2: Navigate or reload /my (with 1-time context recovery if tab/context closed mid-navigation)
        let navErr: any = null;
        for (let navAttempt = 1; navAttempt <= 2; navAttempt++) {
          try {
            await page.goto('https://steamcommunity.com/my', {
              waitUntil: 'domcontentloaded',
              timeout: this.navigationTimeoutMs
            });
            navErr = null;
            break;
          } catch (err: any) {
            navErr = err;
            const errMsg = err.message || String(err);
            const canRecoverContext =
              navAttempt === 1 &&
              !existingPage &&
              SteamSessionManager.isClosedTargetError(errMsg) &&
              typeof (this.browserManager as any).resetContext === 'function' &&
              !(typeof (this.browserManager as any).isBrowserClosing === 'function' && (this.browserManager as any).isBrowserClosing());

            if (canRecoverContext) {
              this.logger.warn('SESSION_HEALTH_CONTEXT_RECOVERING', {
                error: errMsg,
                action: 'Resetting dead/closed browser context and retrying health check once'
              });
              if (page && shouldClosePage && typeof page.close === 'function') {
                await SteamSessionManager.withTimeout(page.close().catch(() => {}), 2000, undefined);
              }
              page = null;
              await (this.browserManager as any).resetContext();
              const freshCtx = await this.browserManager.getContext();
              try {
                const freshCookies = await SteamSessionManager.withTimeout(freshCtx.cookies(), 5000, []);
                hasSessionIdCookie = freshCookies.some((c: any) => c.name === 'sessionid' && c.value && c.value.length > 0);
                const freshLoginCookie = freshCookies.find((c: any) => c.name === 'steamLoginSecure' && c.value && c.value.length > 10);
                hasSteamLoginSecure = Boolean(freshLoginCookie);
              } catch {}
              page = await this.browserManager.openEphemeralPage();
              shouldClosePage = true;
              continue;
            }

            const timedOutWithCommittedUrl =
              navAttempt === 1 &&
              !existingPage &&
              /Timeout|timed out/i.test(errMsg) &&
              typeof page?.url === 'function' &&
              page.url().includes('steamcommunity.com') &&
              typeof (this.browserManager as any).enableFastHtmlFallback === 'function';

            if (timedOutWithCommittedUrl) {
              this.logger.warn('SESSION_HEALTH_CDN_TIMEOUT_FALLBACK', {
                error: errMsg,
                url: page.url(),
                action: 'Main HTML loaded but secondary CDN blocked domcontentloaded; enabling fast HTML script bypass and retrying'
              });
              (this.browserManager as any).enableFastHtmlFallback();
              if (page && shouldClosePage && typeof page.close === 'function') {
                await SteamSessionManager.withTimeout(page.close().catch(() => {}), 2000, undefined);
              }
              page = await this.browserManager.openEphemeralPage();
              shouldClosePage = true;
              continue;
            }

            // During interactive login (existingPage passed), if Steam /my HTML already committed
            // and only secondary CDN assets caused domcontentloaded timeout, continue to inspect DOM/cookies.
            if (
              existingPage &&
              /Timeout|timed out/i.test(errMsg) &&
              typeof page?.url === 'function' &&
              page.url().includes('steamcommunity.com')
            ) {
              this.logger.warn('SESSION_HEALTH_INTERACTIVE_TIMEOUT_CONTINUE', {
                error: errMsg,
                url: page.url()
              });
              navErr = null;
              break;
            }

            if (SteamSessionManager.isUnavailableError(errMsg)) {
              const netOpts = typeof (this.browserManager as any).getNetworkOptions === 'function'
                ? (this.browserManager as any).getNetworkOptions()
                : null;
              const proxyHint = netOpts?.proxyServer ? `代理: ${netOpts.proxyServer}` : '当前PROXY_SERVER未填写(直连)';
              this.logger.warn('SESSION_HEALTH_NETWORK_OR_TARGET_UNAVAILABLE', {
                error: errMsg,
                hasSessionIdCookie,
                hasSteamLoginSecure,
                proxyHint
              });
              return finalize({
                valid: false,
                status: 'HEALTH_CHECK_UNAVAILABLE',
                steamId64: null,
                accountName: null,
                profileUrl: null,
                hasSessionIdCookie,
                hasSteamLoginSecure,
                redirectedToLogin: false,
                reason: `HEALTH_CHECK_UNAVAILABLE: ${errMsg} (${proxyHint})`,
                checkedAt
              });
            }
            throw err;
          }
        }
        if (navErr) throw navErr;

        let currentUrl: string = page.url ? page.url() : '';
        let redirectedToLogin = currentUrl.includes('/login') || currentUrl.includes('/login/home');

        // Whenever redirected to login while steamLoginSecure cookie is still present (24h JWT expiry
        // or fastHtmlFallback blocking Steam refresh JS), attempt one silent login.steampowered.com refresh.
        if (
          redirectedToLogin &&
          hasSteamLoginSecure &&
          !existingPage &&
          typeof this.browserManager.openEphemeralPage === 'function' &&
          Date.now() - this.lastSilentRefreshAttemptAt >= 30 * 60 * 1000
        ) {
          this.lastSilentRefreshAttemptAt = Date.now();
          let refreshPage: any = null;
          try {
            this.logger.info('SESSION_SILENT_JWT_REFRESH_ATTEMPT', {
              reason: 'Redirected to login while steamLoginSecure cookie present'
            });
            refreshPage = await (this.browserManager as any).openEphemeralPage({ allowScripts: true });
            await refreshPage.goto('https://steamcommunity.com/login/home/?goto=%2Fmy', {
              waitUntil: 'domcontentloaded',
              timeout: 15000
            }).catch(() => {});
            if (typeof refreshPage.waitForURL === 'function') {
              await refreshPage.waitForURL((u: URL) => !u.pathname.includes('/login'), { timeout: 6000 }).catch(() => {});
            } else if (typeof refreshPage.waitForTimeout === 'function') {
              await refreshPage.waitForTimeout(4000).catch(() => {});
            }
            const refreshedUrl = typeof refreshPage.url === 'function' ? refreshPage.url() : '';
            if (refreshedUrl && !refreshedUrl.includes('/login')) {
              this.logger.info('SESSION_SILENT_JWT_REFRESH_SUCCEEDED', { refreshedUrl });
              if (page && shouldClosePage && typeof page.close === 'function') {
                await SteamSessionManager.withTimeout(page.close().catch(() => {}), 2000, undefined);
              }
              page = refreshPage;
              refreshPage = null;
              shouldClosePage = true;
              currentUrl = refreshedUrl;
              redirectedToLogin = false;
            }
          } catch (refreshErr: any) {
            this.logger.warn('SESSION_SILENT_JWT_REFRESH_FAILED', {
              error: refreshErr?.message || String(refreshErr)
            });
          } finally {
            if (refreshPage && typeof refreshPage.close === 'function') {
              await SteamSessionManager.withTimeout(refreshPage.close().catch(() => {}), 2000, undefined);
            }
          }
        }

        // Re-read cookies AFTER navigation / silent JWT refresh so freshly minted cookies are observed
        try {
          const postCookies: any[] = await SteamSessionManager.withTimeout(
            typeof ctx.cookies === 'function' ? ctx.cookies('https://steamcommunity.com').catch(() => ctx.cookies()) : Promise.resolve([]),
            5000,
            []
          );
          if (Array.isArray(postCookies) && postCookies.length > 0) {
            const postSess = postCookies.find((c: any) => c.name === 'sessionid');
            const postLogin = postCookies.find((c: any) => c.name === 'steamLoginSecure');
            if (postSess) hasSessionIdCookie = true;
            if (postLogin && postLogin.value) {
              hasSteamLoginSecure = true;
            }
          }
        } catch {
          // Keep pre-nav snapshot if post-nav cookie read fails
        }

        const resolvedProfileDir = typeof this.browserManager.getProfileDir === 'function' ? this.browserManager.getProfileDir() : '(unknown)';
        const chromiumProcessId = typeof this.browserManager.getChromiumPid === 'function' ? this.browserManager.getChromiumPid() : null;
        const browserContextId = typeof this.browserManager.getContextId === 'function' ? this.browserManager.getContextId() : '(unknown)';
        const contextPagesCount = typeof this.browserManager.getOpenPagesCount === 'function' ? this.browserManager.getOpenPagesCount() : 0;

        if (redirectedToLogin) {
          this.isLastCheckValid = false;
          this.logger.warn('SESSION_HEALTH_FAILED', {
            reason: 'REDIRECTED_TO_LOGIN',
            cookieSessionMismatch: hasSteamLoginSecure,
            currentUrl,
            resolvedProfileDir,
            chromiumProcessId,
            browserContextId,
            hasSteamLoginSecure,
            steamLoginSecurePrefix,
            contextPagesCount
          });
          return finalize({
            valid: false,
            status: 'SESSION_INVALID',
            steamId64: null,
            accountName: null,
            profileUrl: currentUrl,
            hasSessionIdCookie,
            hasSteamLoginSecure,
            redirectedToLogin: true,
            cookieSessionMismatch: hasSteamLoginSecure,
            reason: 'REDIRECTED_TO_LOGIN',
            checkedAt
          });
        }

        const fallbackEvalState = {
          gSteamId: null,
          accountPulldown: null,
          isLoginButtonVisible: true,
          hasUserAvatar: false
        };
        const pageState = await SteamSessionManager.withTimeout(
          page.evaluate(() => {
            const gSteamId = (window as any).g_steamID;
            const accountPulldown = document.querySelector('#account_pulldown')?.textContent?.trim() || null;
            const isLoginButtonVisible = Boolean(document.querySelector('.global_action_link[href*="login"], a[href*="login.steampowered.com"]'));
            const hasUserAvatar = Boolean(document.querySelector('.user_avatar, #account_pulldown'));
            return {
              gSteamId: (gSteamId && gSteamId !== false && gSteamId !== '0') ? String(gSteamId) : null,
              accountPulldown,
              isLoginButtonVisible,
              hasUserAvatar
            };
          }).catch(() => fallbackEvalState),
          10000,
          fallbackEvalState
        );

        this.logger.info('SESSION_STARTUP_DIAGNOSTICS', {
          resolvedProfileDir,
          chromiumProcessId,
          browserContextId,
          requestedUrl: 'https://steamcommunity.com/my',
          finalUrl: currentUrl,
          windowSteamId: pageState.gSteamId,
          accountName: pageState.accountPulldown,
          hasSteamLoginSecure,
          steamLoginSecurePrefix,
          contextPagesCount
        });

        // Check g_steamID
        if (!pageState.gSteamId || pageState.gSteamId === 'false' || pageState.gSteamId === '0') {
          this.isLastCheckValid = false;
          this.logger.warn('SESSION_HEALTH_FAILED', {
            reason: 'G_STEAMID_FALSE_OR_MISSING',
            cookieSessionMismatch: hasSteamLoginSecure,
            gSteamId: pageState.gSteamId,
            resolvedProfileDir,
            chromiumProcessId,
            browserContextId
          });
          return finalize({
            valid: false,
            status: 'SESSION_INVALID',
            steamId64: null,
            accountName: pageState.accountPulldown,
            profileUrl: currentUrl,
            hasSessionIdCookie,
            hasSteamLoginSecure,
            redirectedToLogin: false,
            cookieSessionMismatch: hasSteamLoginSecure,
            reason: 'G_STEAMID_FALSE_OR_MISSING',
            checkedAt
          });
        }

        // Check steamLoginSecure presence
        if (!hasSteamLoginSecure) {
          this.isLastCheckValid = false;
          return finalize({
            valid: false,
            status: 'SESSION_INVALID',
            steamId64: pageState.gSteamId,
            accountName: pageState.accountPulldown,
            profileUrl: currentUrl,
            hasSessionIdCookie,
            hasSteamLoginSecure: false,
            redirectedToLogin: false,
            reason: 'STEAM_LOGIN_SECURE_MISSING',
            checkedAt
          });
        }

        // Check account DOM indicators
        if (pageState.isLoginButtonVisible && !pageState.hasUserAvatar) {
          this.isLastCheckValid = false;
          this.logger.warn('SESSION_HEALTH_FAILED', {
            reason: 'LOGIN_BUTTON_VISIBLE_ANONYMOUS',
            cookieSessionMismatch: hasSteamLoginSecure,
            resolvedProfileDir,
            chromiumProcessId,
            browserContextId
          });
          return finalize({
            valid: false,
            status: 'SESSION_INVALID',
            steamId64: pageState.gSteamId,
            accountName: null,
            profileUrl: currentUrl,
            hasSessionIdCookie,
            hasSteamLoginSecure,
            redirectedToLogin: false,
            cookieSessionMismatch: hasSteamLoginSecure,
            reason: 'LOGIN_BUTTON_VISIBLE_ANONYMOUS',
            checkedAt
          });
        }

        // All checks passed -> SESSION_VALID
        this.isLastCheckValid = true;
        this.lastSuccessfulAuthCheck = checkedAt;
        this.cachedSteamId64 = pageState.gSteamId;
        this.cachedAccountName = pageState.accountPulldown;
        this.cachedProfileUrl = currentUrl;

        this.logger.info('SESSION_HEALTH_OK', {
          steamId64: pageState.gSteamId,
          accountName: pageState.accountPulldown,
          profileUrl: currentUrl,
          resolvedProfileDir,
          chromiumProcessId,
          browserContextId
        });

        return finalize({
          valid: true,
          status: 'SESSION_VALID',
          steamId64: pageState.gSteamId,
          accountName: pageState.accountPulldown,
          profileUrl: currentUrl,
          hasSessionIdCookie,
          hasSteamLoginSecure: true,
          redirectedToLogin: false,
          cookieSessionMismatch: false,
          checkedAt
        });
      } catch (err: any) {
        const errMsg = err.message || String(err);
        if (SteamSessionManager.isUnavailableError(errMsg)) {
          this.logger.warn('SESSION_HEALTH_UNAVAILABLE', {
            error: errMsg,
            hasSessionIdCookie,
            hasSteamLoginSecure
          });
          return finalize({
            valid: false,
            status: 'HEALTH_CHECK_UNAVAILABLE',
            steamId64: null,
            accountName: null,
            profileUrl: null,
            hasSessionIdCookie,
            hasSteamLoginSecure,
            redirectedToLogin: false,
            reason: `HEALTH_CHECK_UNAVAILABLE: ${errMsg}`,
            checkedAt
          });
        }

        this.isLastCheckValid = false;
        this.logger.error('SESSION_HEALTH_ERROR', { error: errMsg });
        return finalize({
          valid: false,
          status: 'SESSION_INVALID',
          steamId64: null,
          accountName: null,
          profileUrl: null,
          hasSessionIdCookie,
          hasSteamLoginSecure,
          redirectedToLogin: false,
          reason: errMsg || 'SESSION_HEALTH_EXCEPTION',
          checkedAt
        });
      } finally {
        if (page && shouldClosePage) {
          await SteamSessionManager.withTimeout(
            page.close().catch(() => {}),
            3000,
            undefined
          );
        }
      }
    };

    if (!existingPage) {
      this.inFlightHealthCheck = execCheck().finally(() => {
        this.inFlightHealthCheck = null;
      });
      return this.inFlightHealthCheck;
    }

    return execCheck();
  }

  /**
   * Lightweight in-context session verification on an existing page.
   * Does NOT navigate away or generate extra network requests.
   */
  public static async checkLightweightSession(page: any): Promise<{
    valid: boolean;
    steamId: string | null;
    hasSessionId: boolean;
    hasLoginCookie: boolean;
    reason?: string;
  }> {
    try {
      const ctx = page.context ? page.context() : null;
      let hasLoginCookie = false;
      let hasSessionId = false;
      let cookieSteamId: string | null = null;

      if (ctx && typeof ctx.cookies === 'function') {
        let cookies: any[] = [];
        try {
          cookies = await SteamSessionManager.withTimeout(ctx.cookies(), 5000, []);
        } catch {
          try {
            cookies = await SteamSessionManager.withTimeout(ctx.cookies('https://steamcommunity.com'), 5000, []);
          } catch {}
        }
        hasLoginCookie = cookies.some((c: any) => c.name === 'steamLoginSecure' && c.value && c.value.length > 10);
        hasSessionId = cookies.some((c: any) => c.name === 'sessionid' && c.value && c.value.length > 0);

        const loginCookie = cookies.find((c: any) => c.name === 'steamLoginSecure' && c.value && c.value.length > 17);
        if (loginCookie) {
          const m = loginCookie.value.match(/^(\d{17})/);
          if (m) {
            cookieSteamId = m[1];
          }
        }
      }

      const fallbackLightEval = {
        sessionId: null,
        steamId: null,
        accountPulldown: null,
        hasLoginCookieInDoc: false
      };
      const evalResult = await SteamSessionManager.withTimeout(
        page.evaluate(() => {
          let sid = (window as any).g_sessionID;
          if (!sid) {
            const m = document.cookie.match(/sessionid=([^;]+)/);
            if (m) sid = decodeURIComponent(m[1].trim());
          }
          const gSteamId = (window as any).g_steamID;
          const validSteamId = (gSteamId && gSteamId !== false && gSteamId !== '0') ? String(gSteamId) : null;
          const accountPulldown = document.querySelector('#account_pulldown')?.textContent?.trim() || null;
          const hasLoginCookieInDoc = document.cookie.includes('steamLoginSecure=');

          return {
            sessionId: sid || null,
            steamId: validSteamId,
            accountPulldown,
            hasLoginCookieInDoc
          };
        }).catch(() => fallbackLightEval),
        10000,
        fallbackLightEval
      );

      const resolvedHasLogin = hasLoginCookie || evalResult.hasLoginCookieInDoc;
      const resolvedHasSession = hasSessionId || Boolean(evalResult.sessionId);
      const effectiveSteamId = evalResult.steamId || null;
      const isAnon = !effectiveSteamId;

      if (isAnon || !resolvedHasLogin) {
        return {
          valid: false,
          steamId: effectiveSteamId,
          hasSessionId: resolvedHasSession,
          hasLoginCookie: resolvedHasLogin,
          reason: isAnon
            ? (cookieSteamId ? 'ANONYMOUS_SESSION_STALE_COOKIE_MISMATCH' : 'ANONYMOUS_SESSION_G_STEAMID_ABSENT')
            : 'STEAM_LOGIN_SECURE_MISSING'
        };
      }

      return {
        valid: true,
        steamId: effectiveSteamId,
        hasSessionId: resolvedHasSession,
        hasLoginCookie: resolvedHasLogin
      };
    } catch (err: any) {
      return {
        valid: false,
        steamId: null,
        hasSessionId: false,
        hasLoginCookie: false,
        reason: err.message || 'LIGHTWEIGHT_CHECK_FAILED'
      };
    }
  }

  public async runInteractiveLogin(expectedSteamId?: string): Promise<LoginResult> {
    console.log('\n========================================');
    console.log('   Steam AI Reply Bot - 登录恢复向导');
    console.log('========================================\n');
    console.log('1. 正在启动可视浏览器窗口（使用本地持久化 profile）...');
    console.log('2. 请在弹出的浏览器窗口中手动输入您的 Steam 账号和密码。');
    console.log('3. 手动完成 Steam 手机令牌 / 邮箱验证码。');
    console.log('4. 登录成功后，凭据将保存在 data/browser-profile/。');
    console.log('5. 本程序严格不自动输入密码、不收集、不保存任何密码。\n');

    this.logger.info('LOGIN_STARTED', 'Interactive login wizard launched');

    const ctx = await this.browserManager.getContext();
    let page: any = null;

    // Prioritize reusing existing page if already opened by browser launch
    const existingPages = (ctx && typeof ctx.pages === 'function') ? ctx.pages() : [];
    if (existingPages.length > 0 && !existingPages[0].isClosed()) {
      page = existingPages[0];
    } else {
      page = await ctx.newPage();
    }

    try {
      this.logger.info('INTERACTIVE_LOGIN_WAITING', {
        targetUrl: 'https://steamcommunity.com/login/home/?goto='
      });

      await page.goto('https://steamcommunity.com/login/home/?goto=', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });

      console.log('[Login] 浏览器已打开，请在窗口中登录 Steam...');

      const maxWaitMs = 5 * 60 * 1000;
      const startTime = Date.now();
      let loggedIn = false;
      let lastObservedSteamId: string | null = null;
      let lastObservedAccountName: string | null = null;

      while (Date.now() - startTime < maxWaitMs) {
        await new Promise(r => setTimeout(r, 2000));

        if (page.isClosed()) {
          const remainingPages = (ctx && typeof ctx.pages === 'function') ? ctx.pages() : [];
          page = remainingPages.find((p: any) => !p.isClosed());
          if (!page) {
            this.logger.warn('INTERACTIVE_LOGIN_CANCELLED', {
              reason: 'Browser window was closed before login completed'
            });
            return {
              type: 'LOGIN_INVALID',
              success: false,
              message: 'WINDOW_CLOSED'
            };
          }
        }

        // Primary check: DOM and JavaScript state of Steam page
        const pageState = await page.evaluate(() => {
          const gSteamId = (window as any).g_steamID;
          const validSteamId = (gSteamId && gSteamId !== false && gSteamId !== '0') ? String(gSteamId) : null;
          const accountPulldown = document.querySelector('#account_pulldown')?.textContent?.trim() || null;
          const isUserAvatar = Boolean(document.querySelector('.user_avatar, #account_pulldown, #header_wallet_balance'));
          const isLoginButton = Boolean(document.querySelector('.global_action_link[href*="login"], a[href*="login.steampowered.com"]'));
          const currentUrl = window.location.href;
          const isAwayFromLogin = !currentUrl.includes('/login') && !currentUrl.includes('/login/home');
          return {
            steamId: validSteamId,
            accountPulldown,
            isUserAvatar,
            isLoginButton,
            isAwayFromLogin
          };
        }).catch(() => null);

        // Auxiliary check: Cookies
        let cookies: any[] = [];
        try {
          cookies = await ctx.cookies();
        } catch {
          cookies = await ctx.cookies('https://steamcommunity.com').catch(() => []);
        }
        const hasLoginCookie = cookies.some((c: any) => c.name === 'steamLoginSecure' && c.value && c.value.length > 10);

        if (pageState?.steamId && hasLoginCookie) {
          lastObservedSteamId = pageState.steamId;
          lastObservedAccountName = pageState.accountPulldown;
          loggedIn = true;
          break;
        }

        if (pageState?.isUserAvatar && !pageState?.isLoginButton && pageState?.isAwayFromLogin) {
          lastObservedSteamId = pageState?.steamId || null;
          lastObservedAccountName = pageState?.accountPulldown || null;
          loggedIn = true;
          break;
        }
      }

      if (loggedIn) {
        console.log('\n[Login] 检测到登录操作完成，等待 Cookie 落盘后执行会话健康自检...');
        await new Promise(r => setTimeout(r, 1000));

        // Reuse current page without closing it or calling newPage()
        const health = await this.checkSessionHealth(page);

        // Optional check for expected SteamID
        if (expectedSteamId && health.steamId64 && health.steamId64 !== expectedSteamId) {
          this.logger.warn('LOGIN_STEAMID_MISMATCH', {
            expected: expectedSteamId,
            actual: health.steamId64
          });
        }

        if (health.status === 'SESSION_VALID') {
          console.log(`\n✅ 登录成功且自检通过！(LOGIN_SUCCESS)`);
          console.log(`- SteamID64:   ${health.steamId64}`);
          console.log(`- 账号名称:    ${health.accountName || '已登录'}`);
          console.log(`- 个人主页:    ${health.profileUrl}`);
          this.logger.info('INTERACTIVE_LOGIN_SUCCESS', {
            steamId64: health.steamId64,
            accountName: health.accountName
          });
          this.logger.info('LOGIN_SUCCESS', {
            steamId64: health.steamId64,
            accountName: health.accountName
          });
          return {
            type: 'LOGIN_SUCCESS',
            success: true,
            session: health
          };
        } else if (health.status === 'HEALTH_CHECK_UNAVAILABLE') {
          const msg = 'Steam 登录已完成，但自动健康检查暂时无法创建检查页面。请稍后使用 --status 再次验证。';
          console.log(`\nℹ️ ${msg} (LOGIN_HEALTH_CHECK_UNAVAILABLE)`);
          this.logger.warn('LOGIN_HEALTH_CHECK_UNAVAILABLE', {
            reason: health.reason,
            lastObservedSteamId
          });
          return {
            type: 'LOGIN_HEALTH_CHECK_UNAVAILABLE',
            success: true,
            session: health,
            message: msg
          };
        } else {
          // SESSION_INVALID
          console.log(`\n❌ 登录会话无效或被重定向至登录页: ${health.reason} (LOGIN_INVALID)`);
          this.logger.warn('LOGIN_INVALID', { reason: health.reason });
          return {
            type: 'LOGIN_INVALID',
            success: false,
            session: health
          };
        }
      } else {
        console.log('\n❌ 登录超时（超过 5 分钟）或窗口已关闭。');
        this.logger.warn('LOGIN_TIMEOUT', 'Interactive login timed out');
        return {
          type: 'LOGIN_INVALID',
          success: false,
          message: 'LOGIN_TIMEOUT'
        };
      }
    } catch (e: any) {
      console.error('[Login] 发生异常:', e.message);
      this.logger.error('LOGIN_ERROR', e.message);
      return {
        type: 'LOGIN_HEALTH_CHECK_UNAVAILABLE',
        success: false,
        message: e.message
      };
    } finally {
      try {
        if (page && !page.isClosed()) {
          await page.close().catch(() => {});
        }
      } catch {
        // Ignore
      }
      if (this.browserManager && typeof this.browserManager.close === 'function') {
        await this.browserManager.close();
      }
    }
  }

  public async verifyLoggedIn(): Promise<boolean> {
    const health = await this.checkSessionHealth();
    return health.status === 'SESSION_VALID';
  }
}

import { LoginSession, EAuthTokenPlatformType } from 'steam-session';
import * as QRCode from 'qrcode';
import { Logger } from '../utils/logger';
import { SteamAuthStore, StoredSteamSession, parseSteamWebCookies } from './steamAuthStore';

export type QrLoginState =
  | 'idle'
  | 'starting'
  | 'waiting_scan'
  | 'scanned_confirm_on_phone'
  | 'authenticated'
  | 'expired'
  | 'error';

export interface QrLoginStatusSnapshot {
  state: QrLoginState;
  qrDataUrl: string | null;
  challengeUrl: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  steamId64: string | null;
  accountName: string | null;
  message: string;
  error: string | null;
}

function buildSteamSessionProxyOptions(proxyUrl?: string): { httpProxy?: string; socksProxy?: string } {
  const clean = (proxyUrl || '').trim();
  if (!clean) return {};
  if (/^socks/i.test(clean)) {
    return { socksProxy: clean };
  }
  return { httpProxy: clean };
}

/**
 * Modern Steam Authentication Service powered by DoctorMcKay's `steam-session`.
 * - Initiates Steam Mobile App QR Code login directly inside the Web UI (zero popup browser needed!)
 * - Persists a ~200-day encrypted `refreshToken`
 * - Transparently mints fresh `steamLoginSecure` + `sessionid` web cookies whenever 24h cookies expire
 */
export class SteamQrAuthService {
  private activeSession: LoginSession | null = null;
  private status: QrLoginStatusSnapshot = {
    state: 'idle',
    qrDataUrl: null,
    challengeUrl: null,
    startedAt: null,
    expiresAt: null,
    steamId64: null,
    accountName: null,
    message: '尚未发起扫码登录',
    error: null
  };
  private onAuthenticatedCallback: ((session: StoredSteamSession) => Promise<void> | void) | null = null;

  constructor(
    private authStore: SteamAuthStore,
    private logger: Logger
  ) {}

  public setOnAuthenticatedCallback(cb: (session: StoredSteamSession) => Promise<void> | void): void {
    this.onAuthenticatedCallback = cb;
  }

  public getStatus(): QrLoginStatusSnapshot {
    return { ...this.status };
  }

  public cancelQrLogin(): void {
    if (this.activeSession) {
      try {
        this.activeSession.cancelLoginAttempt();
      } catch {}
      this.activeSession = null;
    }
    this.status = {
      state: 'idle',
      qrDataUrl: null,
      challengeUrl: null,
      startedAt: null,
      expiresAt: null,
      steamId64: null,
      accountName: null,
      message: '已取消扫码登录',
      error: null
    };
  }

  public async startQrLogin(proxyUrl?: string): Promise<QrLoginStatusSnapshot> {
    this.cancelQrLogin();

    const now = Date.now();
    this.status = {
      state: 'starting',
      qrDataUrl: null,
      challengeUrl: null,
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 120000).toISOString(),
      steamId64: null,
      accountName: null,
      message: '正在向 Steam 请求登录二维码...',
      error: null
    };

    try {
      const proxyOpts = buildSteamSessionProxyOptions(proxyUrl);
      const session = new LoginSession(EAuthTokenPlatformType.MobileApp, proxyOpts);
      session.loginTimeout = 120000;
      this.activeSession = session;

      this.logger.info('QR_LOGIN_STARTED', {
        viaProxy: Boolean(proxyUrl)
      });

      const startResult = await session.startWithQR();
      const challengeUrl = startResult.qrChallengeUrl;
      if (!challengeUrl) {
        throw new Error('Steam 未返回有效的二维码链接');
      }

      // Generate QR code 100% locally offline (zero third-party image APIs!)
      const qrDataUrl = await QRCode.toDataURL(challengeUrl, {
        width: 240,
        margin: 2,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      });

      this.status = {
        state: 'waiting_scan',
        qrDataUrl,
        challengeUrl,
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 120000).toISOString(),
        steamId64: null,
        accountName: null,
        message: '请打开手机 Steam App → 令牌 → 扫码登录',
        error: null
      };

      session.on('remoteInteraction', () => {
        if (this.activeSession !== session) return;
        this.status.state = 'scanned_confirm_on_phone';
        this.status.message = '📱 已扫描二维码！请在 Steam 手机令牌上点击「确认登录」';
        this.logger.info('QR_LOGIN_SCANNED_AWAITING_CONFIRM');
      });

      session.on('authenticated', async () => {
        if (this.activeSession !== session) return;
        try {
          const steamId64 = session.steamID ? session.steamID.getSteamID64() : '';
          const accountName = session.accountName || '';
          const refreshToken = session.refreshToken || '';
          const webCookieStrings = await session.getWebCookies();
          const parsed = parseSteamWebCookies(webCookieStrings);

          if (!steamId64 || !parsed.steamLoginSecure) {
            throw new Error('Steam 认证完成但未返回有效 Web Cookie');
          }

          const nowIso = new Date().toISOString();
          const stored: StoredSteamSession = {
            steamId64,
            accountName,
            profileUrl: `https://steamcommunity.com/profiles/${steamId64}/`,
            refreshToken,
            sessionId: parsed.sessionId,
            steamLoginSecure: parsed.steamLoginSecure,
            extraCookies: parsed.extraCookies,
            webCookiesUpdatedAt: nowIso,
            refreshTokenUpdatedAt: nowIso,
            authMethod: 'qr_steam_session'
          };

          this.authStore.save(stored);
          this.activeSession = null;

          this.status = {
            state: 'authenticated',
            qrDataUrl: null,
            challengeUrl: null,
            startedAt: this.status.startedAt,
            expiresAt: null,
            steamId64,
            accountName,
            message: `✅ 扫码登录成功！已保存长期加密凭证（纯 HTTP 模式自动续期，无需常驻浏览器）`,
            error: null
          };

          this.logger.info('QR_LOGIN_AUTHENTICATED', {
            steamId64,
            accountName,
            hasRefreshToken: Boolean(refreshToken)
          });

          if (this.onAuthenticatedCallback) {
            await Promise.resolve(this.onAuthenticatedCallback(stored)).catch((cbErr: any) => {
              this.logger.warn('QR_LOGIN_CALLBACK_ERROR', { error: cbErr?.message || String(cbErr) });
            });
          }
        } catch (authErr: any) {
          this.activeSession = null;
          const msg = authErr?.message || String(authErr);
          this.status.state = 'error';
          this.status.error = msg;
          this.status.message = `获取 Steam Web Cookie 失败: ${msg}`;
          this.logger.error('QR_LOGIN_COOKIE_EXCHANGE_FAILED', { error: msg });
        }
      });

      session.on('timeout', () => {
        if (this.activeSession !== session) return;
        this.activeSession = null;
        this.status.state = 'expired';
        this.status.qrDataUrl = null;
        this.status.message = '二维码已过期，请点击重新生成';
        this.logger.warn('QR_LOGIN_TIMEOUT');
      });

      session.on('error', (err: any) => {
        if (this.activeSession !== session) return;
        this.activeSession = null;
        const msg = err?.message || String(err);
        this.status.state = 'error';
        this.status.error = msg;
        this.status.message = `扫码登录异常: ${msg}`;
        this.logger.warn('QR_LOGIN_ERROR', { error: msg });
      });

      return this.getStatus();
    } catch (err: any) {
      this.activeSession = null;
      const msg = err?.message || String(err);
      this.status = {
        state: 'error',
        qrDataUrl: null,
        challengeUrl: null,
        startedAt: this.status.startedAt,
        expiresAt: null,
        steamId64: null,
        accountName: null,
        message: `生成二维码失败（请确认网络/Clash 代理已畅通）: ${msg}`,
        error: msg
      };
      this.logger.error('QR_LOGIN_START_FAILED', { error: msg });
      return this.getStatus();
    }
  }

  /**
   * Uses the stored ~200-day encrypted refreshToken to mint fresh `steamLoginSecure` + `sessionid` cookies
   * completely headlessly with ZERO browser involvement.
   */
  public async refreshWebCookies(proxyUrl?: string): Promise<StoredSteamSession | null> {
    const existing = this.authStore.load();
    if (!existing || !existing.refreshToken) {
      return null;
    }

    const proxyOpts = buildSteamSessionProxyOptions(proxyUrl);
    const session = new LoginSession(EAuthTokenPlatformType.MobileApp, proxyOpts);
    session.refreshToken = existing.refreshToken;

    const webCookieStrings = await session.getWebCookies();
    const parsed = parseSteamWebCookies(webCookieStrings);
    if (!parsed.steamLoginSecure) {
      throw new Error('steam-session did not return steamLoginSecure cookie');
    }

    const updated: StoredSteamSession = {
      ...existing,
      sessionId: parsed.sessionId,
      steamLoginSecure: parsed.steamLoginSecure,
      extraCookies: { ...(existing.extraCookies || {}), ...parsed.extraCookies },
      webCookiesUpdatedAt: new Date().toISOString()
    };
    this.authStore.save(updated);
    return updated;
  }

  public logout(): void {
    this.cancelQrLogin();
    this.authStore.clear();
    this.logger.info('STEAM_HTTP_SESSION_CLEARED');
  }
}

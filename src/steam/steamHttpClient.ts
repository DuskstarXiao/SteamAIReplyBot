import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import { parse as parseHtml } from 'node-html-parser';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Logger } from '../utils/logger';
import { SteamAuthStore, StoredSteamSession } from './steamAuthStore';
import { SteamTransportResult } from './transport/steamCommentTransport';
import { SteamSendVerifier, VerifyCommentOptions, PageVerificationResult } from './transport/steamSendVerifier';
import { SteamModerationDetector } from '../rules/moderationDetector';
import { DiscoveredComment } from './commentMonitor';
import { SessionHealthResult } from './session';
import { FullProfileSnapshot, PlayedGameRecord, RecentGameRecord, SteamProfileData } from '../profile/types';
import { ProfileSnapshotFingerprint } from '../profile/fingerprint';

const STEAMID64_REGEX = /^\d{17}$/;
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

export interface ParsedSteamCommentItem {
  commentId: string;
  commenterName: string;
  commenterProfileUrl: string;
  commenterSteamId: string;
  rawMini: string;
  content: string;
  fullText: string;
  rawHtml?: string;
  dataTimestamp: number | null;
  timestampStr: string;
}

export interface PublishedFileMeta {
  publishedFileId: string;
  ownerSteamId64: string;
  url: string;
  title: string;
  feature2: string;
  extendedData: string;
  commentsOpen: boolean;
  totalCount: number;
}

export interface HttpResponseData {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  finalUrl: string;
}

export interface ProxyConfig {
  proxyServer?: string;
  proxyUsername?: string;
  proxyPassword?: string;
}

export function buildProxyUrlWithAuth(cfg?: ProxyConfig): string {
  const raw = (cfg?.proxyServer || '').trim();
  if (!raw) return '';
  try {
    const normalized = raw.includes('://') ? raw : `http://${raw}`;
    const u = new URL(normalized);
    if (cfg?.proxyUsername && !u.username) {
      u.username = cfg.proxyUsername;
    }
    if (cfg?.proxyPassword && !u.password) {
      u.password = cfg.proxyPassword;
    }
    return u.toString();
  } catch {
    return raw;
  }
}

export function createProxyAgent(proxyUrl?: string): http.Agent | undefined {
  const clean = (proxyUrl || '').trim();
  if (!clean) return undefined;
  try {
    if (/^socks/i.test(clean)) {
      return new SocksProxyAgent(clean);
    }
    return new HttpsProxyAgent(clean);
  } catch {
    return undefined;
  }
}

/**
 * Single canonical Steam comment HTML parser (zero browser dependency).
 * Parses Steam's `/comment/Profile/render/` `comments_html` or full profile HTML cleanly,
 * preserving `:emoticon:` alt tokens, `<br>` newlines, 32->64 bit miniprofile SteamID conversion, and timestamps.
 */
export function parseSteamCommentsHtml(commentsHtml: string): ParsedSteamCommentItem[] {
  if (!commentsHtml || typeof commentsHtml !== 'string') return [];
  const root = parseHtml(commentsHtml);
  const els = root.querySelectorAll('.commentthread_comment, .profile_comment_area .comment');
  const results: ParsedSteamCommentItem[] = [];

  for (const el of els) {
    const commentId = (el.getAttribute('id') || el.getAttribute('data-commentid') || '').trim();
    const authorLink = el.querySelector('.commentthread_author_link, .author a, .commentthread_comment_author a');
    const avatarLink = el.querySelector('.commentthread_comment_avatar a, .commentthread_avatar a');

    const commenterName = (authorLink?.text || '').trim() || 'Unknown';
    const authorHref = (authorLink?.getAttribute('href') || '').trim();
    const avatarHref = (avatarLink?.getAttribute('href') || '').trim();
    const commenterProfileUrl = authorHref || avatarHref || '';

    const rawMini = (
      authorLink?.getAttribute('data-miniprofile') ||
      avatarLink?.getAttribute('data-miniprofile') ||
      el.getAttribute('data-miniprofile') ||
      ''
    ).trim();

    let commenterSteamId = '';
    const profileIdMatch = commenterProfileUrl.match(/\/profiles\/(\d{17})/);
    if (profileIdMatch) {
      commenterSteamId = profileIdMatch[1];
    } else if (/^\d{17}$/.test(rawMini)) {
      commenterSteamId = rawMini;
    } else if (/^\d{1,10}$/.test(rawMini)) {
      try {
        commenterSteamId = (76561197960265728n + BigInt(rawMini)).toString();
      } catch {}
    }

    const timeEl = el.querySelector('.commentthread_comment_timestamp, [data-timestamp]');
    const tsAttr = timeEl?.getAttribute('data-timestamp');
    const dataTimestamp = tsAttr && /^\d+$/.test(tsAttr.trim()) ? parseInt(tsAttr.trim(), 10) : null;
    const timestampStr = (timeEl?.getAttribute('title') || timeEl?.text || '').trim();

    const contentEl = el.querySelector('.commentthread_comment_text, .comment_text');
    let content = '';
    if (contentEl) {
      // Preserve emoticon images as :emoticon: tokens and <br> tags as newlines
      let inner = contentEl.innerHTML || '';
      inner = inner.replace(/<br\s*\/?>/gi, '\n');
      inner = inner.replace(/<img\b[^>]*>/gi, (imgTag) => {
        const altMatch = imgTag.match(/\balt\s*=\s*["']([^"']+)["']/i);
        if (altMatch && altMatch[1].trim()) return altMatch[1].trim();
        const srcMatch = imgTag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
        if (srcMatch) {
          const em = srcMatch[1].match(/\/economy\/(?:emoticon|sticker)\/([^/?#]+)/i);
          if (em) return `:${em[1]}:`;
        }
        return '';
      });
      content = parseHtml(`<div>${inner}</div>`).text.trim();
    }

    const fullText = (el.text || '').trim();
    const rawHtml = contentEl?.innerHTML || el.innerHTML || '';
    results.push({
      commentId,
      commenterName,
      commenterProfileUrl,
      commenterSteamId,
      rawMini,
      content,
      fullText,
      rawHtml,
      dataTimestamp,
      timestampStr
    });
  }

  return results;
}

/**
 * Pure Node HTTP Steam Community Client (V2.0).
 * Eliminates permanent Chromium/Playwright overhead during 24/7 polling, sending, verifying,
 * and profile analysis while seamlessly routing through Clash/Mihomo or manual HTTP/SOCKS5 proxies.
 */
export class SteamHttpClient {
  private proxyUrl: string = '';
  private agent: http.Agent | undefined = undefined;
  private timeoutMs: number = 25000;
  private vanityCache: Map<string, { steamId64: string; cachedAt: number }> = new Map();
  private inFlightRefresh: Promise<boolean> | null = null;
  private refreshCookiesFn: (() => Promise<StoredSteamSession | null>) | null = null;

  constructor(
    private authStore: SteamAuthStore,
    private logger: Logger,
    options?: {
      proxyConfig?: ProxyConfig;
      timeoutMs?: number;
      refreshCookiesFn?: () => Promise<StoredSteamSession | null>;
    }
  ) {
    if (options?.proxyConfig) {
      this.setProxy(options.proxyConfig);
    }
    if (options?.timeoutMs) {
      this.timeoutMs = options.timeoutMs;
    }
    if (options?.refreshCookiesFn) {
      this.refreshCookiesFn = options.refreshCookiesFn;
    }
  }

  public setRefreshCookiesFn(fn: () => Promise<StoredSteamSession | null>): void {
    this.refreshCookiesFn = fn;
  }

  public setTimeoutMs(ms: number): void {
    if (Number.isFinite(ms) && ms >= 5000) {
      this.timeoutMs = Math.min(120000, Math.round(ms));
    }
  }

  public setProxy(cfg?: ProxyConfig): void {
    const nextUrl = buildProxyUrlWithAuth(cfg);
    if (nextUrl === this.proxyUrl) return;
    this.proxyUrl = nextUrl;
    this.agent = nextUrl ? createProxyAgent(nextUrl) : undefined;
  }

  public getProxyUrl(): string {
    return this.proxyUrl;
  }

  public isAuthenticatedReady(): boolean {
    return this.authStore.hasSession();
  }

  public getStoredSession(): StoredSteamSession | null {
    return this.authStore.load();
  }

  private buildCookieHeader(session: StoredSteamSession | null): string {
    if (!session) return '';
    const parts: string[] = [];
    if (session.sessionId) parts.push(`sessionid=${session.sessionId}`);
    if (session.steamLoginSecure) parts.push(`steamLoginSecure=${session.steamLoginSecure}`);
    parts.push('Steam_Language=schinese');
    if (session.extraCookies) {
      for (const [k, v] of Object.entries(session.extraCookies)) {
        if (k !== 'sessionid' && k !== 'steamLoginSecure' && v) {
          parts.push(`${k}=${v}`);
        }
      }
    }
    return parts.join('; ');
  }

  private async ensureFreshCookies(forceRefresh: boolean = false): Promise<StoredSteamSession | null> {
    const current = this.authStore.load();
    if (!current) return null;

    const needsRefresh =
      forceRefresh || !current.steamLoginSecure || this.authStore.isWebCookieExpiringSoon(3600);
    if (!needsRefresh || !current.refreshToken || !this.refreshCookiesFn) {
      return current;
    }

    if (this.inFlightRefresh) {
      await this.inFlightRefresh.catch(() => false);
      return this.authStore.load();
    }

    this.inFlightRefresh = (async () => {
      try {
        this.logger.info('STEAM_HTTP_AUTO_REFRESH_COOKIES_STARTED', {
          steamId64: current.steamId64,
          forceRefresh
        });
        const updated = await this.refreshCookiesFn!();
        if (updated && updated.steamLoginSecure) {
          this.logger.info('STEAM_HTTP_AUTO_REFRESH_COOKIES_OK', {
            steamId64: updated.steamId64
          });
          return true;
        }
        return false;
      } catch (err: any) {
        this.logger.warn('STEAM_HTTP_AUTO_REFRESH_COOKIES_FAILED', {
          error: err?.message || String(err)
        });
        return false;
      } finally {
        this.inFlightRefresh = null;
      }
    })();

    await this.inFlightRefresh;
    return this.authStore.load();
  }

  public async request(
    targetUrl: string,
    options?: {
      method?: 'GET' | 'POST' | 'HEAD';
      headers?: Record<string, string>;
      body?: string;
      followRedirects?: boolean;
      maxRedirects?: number;
      timeoutMs?: number;
      includeCookies?: boolean;
    }
  ): Promise<HttpResponseData> {
    const method = options?.method || 'GET';
    const followRedirects = options?.followRedirects !== false;
    const maxRedirects = options?.maxRedirects ?? 5;
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const includeCookies = options?.includeCookies !== false;

    const session = includeCookies ? this.authStore.load() : null;
    const cookieHeader = includeCookies ? this.buildCookieHeader(session) : '';

    const executeOne = (urlStr: string, redirectsLeft: number): Promise<HttpResponseData> => {
      return new Promise<HttpResponseData>((resolve, reject) => {
        let u: URL;
        try {
          u = new URL(urlStr);
        } catch (e) {
          return reject(new Error(`Invalid URL: ${urlStr}`));
        }

        const isHttps = u.protocol === 'https:';
        const lib = isHttps ? https : http;
        const reqHeaders: Record<string, string> = {
          'User-Agent': DEFAULT_UA,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...(options?.headers || {})
        };
        if (cookieHeader && u.hostname.endsWith('steamcommunity.com')) {
          reqHeaders['Cookie'] = cookieHeader;
        }
        if (options?.body !== undefined && !reqHeaders['Content-Length']) {
          reqHeaders['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
        }

        let settled = false;
        let activeReq: http.ClientRequest | null = null;
        const overallTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { activeReq?.destroy(); } catch {}
          reject(new Error(`HTTP_TIMEOUT: Request to ${u.hostname}${u.pathname} exceeded ${timeoutMs}ms`));
        }, timeoutMs);

        const finishOk = (val: HttpResponseData) => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          resolve(val);
        };
        const finishErr = (err: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          reject(err);
        };

        activeReq = lib.request(
          {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port ? parseInt(u.port, 10) : isHttps ? 443 : 80,
            path: `${u.pathname}${u.search}`,
            method,
            headers: reqHeaders,
            agent: this.agent
          },
          (res) => {
            const status = res.statusCode || 0;
            const loc = res.headers.location;
            if (followRedirects && loc && [301, 302, 303, 307, 308].includes(status) && redirectsLeft > 0) {
              res.resume();
              try {
                const nextUrl = new URL(loc, u).toString();
                clearTimeout(overallTimer);
                settled = true;
                executeOne(nextUrl, redirectsLeft - 1).then(resolve, reject);
              } catch (e) {
                finishErr(e);
              }
              return;
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const MAX_BODY_BYTES = 5 * 1024 * 1024;
            res.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              totalBytes += buf.length;
              if (totalBytes > MAX_BODY_BYTES) {
                res.destroy();
                finishErr(new Error('HTTP_BODY_TOO_LARGE'));
                return;
              }
              chunks.push(buf);
            });
            res.on('end', () => {
              finishOk({
                statusCode: status,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
                finalUrl: u.toString()
              });
            });
            res.on('error', finishErr);
          }
        );

        activeReq.on('error', finishErr);
        if (options?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
          activeReq.write(options.body);
        }
        activeReq.end();
      });
    };

    return executeOne(targetUrl, maxRedirects);
  }

  /**
   * Verifies session health purely via HTTP (zero browser).
   * Automatically refreshes 24h web cookies via stored 200-day refreshToken if expired or redirected to /login.
   */
  public async verifySession(): Promise<SessionHealthResult> {
    const checkedAt = new Date().toISOString();
    let session = await this.ensureFreshCookies(false);
    if (!session) {
      return {
        valid: false,
        status: 'SESSION_INVALID',
        steamId64: null,
        accountName: null,
        profileUrl: null,
        hasSessionIdCookie: false,
        hasSteamLoginSecure: false,
        redirectedToLogin: false,
        reason: 'NO_HTTP_SESSION_STORED',
        checkedAt
      };
    }

    const doCheck = async (): Promise<SessionHealthResult> => {
      const resp = await this.request('https://steamcommunity.com/my', {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml' },
        followRedirects: true
      });
      const redirectedToLogin = resp.finalUrl.includes('/login');
      const gSteamIdMatch = resp.body.match(/g_steamID\s*=\s*"(\d{17})"/);
      const pulldownMatch = resp.body.match(/id="account_pulldown"[^>]*>([^<]+)</i);
      const resolvedSteamId = gSteamIdMatch ? gSteamIdMatch[1] : null;
      const accountName = pulldownMatch ? pulldownMatch[1].trim() : session?.accountName || null;

      if (redirectedToLogin || !resolvedSteamId) {
        return {
          valid: false,
          status: 'SESSION_INVALID',
          steamId64: resolvedSteamId,
          accountName,
          profileUrl: resp.finalUrl,
          hasSessionIdCookie: Boolean(session?.sessionId),
          hasSteamLoginSecure: Boolean(session?.steamLoginSecure),
          redirectedToLogin,
          reason: redirectedToLogin ? 'REDIRECTED_TO_LOGIN' : 'G_STEAMID_MISSING',
          checkedAt
        };
      }

      // Persist latest resolved profileUrl & accountName
      if (
        session &&
        (session.profileUrl !== resp.finalUrl || (accountName && session.accountName !== accountName))
      ) {
        this.authStore.save({
          ...session,
          steamId64: resolvedSteamId,
          accountName: accountName || session.accountName,
          profileUrl: resp.finalUrl
        });
      }

      return {
        valid: true,
        status: 'SESSION_VALID',
        steamId64: resolvedSteamId,
        accountName,
        profileUrl: resp.finalUrl,
        hasSessionIdCookie: Boolean(session?.sessionId),
        hasSteamLoginSecure: Boolean(session?.steamLoginSecure),
        redirectedToLogin: false,
        checkedAt
      };
    };

    try {
      let res = await doCheck();
      if (!res.valid && session.refreshToken && this.refreshCookiesFn) {
        // Attempt one transparent refresh from 200-day refreshToken
        session = await this.ensureFreshCookies(true);
        if (session && session.steamLoginSecure) {
          res = await doCheck();
        }
      }
      if (res.valid) {
        this.logger.info('STEAM_HTTP_SESSION_VALID', {
          steamId64: res.steamId64,
          accountName: res.accountName,
          profileUrl: res.profileUrl
        });
      }
      return res;
    } catch (err: any) {
      return {
        valid: false,
        status: 'HEALTH_CHECK_UNAVAILABLE',
        steamId64: session?.steamId64 || null,
        accountName: session?.accountName || null,
        profileUrl: session?.profileUrl || null,
        hasSessionIdCookie: Boolean(session?.sessionId),
        hasSteamLoginSecure: Boolean(session?.steamLoginSecure),
        redirectedToLogin: false,
        reason: `HTTP_NETWORK_ERROR: ${err?.message || String(err)}`,
        checkedAt
      };
    }
  }

  /**
   * Resolves a Steam profile URL (`/profiles/<id64>` or `/id/<vanity>`) to its 17-digit SteamID64 via HTTP.
   */
  public async resolveVanityToSteamId64(profileUrl: string): Promise<string | null> {
    if (!profileUrl) return null;
    const directMatch = profileUrl.match(/\/profiles\/(\d{17})/i);
    if (directMatch) return directMatch[1];

    const vanityMatch = profileUrl.match(/\/id\/([^/?#]+)/i);
    if (!vanityMatch) return null;
    const vanity = vanityMatch[1].toLowerCase();

    const cached = this.vanityCache.get(vanity);
    if (cached && Date.now() - cached.cachedAt < 24 * 60 * 60 * 1000) {
      return cached.steamId64;
    }

    // 1. Official lightweight Steam Profile XML endpoint (~200ms)
    try {
      const xmlResp = await this.request(`https://steamcommunity.com/id/${encodeURIComponent(vanityMatch[1])}/?xml=1`, {
        method: 'GET',
        headers: { Accept: 'application/xml, text/xml, */*' },
        timeoutMs: Math.min(this.timeoutMs, 15000)
      });
      if (xmlResp.statusCode >= 200 && xmlResp.statusCode < 300) {
        const m = xmlResp.body.match(/<steamID64>\s*(\d{17})\s*<\/steamID64>/i);
        if (m) {
          this.vanityCache.set(vanity, { steamId64: m[1], cachedAt: Date.now() });
          return m[1];
        }
      }
    } catch {}

    // 2. Fallback: Profile HTML `g_rgProfileData`
    try {
      const htmlResp = await this.request(`https://steamcommunity.com/id/${encodeURIComponent(vanityMatch[1])}/`, {
        method: 'GET',
        headers: { Accept: 'text/html' },
        timeoutMs: Math.min(this.timeoutMs, 20000)
      });
      const m =
        htmlResp.body.match(/g_rgProfileData\s*=\s*\{[^}]*"steamid"\s*:\s*"(\d{17})"/i) ||
        htmlResp.body.match(/commentthread_Profile_(\d{17})_/);
      if (m) {
        this.vanityCache.set(vanity, { steamId64: m[1], cachedAt: Date.now() });
        return m[1];
      }
    } catch {}

    return null;
  }

  /**
   * Queries Steam's official live `/comment/Profile/render/{steamId64}/-1/` JSON endpoint directly over HTTP.
   */
  public async fetchProfileComments(
    targetSteamId64: string,
    opts?: { start?: number; count?: number }
  ): Promise<{ ok: boolean; httpStatus: number; totalCount: number; comments: ParsedSteamCommentItem[]; error?: string }> {
    if (!STEAMID64_REGEX.test(targetSteamId64)) {
      return { ok: false, httpStatus: 0, totalCount: 0, comments: [], error: 'INVALID_STEAMID64' };
    }
    await this.ensureFreshCookies(false);

    const start = Math.max(0, opts?.start ?? 0);
    const count = Math.max(1, Math.min(100, opts?.count ?? 25));
    const url = `https://steamcommunity.com/comment/Profile/render/${targetSteamId64}/-1/?start=${start}&count=${count}&_r=${Date.now()}`;

    try {
      const resp = await this.request(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `https://steamcommunity.com/profiles/${targetSteamId64}/`
        }
      });

      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        return { ok: false, httpStatus: resp.statusCode, totalCount: 0, comments: [], error: `HTTP_${resp.statusCode}` };
      }

      let json: any;
      try {
        json = JSON.parse(resp.body);
      } catch {
        return { ok: false, httpStatus: resp.statusCode, totalCount: 0, comments: [], error: 'NON_JSON_RESPONSE' };
      }

      if (!json || !json.success || typeof json.comments_html !== 'string') {
        return {
          ok: false,
          httpStatus: resp.statusCode,
          totalCount: 0,
          comments: [],
          error: json?.error || 'RENDER_API_NOT_SUCCESS'
        };
      }

      const comments = parseSteamCommentsHtml(json.comments_html);
      const totalCount =
        typeof json.total_count === 'number'
          ? json.total_count
          : parseInt(String(json.total_count || '0'), 10) || 0;

      return { ok: true, httpStatus: resp.statusCode, totalCount, comments };
    } catch (err: any) {
      return {
        ok: false,
        httpStatus: 0,
        totalCount: 0,
        comments: [],
        error: err?.message || String(err)
      };
    }
  }

  /**
   * Incremental catch-up comment fetch for our own profile purely over HTTP (`/comment/Profile/render/`).
   */
  public async fetchMyCommentsCatchup(
    myProfileUrl: string,
    lastSeenCommentId: string | null,
    maxCatchup: number = 500,
    includeCommentIds: string[] = []
  ): Promise<{ comments: DiscoveredComment[]; complete: boolean; pageCount: number }> {
    const stored = await this.ensureFreshCookies(false);
    let mySteamId = stored?.steamId64 || '';
    if (!STEAMID64_REGEX.test(mySteamId) && myProfileUrl) {
      mySteamId = (await this.resolveVanityToSteamId64(myProfileUrl)) || '';
    }
    if (!STEAMID64_REGEX.test(mySteamId)) {
      throw new Error('HTTP_MONITOR_STEAMID_MISSING: Unable to resolve own SteamID64');
    }

    const pendingSet = new Set(includeCommentIds.filter(Boolean));
    const collected: DiscoveredComment[] = [];
    const seenIds = new Set<string>();
    const pageSize = 50;
    const maxPages = Math.max(1, Math.ceil(maxCatchup / pageSize));
    let pageCount = 0;
    let complete = true;
    let cursorHit = false;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const start = pageIdx * pageSize;
      const res = await this.fetchProfileComments(mySteamId, { start, count: pageSize });
      if (!res.ok) {
        complete = false;
        if (pageIdx === 0) {
          throw new Error(`HTTP_COMMENT_FETCH_FAILED: ${res.error || res.httpStatus}`);
        }
        break;
      }

      pageCount++;
      if (res.comments.length === 0) break;

      for (const item of res.comments) {
        if (!item.commentId || seenIds.has(item.commentId)) continue;
        if (lastSeenCommentId && item.commentId === lastSeenCommentId) {
          cursorHit = true;
          // If no pending moderation rechecks remain past cursor, stop immediately
          if (pendingSet.size === 0) break;
          continue;
        }

        const isPendingRecheck = pendingSet.has(item.commentId);
        if (cursorHit && !isPendingRecheck) {
          continue;
        }
        if (isPendingRecheck) {
          pendingSet.delete(item.commentId);
        }

        seenIds.add(item.commentId);
        collected.push({
          commentId: item.commentId,
          commenterName: item.commenterName,
          commenterProfileUrl: item.commenterProfileUrl,
          commenterSteamId: item.commenterSteamId,
          content: item.content,
          timestampStr: item.timestampStr
        });

        if (collected.length >= maxCatchup) {
          complete = false;
          break;
        }
      }

      if (collected.length >= maxCatchup) break;
      if (cursorHit && pendingSet.size === 0) break;
      if (!lastSeenCommentId && pageIdx === 0) break; // First baseline scan: newest 50 comments
      if (start + res.comments.length >= res.totalCount) break;
    }

    return { comments: collected, complete, pageCount };
  }

  /**
   * Posts a comment directly to Steam's `/comment/Profile/post/{targetSteamId64}/-1/` over pure HTTP.
   */
  public async postProfileComment(
    targetSteamId64: string,
    commentText: string,
    targetProfileUrl?: string
  ): Promise<SteamTransportResult> {
    if (!STEAMID64_REGEX.test(targetSteamId64)) {
      return {
        httpStatus: 0,
        networkError: `INVALID_STEAMID64: targetSteamId64 "${targetSteamId64}" is not a 17-digit SteamID64`,
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      };
    }

    let session = await this.ensureFreshCookies(false);
    if (!session || !session.steamLoginSecure || !session.sessionId) {
      return {
        httpStatus: 0,
        networkError: 'SESSIONID_NOT_FOUND',
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: false
      };
    }

    const endpoint = `/comment/Profile/post/${targetSteamId64}/-1/`;
    const url = `https://steamcommunity.com${endpoint}`;
    const referer =
      targetProfileUrl && targetProfileUrl.startsWith('https://steamcommunity.com/')
        ? targetProfileUrl
        : `https://steamcommunity.com/profiles/${targetSteamId64}/`;

    const doPost = async (sess: StoredSteamSession): Promise<SteamTransportResult> => {
      const form = new URLSearchParams();
      form.append('comment', commentText);
      form.append('count', '6');
      form.append('sessionid', sess.sessionId);
      form.append('feature2', '-1');

      const resp = await this.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: 'https://steamcommunity.com',
          Referer: referer
        },
        body: form.toString(),
        followRedirects: false
      });

      const responseHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(resp.headers)) {
        if (v !== undefined) {
          responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }

      let rawJson: any = null;
      try {
        rawJson = JSON.parse(resp.body);
      } catch {
        rawJson = { parseError: true, preview: resp.body.slice(0, 300) };
      }

      return {
        httpStatus: resp.statusCode,
        networkError: null,
        rawJson,
        rawResponseText: resp.body,
        sessionIdFound: true,
        responseHeaders,
        headerMode: 'steam_prototype',
        userAgent: DEFAULT_UA
      };
    };

    try {
      let result = await doPost(session);
      // If Steam indicates expired auth/login redirect and we have a refreshToken, refresh cookies once and retry POST
      const isAuthFailure =
        result.httpStatus === 401 ||
        result.httpStatus === 302 ||
        (result.rawJson &&
          result.rawJson.success === false &&
          /must be logged in|登录|session/i.test(String(result.rawJson.error || '')));

      if (isAuthFailure && session.refreshToken && this.refreshCookiesFn) {
        const refreshed = await this.ensureFreshCookies(true);
        if (refreshed && refreshed.steamLoginSecure) {
          result = await doPost(refreshed);
        }
      }
      return result;
    } catch (err: any) {
      return {
        httpStatus: 0,
        networkError: err?.message || String(err),
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      };
    }
  }

  /**
   * Authoritative pure-HTTP verification against Steam's live `/comment/Profile/render/` JSON API.
   */
  public async verifyCommentOnProfile(
    targetSteamId64: string,
    opts: VerifyCommentOptions,
    count: number = 15
  ): Promise<{ result: PageVerificationResult; totalCount: number; commentsCount: number; error?: string }> {
    const res = await this.fetchProfileComments(targetSteamId64, { start: 0, count });
    if (!res.ok) {
      return { result: 'VERIFY_FAILED', totalCount: 0, commentsCount: 0, error: res.error };
    }

    const cleanExpected = (opts.expectedText || '').trim().replace(/\s+/g, ' ');
    const targetCommentId = opts.parsedCommentId;
    const stored = this.authStore.load();
    const botUrl = opts.botProfileUrl || stored?.profileUrl || '';
    const botId = opts.botSteamId || stored?.steamId64 || undefined;

    for (const c of res.comments) {
      if (targetCommentId && c.commentId === targetCommentId) {
        const isMod =
          SteamModerationDetector.detect(c.content || '').isModerationPending ||
          SteamModerationDetector.detect(c.fullText || '').isModerationPending;
        if (isMod) {
          return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        if (SteamSendVerifier.isTextMatched(c.content || c.fullText || '', cleanExpected)) {
          return { result: 'FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
      }

      const isMod =
        SteamModerationDetector.detect(c.content || '').isModerationPending ||
        SteamModerationDetector.detect(c.fullText || '').isModerationPending;
      if (isMod) {
        const isAuthorMatched = SteamSendVerifier.isSameAuthor(c.commenterProfileUrl, c.rawMini, botUrl, botId);
        const isTimeMatched = SteamSendVerifier.isWithinTimeWindow(
          c.dataTimestamp,
          opts.postAttemptedAt,
          opts.windowSecondsBefore ?? 60,
          opts.windowSecondsAfter ?? 180
        );
        if (isAuthorMatched && isTimeMatched) {
          return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        continue;
      }

      if (!SteamSendVerifier.isTextMatched(c.content || '', cleanExpected)) continue;
      if (!SteamSendVerifier.isSameAuthor(c.commenterProfileUrl, c.rawMini, botUrl, botId)) continue;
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
      return { result: 'FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
    }

    if (res.comments.length === 0 && res.totalCount > 0) {
      return { result: 'VERIFY_FAILED', totalCount: res.totalCount, commentsCount: 0 };
    }
    return { result: 'NOT_FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
  }

  public async checkProfileCommentRestricted(targetProfileUrl: string): Promise<boolean> {
    try {
      const resp = await this.request(targetProfileUrl, {
        method: 'GET',
        headers: { Accept: 'text/html' },
        timeoutMs: Math.min(this.timeoutMs, 15000)
      });
      if (resp.statusCode < 200 || resp.statusCode >= 300) return false;
      return (
        resp.body.includes('commentthread_restricted') ||
        resp.body.includes('profile_comment_area_restricted') ||
        resp.body.includes('profile_private_info')
      );
    } catch {
      return false;
    }
  }

  /**
   * Collects the bot owner's Steam profile & games snapshot purely over HTTP (zero Chromium!).
   * Supports both modern Steam React `#gameslist_config[data-profile-gameslist]` JSON and legacy `rgGames`.
   */
  public async collectSelfProfileSnapshot(knownSteamId?: string): Promise<FullProfileSnapshot> {
    await this.ensureFreshCookies(false);
    const resp = await this.request('https://steamcommunity.com/my', {
      method: 'GET',
      headers: { Accept: 'text/html' }
    });
    if (resp.finalUrl.includes('/login')) {
      throw new Error('Steam session is not authenticated (/my redirected to login)');
    }

    const doc = parseHtml(resp.body);
    const gSteamIdMatch = resp.body.match(/g_steamID\s*=\s*"(\d{17})"/);
    const gProfileMatch = resp.body.match(/g_rgProfileData\s*=\s*(\{[^;]+\});/);
    let gProfile: any = null;
    if (gProfileMatch) {
      try { gProfile = JSON.parse(gProfileMatch[1]); } catch {}
    }

    const steamId = gSteamIdMatch?.[1] || gProfile?.steamid || knownSteamId || this.authStore.load()?.steamId64 || '';
    const personaName =
      doc.querySelector('.actual_persona_name')?.text.trim() ||
      gProfile?.personaname ||
      'Steam User';
    const realName = doc.querySelector('.header_real_name')?.text.trim() || undefined;
    const customUrl = gProfile?.url || resp.finalUrl;
    const avatarUrl = doc.querySelector('.playerAvatar img, .playerAvatarAutoSizeInner img')?.getAttribute('src') || '';
    const levelText = doc.querySelector('.persona_level, .persona_name .badge_info')?.text.trim() || '0';
    const levelMatch = levelText.match(/\d+/);
    const level = levelMatch ? parseInt(levelMatch[0], 10) : 0;
    const summary =
      doc.querySelector('.profile_summary')?.text.trim() ||
      doc.querySelector('.profile_summary_footer')?.text.trim() ||
      '';

    const showcases: SteamProfileData['showcases'] = [];
    for (const el of doc.querySelectorAll('.profile_customization_area .profile_customization')) {
      const title = el.querySelector('.profile_customization_header')?.text.trim() || 'Showcase';
      const items: Array<{ title?: string; text?: string; imageUrl?: string }> = [];
      for (const slot of el.querySelectorAll('.showcase_slot, .screenshot_showcase_item, .favoritegame_showcase, .badge_info').slice(0, 10)) {
        items.push({
          title: slot.querySelector('.showcase_item_title, .title, a')?.text.trim() || undefined,
          text: slot.querySelector('.showcase_item_description, .description, .badge_name')?.text.trim() || undefined,
          imageUrl: slot.querySelector('img')?.getAttribute('src') || undefined
        });
      }
      showcases.push({
        type: (el.getAttribute('class') || '').replace('profile_customization', '').trim() || 'generic',
        title,
        items
      });
    }

    const recentGames: RecentGameRecord[] = [];
    for (const gameEl of doc.querySelectorAll('.recent_games .recent_game')) {
      const link = gameEl.querySelector('.game_name a');
      const name = link?.text.trim();
      if (!name) continue;
      const detailsText = gameEl.querySelector('.game_info_details')?.text || '';
      // Fix playtime regex: Steam writes "12.5 hrs on record" or "总时数 12.5 小时"
      const totalMatch = detailsText.match(/([\d.,]+)\s*(?:hrs\s+on\s+record|小时)/i);
      const appMatch = (link?.getAttribute('href') || '').match(/app\/(\d+)/);
      recentGames.push({
        name,
        hoursTotal: totalMatch ? parseFloat(totalMatch[1].replace(/,/g, '')) : undefined,
        appId: appMatch ? appMatch[1] : undefined
      });
    }

    const languagesDetected: string[] = [];
    if (/[\u4e00-\u9fff]/.test(summary)) languagesDetected.push('zh');
    if (/[\u3040-\u30ff]/.test(summary)) languagesDetected.push('ja');
    if (/[a-zA-Z]{4,}/.test(summary)) languagesDetected.push('en');

    const profileData: SteamProfileData = {
      steamId,
      personaName,
      realName,
      customUrl,
      avatarUrl,
      level,
      summary,
      backgroundUrl: '',
      showcases,
      customSymbols: [],
      languagesDetected,
      recentGames,
      replaySummary: 'unavailable'
    };

    // Fetch games library via modern Steam `#gameslist_config[data-profile-gameslist]` JSON
    let topPlayedGames: PlayedGameRecord[] = recentGames.map((g) => ({
      name: g.name,
      hours: g.hoursTotal || g.hoursTwoWeeks || 0,
      appId: g.appId
    }));
    let recentActiveGames: RecentGameRecord[] = [...recentGames];
    let totalGames = topPlayedGames.length;

    try {
      const gamesUrl = `${customUrl.replace(/\/+$/, '')}/games/?tab=all`;
      const gResp = await this.request(gamesUrl, { method: 'GET', headers: { Accept: 'text/html' } });
      if (gResp.statusCode >= 200 && gResp.statusCode < 300) {
        const gDoc = parseHtml(gResp.body);
        let rawGames: any[] | null = null;
        const cfgEl = gDoc.querySelector('#gameslist_config');
        const attrJson = cfgEl?.getAttribute('data-profile-gameslist');
        if (attrJson) {
          try {
            const parsed = JSON.parse(attrJson);
            if (Array.isArray(parsed?.rgGames)) rawGames = parsed.rgGames;
          } catch {}
        }
        if (!rawGames) {
          const legacyMatch = gResp.body.match(/var\s+rgGames\s*=\s*(\[\s*\{[\s\S]*?\}\s*\]);/);
          if (legacyMatch) {
            try { rawGames = JSON.parse(legacyMatch[1]); } catch {}
          }
        }
        if (Array.isArray(rawGames) && rawGames.length > 0) {
          totalGames = rawGames.length;
          const toHours = (v: any, mins?: any) => {
            if (typeof mins === 'number' && mins > 0) return Math.round((mins / 60) * 10) / 10;
            return parseFloat(String(v || '0').replace(/,/g, '')) || 0;
          };
          const sorted = [...rawGames].sort(
            (a, b) => toHours(b.hours_forever, b.playtime_forever) - toHours(a.hours_forever, a.playtime_forever)
          );
          topPlayedGames = sorted.slice(0, 30).map((g) => ({
            name: g.name || 'Unknown Game',
            hours: toHours(g.hours_forever, g.playtime_forever),
            appId: String(g.appid || ''),
            lastPlayed: g.last_played ? new Date(g.last_played * 1000).toISOString() : undefined
          }));
          recentActiveGames = rawGames
            .filter((g) => g.hours_2weeks || g.playtime_2weeks)
            .slice(0, 15)
            .map((g) => ({
              name: g.name || 'Unknown Game',
              hoursTwoWeeks: toHours(g.hours_2weeks, g.playtime_2weeks),
              appId: String(g.appid || '')
            }));
        }
      }
    } catch (e: any) {
      this.logger.warn('HTTP_PROFILE_GAMES_FETCH_WARN', { error: e?.message || String(e) });
    }

    const gamesHistory = { totalGames, topPlayedGames, recentActiveGames };
    const visualSnapshot = {
      visualSummary: {
        colorSchemeEstimate: 'default_dark',
        aestheticTone: showcases.length > 0 ? 'custom_curated' : 'minimalist',
        hasAnimatedBackground: false,
        hasCustomArtwork: showcases.some((s) => s.title.includes('艺术') || s.title.toLowerCase().includes('artwork')),
        badgeCount: level
      },
      screenshotHashes: []
    };

    const fingerprint = ProfileSnapshotFingerprint.compute(profileData, gamesHistory, visualSnapshot);
    return {
      version: '2.0',
      capturedAt: new Date().toISOString(),
      fingerprint,
      profile: profileData,
      games: gamesHistory,
      visual: visualSnapshot
    };
  }

  // =========================================================================
  // V2.2 Steam PublishedFile_Public (Artwork / Screenshot / Workshop) Helpers
  // =========================================================================

  /**
   * Extracts a numeric Steam PublishedFile ID from a sharedfiles/workshop URL,
   * Steam linkfilter URL, or bare numeric ID string.
   */
  public static parseSharedFileId(input: string): string | null {
    if (!input || typeof input !== 'string') return null;
    let candidate = input.trim();
    if (!candidate) return null;

    if (/^\d{6,15}$/.test(candidate)) {
      return candidate;
    }

    // Unwrap Steam linkfilter URLs: https://steamcommunity.com/linkfilter/?u=...
    const lfMatch = candidate.match(/[?&](?:u|url)=([^&]+)/i);
    if (lfMatch && /linkfilter/i.test(candidate)) {
      try {
        candidate = decodeURIComponent(lfMatch[1]);
      } catch {}
    }

    const m = candidate.match(
      /steamcommunity\.com\/(?:sharedfiles|workshop)\/filedetails\/?\?[^#\s"'<>]*\bid=(\d{6,15})/i
    );
    return m ? m[1] : null;
  }

  /**
   * Extracts all unique Steam sharedfiles/workshop publishedFileIds embedded in arbitrary text or HTML.
   */
  public static extractSharedFileIdsFromText(text: string): string[] {
    if (!text || typeof text !== 'string') return [];
    const ids: string[] = [];
    const seen = new Set<string>();
    const addId = (id: string | null) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };

    // Unescape common HTML entities (&amp;) and decode linkfilter segments
    const normalized = text.replace(/&amp;/gi, '&');

    // Direct sharedfiles / workshop links
    const directRe = /steamcommunity\.com\/(?:sharedfiles|workshop)\/filedetails\/?\?[^#\s"'<>]*\bid=(\d{6,15})/gi;
    let m: RegExpExecArray | null;
    while ((m = directRe.exec(normalized)) !== null) {
      addId(m[1]);
    }

    // Steam linkfilter encoded links (supports both ?u=... and ?foo=bar&u=...)
    const lfRe = /steamcommunity\.com\/linkfilter\/?\?(?:[^#\s"'<>]*&)?(?:u|url)=([^&\s"'<>]+)/gi;
    while ((m = lfRe.exec(normalized)) !== null) {
      try {
        const decoded = decodeURIComponent(m[1]);
        addId(SteamHttpClient.parseSharedFileId(decoded));
      } catch {}
    }

    return ids;
  }

  /**
   * Pure HTML parser for a Steam sharedfiles/filedetails page.
   * Extracts owner SteamID64, feature/fileId, feature2, extended_data, title, and whether comments are open.
   */
  public static parsePublishedFilePageHtml(html: string, fallbackFileId: string): PublishedFileMeta | null {
    if (!html || typeof html !== 'string') return null;

    let ownerSteamId64 = '';
    let publishedFileId = fallbackFileId;
    let feature2 = '-1';
    let extendedData = '';
    let totalCount = 0;

    // 1. Primary: Steam inline InitializeCommentThread( "PublishedFile_Public", "PublishedFile_Public_<owner>_<id>", {...} )
    // Use balanced-brace extraction so nested JSON objects (e.g. comments_raw:{}) and 3-arg calls never truncate!
    const initPrefixMatch = html.match(
      /InitializeCommentThread\(\s*["']PublishedFile_Public["']\s*,\s*["']PublishedFile_Public_(\d{17})_(\d{6,15})["']\s*,\s*\{/
    );
    if (initPrefixMatch && initPrefixMatch.index !== undefined) {
      ownerSteamId64 = initPrefixMatch[1];
      publishedFileId = initPrefixMatch[2] || fallbackFileId;
      const startBraceIdx = initPrefixMatch.index + initPrefixMatch[0].length - 1;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let endBraceIdx = -1;
      for (let i = startBraceIdx; i < html.length && i - startBraceIdx < 200000; i++) {
        const ch = html[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
        } else {
          if (ch === '"') {
            inStr = true;
          } else if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              endBraceIdx = i;
              break;
            }
          }
        }
      }
      const rawCfgStr = endBraceIdx > startBraceIdx ? html.slice(startBraceIdx, endBraceIdx + 1) : '';
      if (rawCfgStr) {
        try {
          const cfgObj = JSON.parse(rawCfgStr);
          if (cfgObj.owner && STEAMID64_REGEX.test(String(cfgObj.owner))) {
            ownerSteamId64 = String(cfgObj.owner);
          }
          if (cfgObj.feature && /^\d{6,15}$/.test(String(cfgObj.feature))) {
            publishedFileId = String(cfgObj.feature);
          }
          if (cfgObj.feature2 !== undefined && cfgObj.feature2 !== null) {
            feature2 = String(cfgObj.feature2);
          }
          if (typeof cfgObj.extended_data === 'string') {
            extendedData = cfgObj.extended_data;
          } else if (cfgObj.extended_data && typeof cfgObj.extended_data === 'object') {
            extendedData = JSON.stringify(cfgObj.extended_data);
          }
          if (typeof cfgObj.total_count === 'number') {
            totalCount = cfgObj.total_count;
          }
        } catch {
          const extM = rawCfgStr.match(/"extended_data"\s*:\s*"((?:\\.|[^"\\])*)"/);
          if (extM) {
            try {
              extendedData = JSON.parse(`"${extM[1]}"`);
            } catch {}
          }
          const totalM = rawCfgStr.match(/"total_count"\s*:\s*(\d+)/);
          if (totalM) totalCount = parseInt(totalM[1], 10) || 0;
        }
      }
    }

    // 2. Fallbacks for ownerSteamId64
    if (!STEAMID64_REGEX.test(ownerSteamId64)) {
      const mThread = html.match(/commentthread_PublishedFile_Public_(\d{17})_(\d{6,15})/);
      if (mThread) {
        ownerSteamId64 = mThread[1];
        publishedFileId = mThread[2] || publishedFileId;
      }
    }
    if (!STEAMID64_REGEX.test(ownerSteamId64)) {
      const mOwner = html.match(/"owner"\s*:\s*"(\d{17})"/);
      if (mOwner) ownerSteamId64 = mOwner[1];
    }

    if (!STEAMID64_REGEX.test(ownerSteamId64) || !/^\d{6,15}$/.test(publishedFileId)) {
      return null;
    }

    const doc = parseHtml(html);
    const rawTitle =
      doc.querySelector('.workshopItemTitle')?.text.trim() ||
      doc.querySelector('.screenshotName')?.text.trim() ||
      doc.querySelector('title')?.text.replace(/^Steam\s+Community\s*::\s*(?:Screenshot|Artwork|Guide|Steam\s+Workshop)\s*::\s*/i, '').trim() ||
      `作品 #${publishedFileId}`;
    const title = rawTitle.slice(0, 120);

    const hasTextarea = Boolean(
      doc.querySelector('textarea.commentthread_textarea') ||
      html.includes(`commentthread_PublishedFile_Public_${ownerSteamId64}_${publishedFileId}_textarea`)
    );
    const isRestricted =
      html.includes('commentthread_restricted') ||
      html.includes('commentthread_disabled') ||
      /comments have been disabled|评论已被禁用|您无法对此物品发表评论/i.test(html);

    // Steam always renders textarea.commentthread_textarea when comments are open to the current viewer;
    // when anonymous (not logged in) Steam shows a login prompt inside commentthread_entry instead of textarea.
    const isAnonymousLoginPrompt =
      !hasTextarea &&
      /commentthread_entry/i.test(html) &&
      /steamcommunity\.com\/login\/home|sign in to comment|登录以发表评论/i.test(html);
    const commentsOpen = Boolean((hasTextarea || isAnonymousLoginPrompt) && !isRestricted);

    return {
      publishedFileId,
      ownerSteamId64,
      url: `https://steamcommunity.com/sharedfiles/filedetails/?id=${publishedFileId}`,
      title,
      feature2,
      extendedData,
      commentsOpen,
      totalCount
    };
  }

  /**
   * Fetches and parses metadata for a Steam Artwork / Screenshot / Workshop PublishedFile item.
   */
  public async inspectPublishedFile(fileIdOrUrl: string): Promise<PublishedFileMeta | null> {
    const fileId = SteamHttpClient.parseSharedFileId(fileIdOrUrl);
    if (!fileId) return null;

    await this.ensureFreshCookies(false);
    const pageUrl = `https://steamcommunity.com/sharedfiles/filedetails/?id=${fileId}`;
    try {
      const resp = await this.request(pageUrl, {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml' },
        timeoutMs: Math.min(this.timeoutMs, 20000)
      });
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        return null;
      }
      return SteamHttpClient.parsePublishedFilePageHtml(resp.body, fileId);
    } catch (err: any) {
      this.logger.warn('STEAM_HTTP_INSPECT_PUBLISHED_FILE_FAILED', {
        fileId,
        error: err?.message || String(err)
      });
      return null;
    }
  }

  /**
   * Queries Steam's live `/comment/PublishedFile_Public/render/{owner}/{fileId}/` endpoint over pure HTTP.
   */
  public async fetchPublishedFileComments(
    ownerSteamId64: string,
    publishedFileId: string,
    opts?: { start?: number; count?: number; feature2?: string }
  ): Promise<{ ok: boolean; httpStatus: number; totalCount: number; comments: ParsedSteamCommentItem[]; error?: string }> {
    if (!STEAMID64_REGEX.test(ownerSteamId64) || !/^\d{6,15}$/.test(publishedFileId)) {
      return { ok: false, httpStatus: 0, totalCount: 0, comments: [], error: 'INVALID_PUBLISHED_FILE_TARGET' };
    }

    const session = await this.ensureFreshCookies(false);
    const start = Math.max(0, opts?.start ?? 0);
    const count = Math.max(1, Math.min(100, opts?.count ?? 30));
    const url = `https://steamcommunity.com/comment/PublishedFile_Public/render/${ownerSteamId64}/${publishedFileId}/`;

    const form = new URLSearchParams();
    form.append('start', String(start));
    form.append('count', String(count));
    form.append('feature2', opts?.feature2 ?? '-1');
    if (session?.sessionId) {
      form.append('sessionid', session.sessionId);
    }

    try {
      const resp = await this.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: 'https://steamcommunity.com',
          Referer: `https://steamcommunity.com/sharedfiles/filedetails/?id=${publishedFileId}`
        },
        body: form.toString()
      });

      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        return { ok: false, httpStatus: resp.statusCode, totalCount: 0, comments: [], error: `HTTP_${resp.statusCode}` };
      }

      let json: any;
      try {
        json = JSON.parse(resp.body);
      } catch {
        return { ok: false, httpStatus: resp.statusCode, totalCount: 0, comments: [], error: 'NON_JSON_RESPONSE' };
      }

      if (!json || !json.success || typeof json.comments_html !== 'string') {
        return {
          ok: false,
          httpStatus: resp.statusCode,
          totalCount: 0,
          comments: [],
          error: json?.error || 'RENDER_API_NOT_SUCCESS'
        };
      }

      const comments = parseSteamCommentsHtml(json.comments_html);
      const totalCount =
        typeof json.total_count === 'number'
          ? json.total_count
          : parseInt(String(json.total_count || '0'), 10) || 0;

      return { ok: true, httpStatus: resp.statusCode, totalCount, comments };
    } catch (err: any) {
      return {
        ok: false,
        httpStatus: 0,
        totalCount: 0,
        comments: [],
        error: err?.message || String(err)
      };
    }
  }

  /**
   * Incremental catch-up comment fetch for a monitored Artwork / Screenshot / PublishedFile board.
   */
  public async fetchPublishedFileCommentsCatchup(
    ownerSteamId64: string,
    publishedFileId: string,
    lastSeenRawCommentId: string | null,
    maxCatchup: number = 200,
    includeRawCommentIds: string[] = []
  ): Promise<{ comments: DiscoveredComment[]; complete: boolean; pageCount: number; totalCount: number }> {
    const pendingSet = new Set(includeRawCommentIds.filter(Boolean));
    const collected: DiscoveredComment[] = [];
    const seenIds = new Set<string>();
    const pageSize = 50;
    const maxPages = Math.max(1, Math.ceil(maxCatchup / pageSize));
    let pageCount = 0;
    let complete = true;
    let cursorHit = false;
    let totalCount = 0;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const start = pageIdx * pageSize;
      const res = await this.fetchPublishedFileComments(ownerSteamId64, publishedFileId, { start, count: pageSize });
      if (!res.ok) {
        complete = false;
        if (pageIdx === 0) {
          throw new Error(`PUBLISHED_FILE_COMMENT_FETCH_FAILED: ${res.error || res.httpStatus}`);
        }
        break;
      }

      pageCount++;
      totalCount = res.totalCount;
      if (res.comments.length === 0) break;

      for (const item of res.comments) {
        if (!item.commentId || seenIds.has(item.commentId)) continue;
        if (lastSeenRawCommentId && item.commentId === lastSeenRawCommentId) {
          cursorHit = true;
          if (pendingSet.size === 0) break;
          continue;
        }

        const isPendingRecheck = pendingSet.has(item.commentId);
        if (cursorHit && !isPendingRecheck) continue;
        if (isPendingRecheck) pendingSet.delete(item.commentId);

        seenIds.add(item.commentId);
        collected.push({
          commentId: item.commentId,
          commenterName: item.commenterName,
          commenterProfileUrl: item.commenterProfileUrl,
          commenterSteamId: item.commenterSteamId,
          content: item.content,
          timestampStr: item.timestampStr
        });

        if (collected.length >= maxCatchup) {
          complete = false;
          break;
        }
      }

      if (collected.length >= maxCatchup) break;
      if (cursorHit && pendingSet.size === 0) break;
      if (!lastSeenRawCommentId && pageIdx === 0) break; // Initial baseline scan: newest 50 comments
      if (start + res.comments.length >= res.totalCount) break;
    }

    return { comments: collected, complete, pageCount, totalCount };
  }

  /**
   * Posts a comment directly to a Steam PublishedFile (Artwork / Screenshot / Workshop) over pure HTTP.
   */
  public async postPublishedFileComment(
    ownerSteamId64: string,
    publishedFileId: string,
    commentText: string,
    opts?: { extendedData?: string; feature2?: string }
  ): Promise<SteamTransportResult> {
    if (!STEAMID64_REGEX.test(ownerSteamId64) || !/^\d{6,15}$/.test(publishedFileId)) {
      return {
        httpStatus: 0,
        networkError: `INVALID_PUBLISHED_FILE_TARGET: owner="${ownerSteamId64}", fileId="${publishedFileId}"`,
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      };
    }

    let session = await this.ensureFreshCookies(false);
    if (!session || !session.steamLoginSecure || !session.sessionId) {
      return {
        httpStatus: 0,
        networkError: 'SESSIONID_NOT_FOUND',
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: false
      };
    }

    const url = `https://steamcommunity.com/comment/PublishedFile_Public/post/${ownerSteamId64}/${publishedFileId}/`;
    const referer = `https://steamcommunity.com/sharedfiles/filedetails/?id=${publishedFileId}`;

    const doPost = async (sess: StoredSteamSession): Promise<SteamTransportResult> => {
      const form = new URLSearchParams();
      form.append('comment', commentText);
      form.append('count', '10');
      form.append('sessionid', sess.sessionId);
      form.append('feature2', opts?.feature2 ?? '-1');
      if (opts?.extendedData) {
        form.append('extended_data', opts.extendedData);
      }

      const resp = await this.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: 'https://steamcommunity.com',
          Referer: referer
        },
        body: form.toString(),
        followRedirects: false
      });

      const responseHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(resp.headers)) {
        if (v !== undefined) {
          responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }

      let rawJson: any = null;
      try {
        rawJson = JSON.parse(resp.body);
      } catch {
        rawJson = { parseError: true, preview: resp.body.slice(0, 300) };
      }

      return {
        httpStatus: resp.statusCode,
        networkError: null,
        rawJson,
        rawResponseText: resp.body,
        sessionIdFound: true,
        responseHeaders,
        headerMode: 'steam_prototype',
        userAgent: DEFAULT_UA
      };
    };

    try {
      let result = await doPost(session);
      const isAuthFailure =
        result.httpStatus === 401 ||
        result.httpStatus === 302 ||
        (result.rawJson &&
          result.rawJson.success === false &&
          /must be logged in|登录|session/i.test(String(result.rawJson.error || '')));

      if (isAuthFailure && session.refreshToken && this.refreshCookiesFn) {
        const refreshed = await this.ensureFreshCookies(true);
        if (refreshed && refreshed.steamLoginSecure) {
          result = await doPost(refreshed);
        }
      }
      return result;
    } catch (err: any) {
      return {
        httpStatus: 0,
        networkError: err?.message || String(err),
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      };
    }
  }

  /**
   * Verifies that our posted comment appeared (or entered Steam moderation) on a PublishedFile board.
   */
  public async verifyCommentOnPublishedFile(
    ownerSteamId64: string,
    publishedFileId: string,
    opts: VerifyCommentOptions,
    count: number = 15
  ): Promise<{ result: PageVerificationResult; totalCount: number; commentsCount: number; error?: string }> {
    const res = await this.fetchPublishedFileComments(ownerSteamId64, publishedFileId, { start: 0, count });
    if (!res.ok) {
      return { result: 'VERIFY_FAILED', totalCount: 0, commentsCount: 0, error: res.error };
    }

    const cleanExpected = (opts.expectedText || '').trim().replace(/\s+/g, ' ');
    const targetCommentId = opts.parsedCommentId;
    const stored = this.authStore.load();
    const botUrl = opts.botProfileUrl || stored?.profileUrl || '';
    const botId = opts.botSteamId || stored?.steamId64 || undefined;

    for (const c of res.comments) {
      if (targetCommentId && c.commentId === targetCommentId) {
        const isMod =
          SteamModerationDetector.detect(c.content || '').isModerationPending ||
          SteamModerationDetector.detect(c.fullText || '').isModerationPending;
        if (isMod) {
          return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        if (SteamSendVerifier.isTextMatched(c.content || c.fullText || '', cleanExpected)) {
          return { result: 'FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
      }

      const isMod =
        SteamModerationDetector.detect(c.content || '').isModerationPending ||
        SteamModerationDetector.detect(c.fullText || '').isModerationPending;
      if (isMod) {
        const isAuthorMatched = SteamSendVerifier.isSameAuthor(c.commenterProfileUrl, c.rawMini, botUrl, botId);
        const isTimeMatched = SteamSendVerifier.isWithinTimeWindow(
          c.dataTimestamp,
          opts.postAttemptedAt,
          opts.windowSecondsBefore ?? 60,
          opts.windowSecondsAfter ?? 180
        );
        if (isAuthorMatched && isTimeMatched) {
          return { result: 'MODERATION_PENDING', totalCount: res.totalCount, commentsCount: res.comments.length };
        }
        continue;
      }

      if (!SteamSendVerifier.isTextMatched(c.content || '', cleanExpected)) continue;
      if (!SteamSendVerifier.isSameAuthor(c.commenterProfileUrl, c.rawMini, botUrl, botId)) continue;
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
      return { result: 'FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
    }

    if (res.comments.length === 0 && res.totalCount > 0) {
      return { result: 'VERIFY_FAILED', totalCount: res.totalCount, commentsCount: 0 };
    }
    return { result: 'NOT_FOUND', totalCount: res.totalCount, commentsCount: res.comments.length };
  }

  /**
   * Discovers candidate Steam PublishedFile IDs (Artworks / Screenshots) that a user with
   * restricted profile comments intentionally left in their latest self-authored comment(s),
   * profile summary, or custom info showcase.
   */
  public async fetchProfileRedirectCandidateFileIds(
    targetSteamId64: string,
    targetProfileUrl: string
  ): Promise<Array<{ fileId: string; source: 'self_comment' | 'profile_summary' | 'profile_showcase' }>> {
    const candidates: Array<{ fileId: string; source: 'self_comment' | 'profile_summary' | 'profile_showcase' }> = [];
    const seen = new Set<string>();
    const add = (id: string, source: 'self_comment' | 'profile_summary' | 'profile_showcase') => {
      if (id && !seen.has(id)) {
        seen.add(id);
        candidates.push({ fileId: id, source });
      }
    };

    // Priority 1: Target's latest self-authored comments via `/comment/Profile/render/`
    try {
      const renderRes = await this.fetchProfileComments(targetSteamId64, { start: 0, count: 10 });
      if (renderRes.ok && renderRes.comments.length > 0) {
        const selfComments = renderRes.comments.filter((c) => c.commenterSteamId === targetSteamId64).slice(0, 3);
        for (const c of selfComments) {
          for (const id of SteamHttpClient.extractSharedFileIdsFromText(`${c.content}\n${c.fullText}\n${c.rawHtml || ''}`)) {
            add(id, 'self_comment');
          }
        }
      }
    } catch {}

    if (candidates.length > 0) {
      return candidates;
    }

    // Priority 2: Target's profile HTML (self-authored comments in DOM, summary bio, custom info showcases)
    try {
      const profileUrl = targetProfileUrl || `https://steamcommunity.com/profiles/${targetSteamId64}/`;
      const resp = await this.request(profileUrl, {
        method: 'GET',
        headers: { Accept: 'text/html' },
        timeoutMs: Math.min(this.timeoutMs, 15000)
      });
      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        const doc = parseHtml(resp.body);

        // Check self-authored comments inside profile HTML
        const domComments = parseSteamCommentsHtml(resp.body);
        const selfDom = domComments.filter((c) => c.commenterSteamId === targetSteamId64).slice(0, 3);
        for (const c of selfDom) {
          for (const id of SteamHttpClient.extractSharedFileIdsFromText(`${c.content}\n${c.fullText}`)) {
            add(id, 'self_comment');
          }
        }
        // Also inspect raw anchor hrefs inside self-comment elements
        for (const el of doc.querySelectorAll('.commentthread_comment').slice(0, 8)) {
          const authorLink = el.querySelector('.commentthread_author_link, .author a');
          const href = authorLink?.getAttribute('href') || '';
          const rawMini = authorLink?.getAttribute('data-miniprofile') || '';
          let cSid = '';
          const pm = href.match(/\/profiles\/(\d{17})/);
          if (pm) cSid = pm[1];
          else if (/^\d{1,10}$/.test(rawMini)) {
            try { cSid = (76561197960265728n + BigInt(rawMini)).toString(); } catch {}
          }
          if (cSid === targetSteamId64) {
            for (const id of SteamHttpClient.extractSharedFileIdsFromText(el.innerHTML || '')) {
              add(id, 'self_comment');
            }
          }
        }

        // Check profile summary / bio
        const summaryHtml =
          (doc.querySelector('.profile_summary')?.innerHTML || '') +
          '\n' +
          (doc.querySelector('.profile_summary_footer')?.innerHTML || '');
        for (const id of SteamHttpClient.extractSharedFileIdsFromText(summaryHtml)) {
          add(id, 'profile_summary');
        }

        // Check custom info box / showcase text with explicit comment-redirect hints
        for (const box of doc.querySelectorAll('.profile_customization_block, .showcase_notes')) {
          const boxText = box.text || '';
          if (/留言|评论|互评|wall|comment|sign|这里|移步|戳/i.test(boxText)) {
            for (const id of SteamHttpClient.extractSharedFileIdsFromText(box.innerHTML || '')) {
              add(id, 'profile_showcase');
            }
          }
        }
      }
    } catch {}

    return candidates;
  }
}

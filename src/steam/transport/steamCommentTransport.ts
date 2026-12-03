import { Logger } from '../../utils/logger';

export interface SteamTransportResult {
  httpStatus: number;
  rawJson: any | null;
  rawResponseText: string;
  networkError: string | null;
  sessionIdFound: boolean;
  responseHeaders?: Record<string, string>;
  headerMode?: 'steam_prototype' | 'minimal_fetch';
  userAgent?: string;
}

export interface TransportDiagnosticSnapshot {
  recordedAt: string;
  endpoint: string;
  targetSteamId64: string;
  headerMode: 'steam_prototype' | 'minimal_fetch';
  httpStatus: number;
  sessionIdFound: boolean;
  networkError: string | null;
  responseHeaders?: Record<string, string>;
  responsePreview: string;
  userAgent?: string;
  isProxyIntercepted406: boolean;
}

export interface PostCommentOptions {
  targetSteamId64: string;
  commentText: string;
  count?: number;
  targetProfileUrl?: string;
  timeoutMs?: number;
  headerMode?: 'steam_prototype' | 'minimal_fetch';
}

export class SteamCommentTransport {
  private lastTransportDiagnostic: TransportDiagnosticSnapshot | null = null;

  constructor(private logger: Logger) {}

  public getLastTransportDiagnostic(): TransportDiagnosticSnapshot | null {
    return this.lastTransportDiagnostic;
  }

  /**
   * Detects when HTTP 406 was explicitly returned by a local/cloud reverse proxy
   * (e.g. WattToolkit Kestrel returning "Unknown Client") rather than Steam's nginx server.
   */
  public static isProxyIntercepted406(result: SteamTransportResult | null | undefined): boolean {
    if (!result || result.httpStatus !== 406) return false;
    const serverHeader = String(result.responseHeaders?.server || '').toLowerCase();
    const preview = String(result.rawResponseText || result.rawJson?.preview || '').toLowerCase();
    const isKestrelOrProxyServer =
      serverHeader.includes('kestrel') ||
      (serverHeader.includes('watttoolkit') && !serverHeader.includes('nginx'));
    const isUnknownClientBody = preview.includes('unknown client');
    return isKestrelOrProxyServer || isUnknownClientBody;
  }

  /**
   * Dispatches the authenticated Steam Comment HTTP POST inside the page context.
   * Leverages the page's authenticated WebSession and cookies (steamLoginSecure, sessionid).
   */
  public async postComment(page: any, options: PostCommentOptions): Promise<SteamTransportResult> {
    const {
      targetSteamId64,
      commentText,
      count = 6,
      targetProfileUrl,
      headerMode = 'steam_prototype'
    } = options;

    // Strict Final Security Gate: targetSteamId64 must be a 17-digit numeric SteamID64
    const validTargetId = targetSteamId64 ? String(targetSteamId64).trim() : '';
    if (!validTargetId || !/^\d{17}$/.test(validTargetId)) {
      this.logger.error('SEND_TRANSPORT_INVALID_STEAMID', {
        targetSteamId64,
        targetProfileUrl,
        reason: 'targetSteamId64 must be a valid 17-digit numeric SteamID64'
      });
      return {
        httpStatus: 0,
        networkError: 'INVALID_STEAMID64: targetSteamId64 must match /^\\d{17}$/',
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true,
        headerMode
      };
    }

    const endpoint = `/comment/Profile/post/${validTargetId}/-1/`;
    const timeoutMs = Math.max(5000, options.timeoutMs ?? 20000);

    this.logger.info('SEND_TRANSPORT_POST', {
      endpoint,
      targetSteamId64: validTargetId,
      targetProfileUrl,
      headerMode,
      textLength: commentText.length,
      textPreview: commentText.substring(0, 30)
    });

    let outerTimer: NodeJS.Timeout | null = null;
    try {
      const evalPromise = page.evaluate(
        async ({
          targetId,
          text,
          commentCount,
          fetchTimeoutMs,
          reqHeaderMode
        }: {
          targetId: string;
          text: string;
          commentCount: number;
          fetchTimeoutMs: number;
          reqHeaderMode: 'steam_prototype' | 'minimal_fetch';
        }) => {
          if (!targetId || !/^\d{17}$/.test(String(targetId).trim())) {
            return {
              httpStatus: 0,
              networkError: 'INVALID_STEAMID64: targetSteamId64 must match /^\\d{17}$/',
              rawJson: null,
              rawResponseText: '',
              sessionIdFound: true
            };
          }

          let sessionId = (window as any).g_sessionID;
          if (!sessionId) {
            const m = document.cookie.match(/sessionid=([^;]+)/);
            if (m) sessionId = decodeURIComponent(m[1].trim());
          }

          if (!sessionId) {
            return {
              httpStatus: 0,
              networkError: 'SESSIONID_NOT_FOUND',
              rawJson: null,
              rawResponseText: '',
              sessionIdFound: false
            };
          }

          const targetUrl = `/comment/Profile/post/${targetId}/-1/`;
          const body = new URLSearchParams();
          body.append('comment', text);
          body.append('count', String(commentCount));
          body.append('sessionid', sessionId);

          // Mirror Steam's native CCommentThread.ParametersWithDefaults() fields when present
          let appendedFeature2 = false;
          try {
            const threads = (window as any).g_rgCommentThreads;
            const thread =
              (threads && (threads[`Profile_${targetId}`] || Object.values(threads).find((t: any) => t && t.m_rgCommentData && String(t.m_rgCommentData.owner) === targetId))) ||
              null;
            const cData = thread && thread.m_rgCommentData ? thread.m_rgCommentData : null;
            if (cData) {
              if (cData.extended_data !== undefined && cData.extended_data !== null && cData.extended_data !== '') {
                body.append('extended_data', typeof cData.extended_data === 'string' ? cData.extended_data : JSON.stringify(cData.extended_data));
              }
              if (cData.feature2 !== undefined && cData.feature2 !== null) {
                body.append('feature2', String(cData.feature2));
                appendedFeature2 = true;
              }
              if (cData.oldestfirst) body.append('oldestfirst', 'true');
              if (cData.newestfirstpagination) body.append('newestfirstpagination', 'true');
              if (cData.lastvisit) body.append('lastvisit', String(cData.lastvisit));
            }
            if (thread && thread.m_bIncludeRaw) {
              body.append('include_raw', 'true');
            }
          } catch {}
          if (!appendedFeature2) {
            body.append('feature2', '-1');
          }

          const reqHeaders: Record<string, string> =
            reqHeaderMode === 'minimal_fetch'
              ? {
                  'Accept': '*/*',
                  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
                }
              : {
                  'Accept': 'text/javascript, text/html, application/xml, text/xml, */*',
                  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                  'X-Requested-With': 'XMLHttpRequest',
                  'X-Prototype-Version': '1.7'
                };

          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = controller
            ? setTimeout(() => {
                try { controller.abort(); } catch {}
              }, fetchTimeoutMs)
            : null;

          try {
            const res = await fetch(targetUrl, {
              method: 'POST',
              credentials: 'same-origin',
              headers: reqHeaders,
              body: body.toString(),
              signal: controller ? controller.signal : undefined
            });

            const httpStatus = res.status;
            const safeHeaders: Record<string, string> = {};
            try {
              if (res.headers && typeof res.headers.get === 'function') {
                for (const hName of ['server', 'content-type', 'via', 'x-cache', 'cf-ray', 'alt-svc', 'location']) {
                  const val = res.headers.get(hName);
                  if (val) safeHeaders[hName] = val;
                }
              }
            } catch {}

            const resText = await res.text();
            let rawJson: any = null;
            try {
              rawJson = JSON.parse(resText);
            } catch {
              rawJson = { parseError: true, preview: resText.substring(0, 300) };
            }

            return {
              httpStatus,
              networkError: null,
              rawJson,
              rawResponseText: resText,
              sessionIdFound: true,
              responseHeaders: safeHeaders,
              userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
            };
          } catch (err: any) {
            const errName = err && err.name ? String(err.name) : '';
            const msg = errName === 'AbortError'
              ? `POST_TIMEOUT: Steam comment POST aborted after ${fetchTimeoutMs}ms`
              : (err && err.message ? err.message : String(err));
            return {
              httpStatus: 0,
              networkError: msg,
              rawJson: null,
              rawResponseText: '',
              sessionIdFound: true,
              userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
            };
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        { targetId: targetSteamId64, text: commentText, commentCount: count, fetchTimeoutMs: timeoutMs, reqHeaderMode: headerMode }
      );

      const outerTimeoutPromise = new Promise<never>((_, reject) => {
        outerTimer = setTimeout(() => {
          reject(new Error(`EVALUATE_TIMEOUT: page.evaluate exceeded ${timeoutMs + 5000}ms`));
        }, timeoutMs + 5000);
      });

      // Prevent UnhandledPromiseRejection if outerTimeoutPromise settles before evalPromise
      evalPromise.catch(() => {});
      const evalResult = await Promise.race([evalPromise, outerTimeoutPromise]);

      // Masked diagnostic log (Never log sessionid or credentials)
      const hasSessionId = evalResult.sessionIdFound ?? (evalResult.networkError !== 'SESSIONID_NOT_FOUND');
      const finalResult: SteamTransportResult = {
        httpStatus: evalResult.httpStatus,
        networkError: evalResult.networkError || null,
        rawJson: evalResult.rawJson,
        rawResponseText: evalResult.rawResponseText || '',
        sessionIdFound: hasSessionId,
        responseHeaders: evalResult.responseHeaders,
        headerMode,
        userAgent: evalResult.userAgent || undefined
      };

      const proxy406 = SteamCommentTransport.isProxyIntercepted406(finalResult);
      this.lastTransportDiagnostic = {
        recordedAt: new Date().toISOString(),
        endpoint,
        targetSteamId64,
        headerMode,
        httpStatus: evalResult.httpStatus,
        sessionIdFound: hasSessionId,
        networkError: evalResult.networkError || null,
        responseHeaders: evalResult.responseHeaders || undefined,
        responsePreview: evalResult.rawResponseText ? evalResult.rawResponseText.substring(0, 200) : '',
        userAgent: evalResult.userAgent || undefined,
        isProxyIntercepted406: proxy406
      };

      this.logger.info('SEND_TRANSPORT_DIAGNOSTIC', {
        endpoint,
        targetSteamId64,
        headerMode,
        httpStatus: evalResult.httpStatus,
        sessionIdFound: hasSessionId,
        networkError: evalResult.networkError,
        responseHeaders: evalResult.responseHeaders || undefined,
        isProxyIntercepted406: proxy406 || undefined,
        responsePreview: evalResult.rawResponseText ? evalResult.rawResponseText.substring(0, 200) : ''
      });

      return finalResult;
    } catch (err: any) {
      const errMsg = err.message || String(err);
      this.logger.error('SEND_TRANSPORT_ERROR', {
        targetSteamId64,
        error: errMsg
      });
      // Do NOT set sessionIdFound=false on evaluate timeout/browser crash, otherwise
      // SteamSendErrorClassifier falsely classifies transient timeouts as POTENTIAL_SESSION_INVALID!
      return {
        httpStatus: 0,
        networkError: errMsg,
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: true
      };
    } finally {
      if (outerTimer) clearTimeout(outerTimer);
    }
  }
}

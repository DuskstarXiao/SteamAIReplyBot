import { Logger } from '../../utils/logger';

export interface SteamTransportResult {
  httpStatus: number;
  rawJson: any | null;
  rawResponseText: string;
  networkError: string | null;
  sessionIdFound: boolean;
}

export interface PostCommentOptions {
  targetSteamId64: string;
  commentText: string;
  count?: number;
  targetProfileUrl?: string;
  timeoutMs?: number;
}

export class SteamCommentTransport {
  constructor(private logger: Logger) {}

  /**
   * Dispatches the authenticated Steam Comment HTTP POST inside the page context.
   * Leverages the page's authenticated WebSession and cookies (steamLoginSecure, sessionid).
   */
  public async postComment(page: any, options: PostCommentOptions): Promise<SteamTransportResult> {
    const { targetSteamId64, commentText, count = 6, targetProfileUrl } = options;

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
        sessionIdFound: true
      };
    }

    const endpoint = `/comment/Profile/post/${validTargetId}/-1/`;
    const timeoutMs = Math.max(5000, options.timeoutMs ?? 20000);

    this.logger.info('SEND_TRANSPORT_POST', {
      endpoint,
      targetSteamId64: validTargetId,
      targetProfileUrl,
      textLength: commentText.length,
      textPreview: commentText.substring(0, 30)
    });

    let outerTimer: NodeJS.Timeout | null = null;
    try {
      const evalPromise = page.evaluate(
        async ({ targetId, text, commentCount, fetchTimeoutMs }: { targetId: string; text: string; commentCount: number; fetchTimeoutMs: number }) => {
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

          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = controller
            ? setTimeout(() => {
                try { controller.abort(); } catch {}
              }, fetchTimeoutMs)
            : null;

          try {
            const res = await fetch(targetUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest'
              },
              body: body.toString(),
              signal: controller ? controller.signal : undefined
            });

            const httpStatus = res.status;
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
              sessionIdFound: true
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
              sessionIdFound: true
            };
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        { targetId: targetSteamId64, text: commentText, commentCount: count, fetchTimeoutMs: timeoutMs }
      );

      const outerTimeoutPromise = new Promise<never>((_, reject) => {
        outerTimer = setTimeout(() => {
          reject(new Error(`EVALUATE_TIMEOUT: page.evaluate exceeded ${timeoutMs + 5000}ms`));
        }, timeoutMs + 5000);
      });

      const evalResult = await Promise.race([evalPromise, outerTimeoutPromise]);

      // Masked diagnostic log (Never log sessionid or credentials)
      const hasSessionId = evalResult.sessionIdFound ?? (evalResult.networkError !== 'SESSIONID_NOT_FOUND');
      this.logger.info('SEND_TRANSPORT_DIAGNOSTIC', {
        endpoint,
        targetSteamId64,
        httpStatus: evalResult.httpStatus,
        sessionIdFound: hasSessionId,
        networkError: evalResult.networkError,
        responsePreview: evalResult.rawResponseText ? evalResult.rawResponseText.substring(0, 200) : ''
      });

      return {
        httpStatus: evalResult.httpStatus,
        networkError: evalResult.networkError || null,
        rawJson: evalResult.rawJson,
        rawResponseText: evalResult.rawResponseText || '',
        sessionIdFound: hasSessionId
      };
    } catch (err: any) {
      const errMsg = err.message || String(err);
      this.logger.error('SEND_TRANSPORT_ERROR', {
        targetSteamId64,
        error: errMsg
      });
      return {
        httpStatus: 0,
        networkError: errMsg,
        rawJson: null,
        rawResponseText: '',
        sessionIdFound: false
      };
    } finally {
      if (outerTimer) clearTimeout(outerTimer);
    }
  }
}

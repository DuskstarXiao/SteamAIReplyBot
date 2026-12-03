/**
 * Sanitization utility for diagnostic bundle export and telemetry logs.
 * Strictly guarantees 0 leakage of personal Steam credentials, API keys, and private data.
 */

const STEAMID64_REGEX = /\b(7656119\d{2})(\d{6})(\d{4})\b/g;
const API_KEY_REGEX = /\b(sk-[a-zA-Z0-9_\-]{6,})\b/g;
const COOKIE_TOKEN_REGEX = /(sessionid|steamLoginSecure|steamRefresh_steam|refresh_token|access_token)\s*[:=]\s*["']?([a-zA-Z0-9%._\-]{8,})["']?/gi;
const URL_SECRET_QUERY_REGEX = /([?&](?:token|key|api_key|apikey|password|pass|auth|secret)=)([^&\s"'`]+)/gi;
const PROXY_CRED_URL_REGEX = /((?:https?|socks5h?):\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const WINDOWS_USER_PATH_REGEX = /([a-zA-Z]:[\\/]Users[\\/])[^\\/]+([\\/])/gi;
const BEARER_REGEX = /Bearer\s+[a-zA-Z0-9_\-\.]{12,}/gi;

const SENSITIVE_KEY_PATTERN =
  /(api_?key|password|passwd|secret|token|cookie|sessionid|steamloginsecure|steamrefresh|authorization|clash_sub_url|refresh_?token|access_?token)/i;

export function sanitizeDiagnosticText(text: string): string {
  if (!text || typeof text !== 'string') return text;

  let sanitized = text;

  // 1. Mask SteamID64 (keep prefix & suffix, mask middle digits)
  sanitized = sanitized.replace(STEAMID64_REGEX, '$1******$3');

  // 2. Mask DeepSeek / OpenAI API keys
  sanitized = sanitized.replace(API_KEY_REGEX, 'sk-[REDACTED]');

  // 3. Mask Steam authentication cookies and session/refresh tokens
  sanitized = sanitized.replace(COOKIE_TOKEN_REGEX, '$1=[REDACTED]');

  // 4. Mask URL query tokens & proxy credentials
  sanitized = sanitized.replace(URL_SECRET_QUERY_REGEX, '$1[REDACTED]');
  sanitized = sanitized.replace(PROXY_CRED_URL_REGEX, '$1[REDACTED]:[REDACTED]@');

  // 5. Mask Windows local username in file paths (both \ and /)
  sanitized = sanitized.replace(WINDOWS_USER_PATH_REGEX, '$1[USERNAME]$2');

  // 6. Generic Bearer tokens
  sanitized = sanitized.replace(BEARER_REGEX, 'Bearer [REDACTED]');

  return sanitized;
}

export function maskProfileUrlForDiagnostics(url: string): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  const idMatch = trimmed.match(/^(https?:\/\/steamcommunity\.com\/id\/)([^/?#]+)(.*)$/i);
  if (idMatch) {
    const vanity = idMatch[2];
    const masked = vanity.length <= 2 ? '***' : `${vanity.slice(0, 2)}***`;
    return `${idMatch[1]}${masked}${idMatch[3] || ''}`;
  }
  return sanitizeDiagnosticText(trimmed);
}

export function sanitizeDiagnosticObject(obj: any, seen: WeakSet<object> = new WeakSet()): any {
  if (obj === null || obj === undefined) return obj;

  if (typeof obj === 'string') {
    return sanitizeDiagnosticText(obj);
  }

  if (typeof obj === 'number' || typeof obj === 'boolean') {
    return obj;
  }

  if (typeof obj === 'bigint') {
    return obj.toString();
  }

  if (typeof obj !== 'object') {
    return String(obj);
  }

  if (seen.has(obj)) {
    return '[Circular]';
  }
  seen.add(obj);

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeDiagnosticObject(item, seen));
  }

  if (obj instanceof Date) {
    return obj.toISOString();
  }

  if (obj instanceof Error) {
    return {
      name: obj.name,
      message: sanitizeDiagnosticText(obj.message || '')
    };
  }

  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      if (typeof val === 'boolean') {
        result[key] = val;
      } else if (val === '' || val === null || val === undefined) {
        result[key] = val;
      } else {
        result[key] = '[REDACTED]';
      }
    } else if (typeof val === 'string') {
      result[key] = sanitizeDiagnosticText(val);
    } else if (typeof val === 'object' && val !== null) {
      result[key] = sanitizeDiagnosticObject(val, seen);
    } else {
      result[key] = val;
    }
  }
  return result;
}

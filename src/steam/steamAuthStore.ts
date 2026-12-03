import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDataDir } from '../utils/paths';

export interface StoredSteamSession {
  steamId64: string;
  accountName: string;
  profileUrl: string;
  refreshToken: string;
  sessionId: string;
  steamLoginSecure: string;
  extraCookies?: Record<string, string>;
  webCookiesUpdatedAt: string;
  refreshTokenUpdatedAt: string;
  authMethod: 'qr_steam_session' | 'imported_cookies';
}

export interface ParsedSteamWebCookies {
  sessionId: string;
  steamLoginSecure: string;
  extraCookies: Record<string, string>;
}

/**
 * Decodes the JWT `exp` (Unix seconds) from a Steam `steamLoginSecure` cookie (`steamid%7C%7Cjwt`)
 * or raw Steam `refreshToken` / `accessToken` JWT. Returns null if unparseable.
 */
export function decodeSteamJwtExp(tokenOrCookie: string): number | null {
  if (!tokenOrCookie || typeof tokenOrCookie !== 'string') return null;
  try {
    let raw = tokenOrCookie.trim();
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    const jwt = raw.includes('||') ? raw.split('||')[1] : raw;
    const parts = jwt.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractSteamIdFromLoginCookie(steamLoginSecure: string): string | null {
  if (!steamLoginSecure) return null;
  try {
    let raw = steamLoginSecure.trim();
    try {
      raw = decodeURIComponent(raw);
    } catch {}
    const m = raw.match(/^(\d{17})\|\|/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function parseSteamWebCookies(cookieStrings: string[]): ParsedSteamWebCookies {
  let sessionId = '';
  let steamLoginSecure = '';
  const extraCookies: Record<string, string> = {};

  for (const raw of cookieStrings || []) {
    if (!raw || typeof raw !== 'string') continue;
    const firstPart = raw.split(';')[0].trim();
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (!name || !value) continue;

    if (name === 'sessionid') {
      sessionId = value;
    } else if (name === 'steamLoginSecure') {
      steamLoginSecure = value;
    } else {
      extraCookies[name] = value;
    }
  }

  if (!sessionId) {
    // Steam accepts any 24-hex client-generated sessionid paired with a valid steamLoginSecure cookie
    sessionId = crypto.randomBytes(12).toString('hex');
  }

  return { sessionId, steamLoginSecure, extraCookies };
}

/**
 * Encrypted local store for Steam `refreshToken` (200-day lifetime) and Web Session Cookies.
 * Uses AES-256-GCM authenticated encryption with a local per-install random key + machine binding.
 */
export class SteamAuthStore {
  private readonly storePath: string;
  private readonly keyPath: string;
  private cached: StoredSteamSession | null = null;
  private loaded: boolean = false;

  constructor(customDataDir?: string) {
    const dir = customDataDir ? path.resolve(customDataDir) : getDataDir();
    this.storePath = path.join(dir, 'steam-session.enc.json');
    this.keyPath = path.join(dir, '.session.key');
  }

  private getOrCreateKey(): Buffer {
    const dir = path.dirname(this.keyPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    let rawKey: Buffer;
    if (fs.existsSync(this.keyPath)) {
      rawKey = Buffer.from(fs.readFileSync(this.keyPath, 'utf8').trim(), 'hex');
      if (rawKey.length !== 32) {
        rawKey = crypto.randomBytes(32);
        fs.writeFileSync(this.keyPath, rawKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
      }
    } else {
      rawKey = crypto.randomBytes(32);
      fs.writeFileSync(this.keyPath, rawKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    }
    const salt = `SteamAIReplyBot:v2:${os.hostname()}:${path.dirname(this.storePath).toLowerCase()}`;
    return crypto.createHash('sha256').update(rawKey).update(salt).digest();
  }

  public load(): StoredSteamSession | null {
    if (this.loaded) {
      return this.cached ? { ...this.cached } : null;
    }
    this.loaded = true;
    if (!fs.existsSync(this.storePath)) {
      this.cached = null;
      return null;
    }
    try {
      const envelope = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (!envelope || envelope.v !== 2 || !envelope.iv || !envelope.tag || !envelope.data) {
        this.cached = null;
        return null;
      }
      const key = this.getOrCreateKey();
      const iv = Buffer.from(envelope.iv, 'base64');
      const tag = Buffer.from(envelope.tag, 'base64');
      const ciphertext = Buffer.from(envelope.data, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plaintext) as StoredSteamSession;
      if (!parsed || !parsed.steamId64 || (!parsed.refreshToken && !parsed.steamLoginSecure)) {
        this.cached = null;
        return null;
      }
      this.cached = parsed;
      return { ...parsed };
    } catch {
      this.cached = null;
      return null;
    }
  }

  public save(session: StoredSteamSession): void {
    const dir = path.dirname(this.storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const key = this.getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(session), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope = {
      v: 2,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
      updatedAt: new Date().toISOString()
    };

    const tmpPath = `${this.storePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.storePath);

    this.cached = { ...session };
    this.loaded = true;
  }

  public clear(): void {
    this.cached = null;
    this.loaded = true;
    try {
      if (fs.existsSync(this.storePath)) {
        fs.unlinkSync(this.storePath);
      }
    } catch {}
  }

  public hasSession(): boolean {
    const s = this.load();
    return Boolean(s && s.steamId64 && (s.refreshToken || s.steamLoginSecure));
  }

  public isWebCookieExpiringSoon(marginSeconds: number = 3600): boolean {
    const s = this.load();
    if (!s || !s.steamLoginSecure) return true;
    const exp = decodeSteamJwtExp(s.steamLoginSecure);
    if (!exp) return false; // Non-JWT / legacy format
    const nowSec = Math.floor(Date.now() / 1000);
    return exp - nowSec <= marginSeconds;
  }

  public getTokenStatus(): {
    hasSession: boolean;
    steamId64: string | null;
    accountName: string | null;
    profileUrl: string | null;
    hasRefreshToken: boolean;
    refreshTokenExpiresAt: string | null;
    webCookieExpiresAt: string | null;
    authMethod: string | null;
  } {
    const s = this.load();
    if (!s) {
      return {
        hasSession: false,
        steamId64: null,
        accountName: null,
        profileUrl: null,
        hasRefreshToken: false,
        refreshTokenExpiresAt: null,
        webCookieExpiresAt: null,
        authMethod: null
      };
    }
    const refreshExp = s.refreshToken ? decodeSteamJwtExp(s.refreshToken) : null;
    const webExp = s.steamLoginSecure ? decodeSteamJwtExp(s.steamLoginSecure) : null;
    return {
      hasSession: true,
      steamId64: s.steamId64,
      accountName: s.accountName || null,
      profileUrl: s.profileUrl || `https://steamcommunity.com/profiles/${s.steamId64}/`,
      hasRefreshToken: Boolean(s.refreshToken),
      refreshTokenExpiresAt: refreshExp ? new Date(refreshExp * 1000).toISOString() : null,
      webCookieExpiresAt: webExp ? new Date(webExp * 1000).toISOString() : null,
      authMethod: s.authMethod
    };
  }
}

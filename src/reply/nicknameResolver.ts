import {
  NicknameMemoryRepository,
  isManualNicknameSource,
  isWallInferredSource
} from '../db/repositories/nicknameMemory';

export interface NicknameResolveOptions {
  steamId?: string;
  originalName?: string;
}

export interface ResolvedNicknameMeta {
  nickname: string | null;
  source: 'manual' | 'wall_inferred' | 'local_rule' | 'none';
  confidence: number;
}

/**
 * NicknameResolver: Resolves safe, natural nicknames with clear priority:
 *  1. Manual user override (`manual` / `user` / `user_override`) — always honored.
 *  2. Accepted profile-wall inferred nickname (`wall_inferred` / `wall_inferred_confirmed`) — always honored.
 *  3. Cached `local_rule` entry (invalidated automatically when Steam display name changes).
 *  4. Conservative local extraction from current Steam display name (0 AI calls, returns null when uncertain).
 */
export class NicknameResolver {
  constructor(private memoryRepo?: NicknameMemoryRepository) {}

  public resolveSafe(steamId?: string, originalName?: string): string | null {
    try {
      return this.resolve(steamId, originalName);
    } catch {
      return null;
    }
  }

  public getStoredSource(steamId?: string): 'manual' | 'wall_inferred' | 'local_rule' | 'none' {
    if (!steamId || !this.memoryRepo) return 'none';
    try {
      const memory = this.memoryRepo.findBySteamId(steamId);
      if (!memory || !memory.preferred_name || !memory.preferred_name.trim()) return 'none';
      if (isManualNicknameSource(memory.source)) return 'manual';
      if (isWallInferredSource(memory.source) && memory.inferred_status === 'accepted') return 'wall_inferred';
      if (memory.source === 'local_rule') return 'local_rule';
    } catch {}
    return 'none';
  }

  public resolveWithMeta(steamId?: string, originalName?: string): ResolvedNicknameMeta {
    try {
      if (steamId && this.memoryRepo) {
        const memory = this.memoryRepo.findBySteamId(steamId);
        if (memory && memory.preferred_name && memory.preferred_name.trim()) {
          if (isManualNicknameSource(memory.source)) {
            return { nickname: memory.preferred_name.trim(), source: 'manual', confidence: 1.0 };
          }
          if (isWallInferredSource(memory.source) && memory.inferred_status === 'accepted') {
            return {
              nickname: memory.preferred_name.trim(),
              source: 'wall_inferred',
              confidence: memory.inferred_confidence ?? memory.confidence ?? 0.85
            };
          }
          if (originalName && memory.original_name === originalName && memory.source === 'local_rule') {
            return {
              nickname: memory.preferred_name.trim(),
              source: 'local_rule',
              confidence: memory.confidence ?? 0.9
            };
          }
        }
      }

      const resolved = this.resolveFromDisplayName(steamId, originalName);
      if (resolved) {
        return { nickname: resolved, source: 'local_rule', confidence: 0.9 };
      }
      return { nickname: null, source: 'none', confidence: 0 };
    } catch {
      return { nickname: null, source: 'none', confidence: 0 };
    }
  }

  public resolve(steamId?: string, originalName?: string): string | null {
    // 1. Check local memory first if steamId is provided (works even if originalName is absent when manual/wall-inferred)
    if (steamId && this.memoryRepo) {
      try {
        const memory = this.memoryRepo.findBySteamId(steamId);
        if (memory && memory.preferred_name && memory.preferred_name.trim()) {
          if (isManualNicknameSource(memory.source)) {
            return memory.preferred_name.trim();
          }
          if (isWallInferredSource(memory.source) && memory.inferred_status === 'accepted') {
            return memory.preferred_name.trim();
          }
          if (originalName && memory.original_name === originalName && memory.source === 'local_rule') {
            return memory.preferred_name.trim();
          }
        }
      } catch {
        // Silently ignore db lookup failure
      }
    }

    return this.resolveFromDisplayName(steamId, originalName);
  }

  private resolveFromDisplayName(steamId?: string, originalName?: string): string | null {
    if (!originalName || typeof originalName !== 'string') {
      return null;
    }

    // 2. Pre-clean & sanitize raw nickname
    const cleaned = this.sanitize(originalName);
    if (!cleaned) {
      return null;
    }

    // 3. Safety validation: reject ads, urls, pure numbers, pure symbols, garbled text
    if (!this.isSafeName(cleaned, originalName)) {
      return null;
    }

    // 4. Resolve via conservative local rule heuristics
    const resolved = this.extractNaturalNickname(cleaned);
    if (!resolved) {
      return null;
    }

    // 5. Store safe result in memory for future fast lookup (save() preserves manual & accepted wall-inferred entries)
    if (steamId && this.memoryRepo) {
      try {
        this.memoryRepo.save({
          steamId,
          originalName,
          preferredName: resolved,
          source: 'local_rule',
          confidence: 0.9
        });
      } catch {
        // Silently ignore save failure
      }
    }

    return resolved;
  }

  /**
   * Iteratively strips nested paired brackets and outer decorative symbols until stable.
   */
  private sanitize(name: string): string {
    let s = name.trim();
    const bracketPairs: [string, string][] = [
      ['【', '】'],
      ['[', ']'],
      ['(', ')'],
      ['（', '）'],
      ['『', '』'],
      ['「', '」'],
      ['《', '》'],
      ['{', '}'],
      ['<', '>']
    ];

    for (let iter = 0; iter < 4; iter++) {
      const prev = s;
      for (const [open, close] of bracketPairs) {
        if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
          s = s.slice(open.length, s.length - close.length).trim();
        }
      }
      s = s.replace(/^[\s★☆✦✧✿❀🐾~～\-=_+`·•|/\\^]+/g, '');
      s = s.replace(/[\s★☆✦✧✿❀🐾~～\-=_+`·•|/\\^]+$/g, '');
      s = s.trim();
      if (s === prev) break;
    }

    return s;
  }

  private isSafeName(cleaned: string, original: string): boolean {
    if (!cleaned || cleaned.length === 0 || cleaned.length > 20) {
      return false;
    }

    const hasValidLetters = /[\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FFa-zA-Z]/.test(cleaned);
    if (!hasValidLetters) {
      return false;
    }

    if (/^\d+$/.test(cleaned)) {
      return false;
    }

    // Exclude URLs, domains, or explicit ad/contact indicators without over-blocking names containing "淘" or "v"
    const adPattern = /(https?:\/\/|\.(?:com|cn|net|org|tv|top|xyz|vip|ru|gg)\b|t\.me\/|微信|加\s*[vV微qQ]|(?:^|[\s\W])(?:vx|v|qq)[:：]\s*[a-z0-9_-]{3,}|淘宝|微商|代练|外挂|辅助)/i;
    if (adPattern.test(cleaned) || adPattern.test(original)) {
      return false;
    }

    if (/\ufffd|[\u0000-\u001f]/.test(cleaned) || /\ufffd|[\u0000-\u001f]/.test(original)) {
      return false;
    }

    const validCharsCount = (original.match(/[\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FFa-zA-Z0-9]/g) || []).length;
    if (validCharsCount / original.length < 0.5 && original.length > 5) {
      return false;
    }

    return true;
  }

  private extractNaturalNickname(name: string): string | null {
    // 1. Starts with "小" or "阿" + 1~2 CJK characters (e.g. "小鱼", "阿伟", "小叮当")
    if (/^[小阿][\u4E00-\u9FA5]{1,2}$/.test(name)) {
      return name;
    }

    // 2. Explicit friendly suffix titles (e.g. "樱花酱", "惠子", "风君", "王老师", "白猫")
    if (/^([\u4E00-\u9FA5]{1,3})(酱|子|君|老师|喵|猫|哥|姐)$/.test(name)) {
      return name;
    }

    // 3. Clean Latin / English / Romaji single-word names (e.g. "Miku", "Alice", "Kuro")
    if (/^[A-Za-z][a-z0-9]{1,10}$/i.test(name)) {
      if (/^[a-f0-9]{6,}$/i.test(name) || /^user\d+/i.test(name)) {
        return null;
      }
      return name;
    }

    // 4. Japanese Hiragana / Katakana short names (2~5 characters, e.g. "ミク", "サクラ")
    if (/^[\u3040-\u309F]{2,5}$/.test(name) || /^[\u30A0-\u30FF]{2,5}$/.test(name)) {
      return name;
    }

    // 5. Pure 2-char CJK names (e.g. "晴天", "星河", "白猫"): safe to address as-is.
    // Deliberately return null for arbitrary 3-char / 4-char CJK names instead of awkwardly mangling them!
    if (/^[\u4E00-\u9FA5]{2}$/.test(name)) {
      return name;
    }

    return null;
  }
}

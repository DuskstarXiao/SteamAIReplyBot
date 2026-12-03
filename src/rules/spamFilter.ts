export interface SpamEvaluationResult {
  isSpam: boolean;
  score: number;
  reasons: string[];
}

export class SpamFilter {
  // Unambiguous hard spam / scam / phishing patterns
  private static HARD_SPAM_PATTERNS = [
    /free\s*skins?/i,
    /cheap\s*skins?/i,
    /free\s*knife/i,
    /claim\s*skins?/i,
    /csgo\s*skins?/i,
    /cs2\s*skins?/i,
    /promo\s*code/i,
    /withdraw\s*free/i,
    /steamcommunity\.com\/tradeoffer\/new\/\?partner=/i,
    /t\.me\//i,
    /telegram/i,
    /discord\.gg\/[a-zA-Z0-9_-]+/i,
    /join\s*(?:my|our)\s*discord/i,
    /加\s*[qQ群]/i,
    /加\s*微信/i,
    /免费领取/i,
    /免费送/i,
    /高价回收/i,
    /包赔/i,
    /博彩/i,
    /外围/i,
    /菠菜/i,
    /挂机刷/i,
    /兼职/i,
    /日赚/i,
    /带单/i,
    /返现/i
  ];

  // Context-dependent gaming/trading spam terms (only trigger hard spam when paired with promo/contact/URL/price signals)
  private static CONTEXT_SPAM_PATTERNS = [
    /\bgiveaway\b/i,
    /发牌/i,
    /出\s*刀/i,
    /收\s*刀/i,
    /投资/i
  ];

  private static PROMO_CONTEXT_REGEX = /(https?:\/\/|www\.|加[qQ群vV微]|联系|私聊|微信|qq[:：]?\s*\d{5,}|code|claim|free|win|bonus|promo|http|\.[a-z]{2,4}\b|\d{6,}|高价|低价|折扣|优惠|秒到)/i;

  // Safe official Steam community non-trade links (workshop, guides, profiles, store apps)
  private static SAFE_STEAM_URL_REGEX = /^https?:\/\/(?:steamcommunity\.com\/(?:id|profiles|sharedfiles|app|groups|workshop)\/|store\.steampowered\.com\/app\/)/i;

  // Mild suspicious keywords with word boundaries to avoid substring false positives ("blink", "window")
  private static MILD_SUSPICIOUS_PATTERNS = [
    /https?:\/\//i,
    /www\./i,
    /\.(?:com|ru|gg|top|xyz|link|club|shop|cc|site)\b/i,
    /\bdiscord\b/i,
    /\btrade\b/i,
    /\bbonus\b/i,
    /\bcode\b/i,
    /\bwin\b/i,
    /\bclick\b/i,
    /\blink\b/i,
    /\bgroup\b/i,
    /\bcheck\s*out\b/i
  ];

  private static normalizeForSpamCheck(text: string): string {
    return (text || '')
      .normalize('NFKC')
      // Strip zero-width & soft-hyphen obfuscators used by spammers
      .replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/g, '')
      .toLowerCase();
  }

  public static evaluate(text: string): SpamEvaluationResult {
    let score = 0;
    const reasons: string[] = [];
    const normalized = this.normalizeForSpamCheck(text);

    // 1. Check hard spam patterns
    for (const pat of this.HARD_SPAM_PATTERNS) {
      if (pat.test(normalized)) {
        score += 60;
        reasons.push(`Hard spam trigger: ${pat.source}`);
      }
    }

    // 2. Context-dependent gaming terms (avoid false positives on casual gaming banter)
    const hasPromoContext = this.PROMO_CONTEXT_REGEX.test(normalized);
    for (const pat of this.CONTEXT_SPAM_PATTERNS) {
      if (pat.test(normalized)) {
        if (hasPromoContext) {
          score += 55;
          reasons.push(`Contextual spam trigger: ${pat.source}`);
        } else {
          score += 15;
          reasons.push(`Mild gaming/trade term: ${pat.source}`);
        }
      }
    }

    // 3. Check external URL / domain presence (allowlisting safe official Steam workshop/profile/app URLs)
    const urlMatches = normalized.match(/https?:\/\/[^\s]+/gi) || [];
    const hasUnsafeFullUrl = urlMatches.some((u) => !this.SAFE_STEAM_URL_REGEX.test(u));
    const textWithoutSafeUrls = normalized.replace(
      /https?:\/\/(?:steamcommunity\.com\/(?:id|profiles|sharedfiles|app|groups|workshop)\/[^\s]*|store\.steampowered\.com\/app\/[^\s]*)/gi,
      ''
    );
    const hasUnsafeDomain = /[a-z0-9-]+\.(?:com|ru|gg|top|xyz|club|shop|cc|link|site)\b/i.test(textWithoutSafeUrls);

    if (hasUnsafeFullUrl || hasUnsafeDomain) {
      score += 35;
      reasons.push('Contains external URL/Domain');
    }

    // 4. Check mild suspicious patterns in combination
    let mildHits = 0;
    for (const pat of this.MILD_SUSPICIOUS_PATTERNS) {
      if (pat.test(textWithoutSafeUrls)) {
        mildHits++;
      }
    }

    if (mildHits >= 2) {
      score += mildHits * 15;
      reasons.push(`Multiple mild indicators (${mildHits})`);
    }

    // 5. High uppercase ratio in long English text
    const cleanLetters = (text || '').replace(/[^a-zA-Z]/g, '');
    if (cleanLetters.length > 20) {
      const upperCount = ((text || '').match(/[A-Z]/g) || []).length;
      if (upperCount / cleanLetters.length > 0.8) {
        score += 20;
        reasons.push('Excessive uppercase text');
      }
    }

    const isSpam = score >= 50;
    return { isSpam, score, reasons };
  }
}

import * as fs from 'fs';
import { SpamFilter } from './spamFilter';
import { AsciiArtDetector } from './asciiArtDetector';
import { VisualExpressionDetector } from './visualExpressionDetector';
import { TemplateEngine } from './templateEngine';
import { getPhrasesPath } from '../utils/paths';

export interface PhraseRecord {
  phrase: string;
  normalized: string;
  category: string;
  language: string;
  confidence: number;
  hitCount: number;
  status: 'candidate' | 'stable';
  lastHit: string;
  source: 'manual' | 'rule' | 'ai_learned';
  replyTemplates?: string[];
  sourceSteamIds?: string[];
}

export interface ClassificationResult {
  category: string;
  language: 'zh' | 'en' | 'ja' | 'other';
  confidence: number;
  replySource: 'LOCAL_RULE' | 'LOCAL_PHRASE' | 'LOCAL_TEMPLATE' | 'DEEPSEEK' | 'NONE';
  reply: string;
  isSpam: boolean;
  isVisualExpression?: boolean;
  visualSubtype?: string;
}

const QUESTION_MARK_REGEX = /[?？]/;
const NEGATION_EN_REGEX = /\b(not|no|never|bad|ugly|worst|trash|awful|hate|don't|dont|doesn't|doesnt|isn't|isnt)\b/i;
const NEGATION_ZH_REGEX = /(不好看|不漂亮|不帅|太丑|好丑|很差|太菜|垃圾|讨厌|别来|滚)/;
const QUESTION_WORD_REGEX = /(怎么|请问|什么|哪里|哪个|为啥|为什么|能不能|可以吗|吗[？?]?$|\b(?:how|what|why|where|which|when|who|could you|can you|do you)\b)/i;

export class LocalClassifier {
  private phrases: PhraseRecord[] = [];
  private templateEngine: TemplateEngine;
  private defaultLanguage: 'zh' | 'en' | 'ja' = 'zh';

  constructor(templateEngine?: TemplateEngine, phrasesPath?: string, defaultLanguage: 'zh' | 'en' | 'ja' = 'zh') {
    this.templateEngine = templateEngine || new TemplateEngine();
    this.defaultLanguage = defaultLanguage;
    this.loadPhrases(phrasesPath);
  }

  public setDefaultLanguage(lang: 'zh' | 'en' | 'ja'): void {
    this.defaultLanguage = lang || 'zh';
  }

  public loadPhrases(customPath?: string): void {
    const pPath = customPath || getPhrasesPath();
    if (fs.existsSync(pPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pPath, 'utf8'));
        this.phrases = Array.isArray(parsed) ? parsed : [];
      } catch (e: any) {
        console.warn('[Classifier] Failed to load phrases:', e.message);
      }
    }
  }

  /**
   * Detects language accurately while ignoring kaomoji/emoticon glyphs like ノ/ツ/ﾟ/ヽ/ワ
   * that previously caused Chinese/English comments with kaomoji to be misclassified as Japanese.
   */
  public static detectLanguage(text: string, defaultLang: 'zh' | 'en' | 'ja' = 'zh'): 'zh' | 'en' | 'ja' | 'other' {
    // Strip Steam :emoticon: tokens, URLs, and common kaomoji eyes/arms/middle-dots (e.g. ・ U+30FB, ノ, ツ) before counting scripts
    const cleaned = (text || '')
      .replace(/:[a-zA-Z0-9_+-]{2,30}:/g, ' ')
      .replace(/[・･ーノﾉツﾂヽヾﾟヮっッฅω◕‿｡▽△□○●★☆✦✧]/g, ' ');

    const kanaCount = (cleaned.match(/[\u3040-\u309F\u30A0-\u30FF]/g) || []).length;
    const cjkCount = (cleaned.match(/[\u4E00-\u9FFF]/g) || []).length;
    const latinWords = cleaned.match(/[a-zA-Z]{2,}/g) || [];
    const latinChars = latinWords.join('').length;

    // Japanese requires genuine kana (at least 2 kana, or 1 kana when no competing Chinese/English dominance)
    if (kanaCount >= 2 || (kanaCount === 1 && cjkCount <= 1 && latinChars <= 2)) {
      return 'ja';
    }
    if (cjkCount > 0 && cjkCount * 2 >= latinChars) {
      return 'zh';
    }
    if (latinChars > 0) {
      return 'en';
    }
    if (cjkCount > 0) {
      return 'zh';
    }
    return defaultLang;
  }

  private static matchesPhrase(lowerText: string, normalizedPhrase: string): boolean {
    if (!normalizedPhrase) return false;
    // Pure ASCII alphanumeric/symbol phrase: enforce word boundaries where applicable so "hi" doesn't match "this"
    if (/^[a-z0-9\s+_-]+$/i.test(normalizedPhrase)) {
      const escaped = normalizedPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prefix = /^[a-z0-9]/i.test(normalizedPhrase) ? '\\b' : '(?:^|\\s|[!.,?~])';
      const suffix = /[a-z0-9]$/i.test(normalizedPhrase) ? '\\b' : '(?:$|\\s|[!.,?~])';
      return new RegExp(`${prefix}${escaped}${suffix}`, 'i').test(lowerText);
    }
    return lowerText.includes(normalizedPhrase);
  }

  public classify(text: string, steamId?: string): ClassificationResult {
    const trimmed = (text || '').trim();
    const language = LocalClassifier.detectLanguage(trimmed, this.defaultLanguage);

    // 1. Spam filter check first
    const spamCheck = SpamFilter.evaluate(trimmed);
    if (spamCheck.isSpam) {
      return {
        category: 'spam',
        language,
        confidence: 0.98,
        replySource: 'NONE',
        reply: '',
        isSpam: true
      };
    }

    const lower = trimmed.toLowerCase();
    const isQuestion = QUESTION_MARK_REGEX.test(trimmed) || QUESTION_WORD_REGEX.test(trimmed);
    const hasNegation = NEGATION_EN_REGEX.test(lower) || NEGATION_ZH_REGEX.test(trimmed);

    // 2. Visual Expression / Emoji Pixel Art / Braille / Multi-line Art detection
    const visualResult = VisualExpressionDetector.detect(trimmed);
    const visualSubtypes = [
      'emoji_pixel_art',
      'emoji_art',
      'braille_art',
      'ascii_art',
      'unicode_art',
      'block_art',
      'box_drawing_art',
      'mixed_symbol_art',
      'large_kaomoji',
      'decorative_multiline'
    ];

    if (
      visualResult.isVisualExpression &&
      visualResult.confidence >= 0.9 &&
      !visualResult.hasSignificantNaturalLanguage &&
      visualSubtypes.includes(visualResult.subtype)
    ) {
      const reply = this.templateEngine.getReply(visualResult.subtype, language, steamId);
      return {
        category: visualResult.subtype,
        language,
        confidence: visualResult.confidence,
        replySource: 'LOCAL_RULE',
        reply,
        isSpam: false,
        isVisualExpression: true,
        visualSubtype: visualResult.subtype
      };
    }

    // 3. Phrase Knowledge Base match (guarded against hijacking real questions or negative comments)
    if (!isQuestion && !hasNegation) {
      for (const item of this.phrases) {
        if (item.status !== 'stable') continue;
        const norm = (item.normalized || '').trim().toLowerCase();
        if (!norm) continue;
        // Short phrases should not hijack long multi-clause messages
        if (norm.length <= 4 && trimmed.length > 45 && norm !== '+rep') continue;
        if (LocalClassifier.matchesPhrase(lower, norm)) {
          let reply = '';
          const effectiveLang = language !== 'other' ? language : (item.language as any) || this.defaultLanguage;
          // Prefer templates matching detected visitor language so Chinese "+rep 感谢来访" gets Chinese reply!
          if (item.replyTemplates && item.replyTemplates.length > 0 && item.language === effectiveLang) {
            reply = item.replyTemplates[Math.floor(Math.random() * item.replyTemplates.length)];
          } else {
            reply = this.templateEngine.getReply(item.category, effectiveLang, steamId);
          }
          return {
            category: item.category,
            language: effectiveLang,
            confidence: item.confidence || 0.95,
            replySource: 'LOCAL_PHRASE',
            reply,
            isSpam: false
          };
        }
      }
    }

    // 4. Steam Emoticons, Single-line Kaomoji, Emojis, and fallbacks
    if (!visualResult.hasSignificantNaturalLanguage) {
      const artEval = AsciiArtDetector.evaluate(trimmed);
      if (artEval.kind !== 'none') {
        const reply = this.templateEngine.getReply(artEval.kind, language, steamId);
        return {
          category: artEval.kind,
          language,
          confidence: artEval.confidence,
          replySource: 'LOCAL_RULE',
          reply,
          isSpam: false,
          isVisualExpression: true,
          visualSubtype: artEval.kind
        };
      }
    }

    // 5. Common rule heuristics (guarded against questions & negative sentiment so DeepSeek handles them!)
    // +rep (allow short +rep even with friendly comment, unless it's asking a question or negative)
    if (!isQuestion && !hasNegation && /\+rep\b|\brep\+/i.test(lower)) {
      return {
        category: 'rep',
        language,
        confidence: 0.98,
        replySource: 'LOCAL_RULE',
        reply: this.templateEngine.getReply('rep', language, steamId),
        isSpam: false
      };
    }

    // Casual Steam profile visits / mutual rep / social banter
    if (
      !isQuestion &&
      !hasNegation &&
      trimmed.length <= 60 &&
      /互赞|互评|来互|回评|串个?门|打卡|冒个?泡|互暖|互踩|来踩|踩踩|暖暖|留个?脚印|来逛逛|路过|来看看|踩一下|回踩/i.test(trimmed)
    ) {
      return {
        category: 'warm_social',
        language,
        confidence: 0.97,
        replySource: 'LOCAL_RULE',
        reply: this.templateEngine.getReply('warm_social', language, steamId),
        isSpam: false
      };
    }

    // Greetings (strictly anchored end-to-end so "Hi, want to play CS2?" routes to DeepSeek, while allowing "Hello! Good morning")
    if (
      !isQuestion &&
      !hasNegation &&
      (/^(?:hi|hello|hey|yo|good\s*(?:morning|evening|night|afternoon|day)|greetings)(?:[\s,!！~～.]+(?:there|bro|mate|friend|dude|man|guys|everyone|all|good\s*(?:morning|evening|night|afternoon|day)|morning|evening|night|afternoon)){0,2}[\s!！~～.,]*$/i.test(lower) ||
        /^(?:你好|嗨|哈喽|早上好|中午好|下午好|傍晚好|晚上好|早安安?|午安|晚安安?|午好|嗨嗨|嗨喽|打扰了|早|晚)(?:呀|啊|啦|哇|哦|呢|滴)?[!！~～\s]*$/i.test(trimmed) ||
        /^(?:こんにちは|おはよう(?:ございます)?|こんばんは|やっほー)[!！~～\s]*$/i.test(trimmed))
    ) {
      return {
        category: 'greeting',
        language,
        confidence: 0.96,
        replySource: 'LOCAL_RULE',
        reply: this.templateEngine.getReply('greeting', language, steamId),
        isSpam: false
      };
    }

    // Compliment (guarded against questions, negations, and long discussions)
    if (!isQuestion && !hasNegation) {
      const isExplicitProfileCompliment =
        (trimmed.length <= 80 &&
          /\b(profile|artwork|background|showcase|avatar)\b/i.test(lower) &&
          /\b(nice|cute|cool|awesome|pretty|beautiful|great|amazing|sick|clean|love)\b/i.test(lower)) ||
        (trimmed.length <= 45 &&
          /(主页|展柜|背景|头像|签名|装饰|资料|プロフィール)/.test(trimmed) &&
          /(好看|好可爱|好帅|漂亮|精致|太赞了|赞赞|好耶|爱了|不错|真棒|绝了|可愛い|かっこいい|すてき|綺麗)/.test(trimmed));
      const isShortCompliment =
        (trimmed.length <= 45 && /\b(cute|cool|awesome|pretty|beautiful)\b/i.test(lower)) ||
        (trimmed.length <= 24 &&
          (/好看|好可爱|好帅|漂亮|精致|太赞了|赞赞|好耶|爱了/i.test(trimmed) ||
            /可愛い|かっこいい|すてき|綺麗/i.test(trimmed)));

      if (isExplicitProfileCompliment || isShortCompliment) {
        return {
          category: 'compliment',
          language,
          confidence: 0.95,
          replySource: 'LOCAL_RULE',
          reply: this.templateEngine.getReply('compliment', language, steamId),
          isSpam: false
        };
      }

      // Short friendly words
      if (trimmed.length <= 6 && /^[a-zA-Z0-9\u4E00-\u9FA5\s!~.]+$/.test(trimmed)) {
        if (/赞|好|耶|棒|强|666|牛|\bnice\b|\bgood\b/i.test(trimmed)) {
          return {
            category: 'short_positive',
            language,
            confidence: 0.9,
            replySource: 'LOCAL_RULE',
            reply: this.templateEngine.getReply('short_positive', language, steamId),
            isSpam: false
          };
        }
      }
    }

    // Unmatched: Needs DeepSeek AI
    return {
      category: 'unknown',
      language,
      confidence: 0,
      replySource: 'DEEPSEEK',
      reply: '',
      isSpam: false
    };
  }
}

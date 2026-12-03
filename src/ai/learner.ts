import * as fs from 'fs';
import * as path from 'path';
import { PhraseRecord } from '../rules/classifier';
import { DeepSeekClient } from './deepseek';
import { getPhrasesPath } from '../utils/paths';

const MAX_LEARNED_PHRASES = 500;
const PHRASE_STOPWORDS = new Set([
  'hi',
  'hey',
  'hello',
  'ok',
  'okay',
  'yes',
  'no',
  'lol',
  'haha',
  'thx',
  'ty',
  'gg',
  'wp',
  '你好',
  '您好',
  '哈哈',
  '哈哈哈',
  '谢谢',
  '好的',
  '可以',
  '嗯嗯',
  '不错',
  '厉害'
]);

export class AiLearner {
  private phrasesPath: string;
  private phrases: PhraseRecord[] = [];

  constructor(customPath?: string) {
    this.phrasesPath = customPath || getPhrasesPath();
    this.load();
  }

  public load(): void {
    if (fs.existsSync(this.phrasesPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.phrasesPath, 'utf8'));
        this.phrases = Array.isArray(parsed) ? parsed : [];
      } catch (e: any) {
        console.warn('[AiLearner] Failed to read phrases:', e.message);
      }
    }
  }

  public save(): void {
    try {
      const dir = path.dirname(this.phrasesPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.phrasesPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.phrases, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.phrasesPath);
    } catch (e: any) {
      console.warn('[AiLearner] Failed to save phrases:', e.message);
    }
  }

  public getPhrases(): PhraseRecord[] {
    return this.phrases;
  }

  public deletePhrase(normalizedOrPhrase: string): boolean {
    const key = String(normalizedOrPhrase || '').trim().toLowerCase();
    const idx = this.phrases.findIndex((p) => p.normalized === key || p.phrase.toLowerCase() === key);
    if (idx < 0) return false;
    this.phrases.splice(idx, 1);
    this.save();
    return true;
  }

  public setPhraseStatus(normalizedOrPhrase: string, status: 'stable' | 'candidate'): PhraseRecord | null {
    const key = String(normalizedOrPhrase || '').trim().toLowerCase();
    const hit = this.phrases.find((p) => p.normalized === key || p.phrase.toLowerCase() === key);
    if (!hit) return null;
    hit.status = status;
    this.save();
    return hit;
  }

  public processAiObservation(data: {
    phrases: string[];
    category: string;
    language: string;
    confidence: number;
    sampleReply?: string;
    sourceSteamId?: string;
  }): { promotedCount: number; updatedCount: number } {
    if (!data.phrases || data.phrases.length === 0 || data.confidence < 0.85) {
      return { promotedCount: 0, updatedCount: 0 };
    }
    if (data.category === 'spam') {
      return { promotedCount: 0, updatedCount: 0 };
    }

    let safeSampleReply: string | undefined;
    if (data.sampleReply) {
      const check = DeepSeekClient.sanitizeOutboundReply(data.sampleReply);
      if (check.safe) {
        safeSampleReply = check.text;
      }
    }

    let promotedCount = 0;
    let updatedCount = 0;
    const now = new Date().toISOString();
    const seenInCall = new Set<string>();

    for (const rawPhrase of data.phrases) {
      if (typeof rawPhrase !== 'string') continue;
      const phrase = rawPhrase.trim();
      if (phrase.length < 2 || phrase.length > 20 || /https?:\/\/|[0-9]{5,}/.test(phrase)) {
        continue;
      }

      const normalized = phrase.toLowerCase();
      if (PHRASE_STOPWORDS.has(normalized) || seenInCall.has(normalized)) {
        continue;
      }
      seenInCall.add(normalized);

      const existing = this.phrases.find((p) => p.normalized === normalized) as (PhraseRecord & { sourceSteamIds?: string[] }) | undefined;

      if (!existing) {
        const entry: PhraseRecord & { sourceSteamIds?: string[] } = {
          phrase,
          normalized,
          category: data.category,
          language: data.language,
          confidence: data.confidence,
          hitCount: 1,
          status: 'candidate',
          lastHit: now,
          source: 'ai_learned',
          replyTemplates: safeSampleReply ? [safeSampleReply] : []
        };
        if (data.sourceSteamId) {
          entry.sourceSteamIds = [data.sourceSteamId];
        }
        this.phrases.push(entry);
        updatedCount++;
      } else {
        existing.lastHit = now;

        if (existing.category === data.category && existing.language === data.language) {
          if (data.sourceSteamId) {
            existing.sourceSteamIds = Array.isArray(existing.sourceSteamIds) ? existing.sourceSteamIds : [];
            if (!existing.sourceSteamIds.includes(data.sourceSteamId)) {
              existing.sourceSteamIds.push(data.sourceSteamId);
              existing.hitCount++;
            }
          } else {
            existing.hitCount++;
          }

          existing.confidence = Math.min(0.99, (existing.confidence + data.confidence) / 2);

          if (safeSampleReply && (!existing.replyTemplates || !existing.replyTemplates.includes(safeSampleReply))) {
            existing.replyTemplates = existing.replyTemplates || [];
            if (existing.replyTemplates.length < 5) {
              existing.replyTemplates.push(safeSampleReply);
            }
          }

          // Strict promotion: 3 independent hits (and >= 3 distinct users when sourceSteamId is tracked) + high confidence (>= 0.90)
          const distinctSourcesOk =
            !Array.isArray(existing.sourceSteamIds) || existing.sourceSteamIds.length >= 3;
          if (
            existing.status === 'candidate' &&
            existing.hitCount >= 3 &&
            distinctSourcesOk &&
            existing.confidence >= 0.9
          ) {
            existing.status = 'stable';
            promotedCount++;
            console.log(`[AiLearner] Phrase "${phrase}" PROMOTED to stable local rule!`);
          }
          updatedCount++;
        } else {
          // Category/language conflict detected: penalize confidence, demote if needed, AND persist!
          existing.confidence = Math.max(0.5, existing.confidence - 0.2);
          console.warn(
            `[AiLearner] Category conflict for "${phrase}": existing ${existing.category}, new ${data.category}. Confidence lowered to ${existing.confidence.toFixed(2)}`
          );
          if (existing.status === 'stable' && existing.confidence < 0.75) {
            existing.status = 'candidate';
          }
          updatedCount++;
        }
      }
    }

    // Cap total stored AI-learned phrases (evict oldest low-hit candidates first)
    if (this.phrases.length > MAX_LEARNED_PHRASES) {
      const candidates = this.phrases
        .filter((p) => p.source === 'ai_learned' && p.status === 'candidate')
        .sort((a, b) => (a.lastHit || '').localeCompare(b.lastHit || ''));
      while (this.phrases.length > MAX_LEARNED_PHRASES && candidates.length > 0) {
        const victim = candidates.shift()!;
        const vIdx = this.phrases.indexOf(victim);
        if (vIdx >= 0) this.phrases.splice(vIdx, 1);
      }
    }

    if (updatedCount > 0 || promotedCount > 0) {
      this.save();
    }

    return { promotedCount, updatedCount };
  }
}

import * as fs from 'fs';
import * as path from 'path';
import { getPromptsDir } from '../utils/paths';

export class PromptManager {
  private static cachedPrompt: string | null = null;

  public static getSystemPrompt(customPath?: string): string {
    if (this.cachedPrompt) {
      return this.cachedPrompt;
    }

    const pPath = customPath || path.resolve(getPromptsDir(), 'reply-system.txt');
    if (fs.existsSync(pPath)) {
      try {
        this.cachedPrompt = fs.readFileSync(pPath, 'utf8');
        return this.cachedPrompt;
      } catch (e: any) {
        console.warn('[PromptManager] Failed to read prompt file:', e.message);
      }
    }

    // Default fallback prompt
    this.cachedPrompt = `你是一个长期在 Steam 社区活跃的真实玩家。
用现代Steam好友留言板轻松自然的语气（简短 1 句话，避免“来踩/回踩/留脚印/暖贴”和客服腔）回复对方留言，语种与对方一致。
只返回符合格式的纯 JSON：
{
  "category": "greeting | warm_social | compliment | rep | emoji | emoticon | ascii_art | decorative | question | normal_conversation | spam | unknown",
  "language": "zh | en | ja | other",
  "confidence": 0.95,
  "reply": "最终回复",
  "learnablePhrases": []
}`;
    return this.cachedPrompt;
  }
}

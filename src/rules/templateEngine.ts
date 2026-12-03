import * as fs from 'fs';
import * as path from 'path';
import { getDataDir } from '../utils/paths';
import { TimeGreeting } from '../reply/timeGreeting';

export interface TemplatesMap {
  [category: string]: {
    [language: string]: string[];
  };
}

export class TemplateEngine {
  private templates: TemplatesMap = {};
  private recentRepliesQueue: string[] = [];
  private userRecentReplies: Map<string, string[]> = new Map();
  private maxHistory = 20;
  private maxTrackedUsers = 1000;

  constructor(customPath?: string) {
    const tPath = customPath || path.resolve(getDataDir(), 'reply-templates.json');
    if (fs.existsSync(tPath)) {
      try {
        this.templates = JSON.parse(fs.readFileSync(tPath, 'utf8'));
      } catch (e: any) {
        console.warn('[TemplateEngine] Failed to load templates:', e.message);
      }
    }
  }

  /**
   * Generates a natural time-based greeting reply with an optional nickname.
   */
  public getTimeGreetingReply(
    nickname?: string | null,
    date: Date = new Date(),
    steamId?: string,
    language: string = 'zh',
    timezone?: string
  ): string {
    const period = TimeGreeting.getTimePeriod(date, timezone);
    const variants = TimeGreeting.getVariants(period, language);

    // Filter out recently used global replies
    let candidates = variants.filter(t => !this.recentRepliesQueue.includes(t));
    if (candidates.length === 0) {
      candidates = variants;
    }

    // Filter out recently used replies for this user
    if (steamId && this.userRecentReplies.has(steamId)) {
      const userHistory = this.userRecentReplies.get(steamId)!;
      const userFiltered = candidates.filter(t => !userHistory.includes(t));
      if (userFiltered.length > 0) {
        candidates = userFiltered;
      }
    }

    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    this.recordUsage(chosen, steamId);

    return TimeGreeting.format(chosen, nickname, language);
  }

  public getReply(category: string, lang: string, steamId?: string): string {
    const visualCats = new Set([
      'visual_expression',
      'ascii_art',
      'braille_art',
      'emoji_pixel_art',
      'emoji_art',
      'block_art',
      'box_drawing_art',
      'mixed_symbol_art',
      'unicode_art',
      'large_kaomoji',
      'decorative_multiline',
      'kaomoji',
      'steam_emoticon',
      'emoticon',
      'emoji',
      'decorative'
    ]);
    const aliasMap: Record<string, string> = {
      steam_emoticon: 'emoticon',
      kaomoji: 'emoji'
    };
    const mapped = aliasMap[category];
    const catTemplates =
      this.templates[category] ||
      (mapped ? this.templates[mapped] : undefined) ||
      (visualCats.has(category)
        ? this.templates['visual_expression'] || this.templates['ascii_art']
        : this.templates['warm_social']) ||
      {};
    const langTemplates = catTemplates[lang] || catTemplates['zh'] || catTemplates['en'] || [];

    if (!langTemplates || langTemplates.length === 0) {
      if (lang === 'en') return '+rep thanks for dropping by, glhf!';
      if (lang === 'ja') return '+rep ありがとうございます！良いゲームを～';
      return '✨ +rep 感谢留言，祝游戏愉快～';
    }

    // Filter out recently used global replies
    let candidates = langTemplates.filter(t => !this.recentRepliesQueue.includes(t));
    if (candidates.length === 0) {
      candidates = langTemplates;
    }

    // Filter out recently used replies for this user
    if (steamId && this.userRecentReplies.has(steamId)) {
      const userHistory = this.userRecentReplies.get(steamId)!;
      const userFiltered = candidates.filter(t => !userHistory.includes(t));
      if (userFiltered.length > 0) {
        candidates = userFiltered;
      }
    }

    // Random choice
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];

    // Record history
    this.recordUsage(chosen, steamId);
    return chosen;
  }

  private recordUsage(reply: string, steamId?: string): void {
    this.recentRepliesQueue.push(reply);
    if (this.recentRepliesQueue.length > this.maxHistory) {
      this.recentRepliesQueue.shift();
    }

    if (steamId) {
      let list = this.userRecentReplies.get(steamId);
      if (list) {
        // Refresh insertion order for LRU eviction
        this.userRecentReplies.delete(steamId);
      } else {
        list = [];
      }
      list.push(reply);
      if (list.length > 5) {
        list.shift();
      }
      this.userRecentReplies.set(steamId, list);
      while (this.userRecentReplies.size > this.maxTrackedUsers) {
        const oldestKey = this.userRecentReplies.keys().next().value;
        if (oldestKey === undefined) break;
        this.userRecentReplies.delete(oldestKey);
      }
    }
  }
}

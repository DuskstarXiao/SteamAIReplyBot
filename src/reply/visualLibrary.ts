import * as fs from 'fs';
import * as path from 'path';
import { getDataDir } from '../utils/paths';

export type VisualItemType = 'braille' | 'ascii' | 'kaomoji' | 'emoji' | 'steam' | 'custom';

export interface VisualReplyItem {
  id: string;
  type: VisualItemType;
  content: string;
  enabled: boolean;
  tags: string[];
  mood: string[];
  style?: string;
  language?: 'zh' | 'en' | 'ja' | 'any';
  weight: number;
  description?: string;
  cooldownSeconds?: number;
  allowRepeat?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface VisualSelectCriteria {
  type?: VisualItemType | VisualItemType[];
  tags?: string[];
  mood?: string[];
  language?: 'zh' | 'en' | 'ja';
  complement?: boolean;
}

export class VisualReplyLibrary {
  private baseDir: string;
  private items: Map<string, VisualReplyItem> = new Map();
  private itemFileMap: Map<string, string> = new Map();
  private recentSelections: string[] = [];
  private userRecentSelections: Map<string, string[]> = new Map();
  private lastSelectedAt: Map<string, number> = new Map();
  private maxHistory: number = 20;
  private maxTrackedUsers: number = 1000;

  constructor(customDir?: string) {
    this.baseDir = customDir || path.resolve(getDataDir(), 'visual-replies');
    this.ensureInitialized();
    this.loadAll();
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  /**
   * Initializes the library directory and seeds default starter files if not present.
   * Strictly preserves existing files to guarantee zero overwrite of user customizations.
   */
  public ensureInitialized(): void {
    if (!fs.existsSync(this.baseDir)) {
      try {
        fs.mkdirSync(this.baseDir, { recursive: true });
      } catch (err: any) {
        console.warn(`[VisualReplyLibrary] Failed to create directory ${this.baseDir}:`, err.message);
        return;
      }
    }

    const defaultSeeders: { file: string; items: VisualReplyItem[] }[] = [
      {
        file: 'braille.json',
        items: [
          {
            id: 'braille_sparkle_heart',
            type: 'braille',
            content: '⢀⡤⣄⡀⠀⠀⠀⠀⣀⣤⡀\n⢠⡏⠀⠈⠳⡄⢠⠞⠁⠀⢹⡄\n⠘⣇⠀⠀⠀⠹⠏⠀⠀⠀⢸⠃\n⠀⠘⢧⡀⠀⠀⠀⠀⠀⡴⠃⠀\n⠀⠀⠀⠉⠓⠲⠤⠖⠛⠁⠀⠀',
            enabled: true,
            tags: ['heart', 'warm', 'compact'],
            mood: ['happy', 'friendly'],
            style: 'compact',
            weight: 20,
            description: '简约点字爱心'
          },
          {
            id: 'braille_steam_cat',
            type: 'braille',
            content: '⠀⢀⣠⣄⡀⠀⠀⢀⣠⣄⡀⠀\n⠀⣿⣿⠟⠛⠿⠿⠟⠛⣿⣿⠀\n⠀⣿⡏⠀●⠀⠀●⠀⢹⣿⠀\n⠀⠻⣷⡀⠀ᴥ⠀⢀⣾⠟⠀\n⠀⠀⠈⠙⠛⠛⠛⠋⠁⠀⠀',
            enabled: true,
            tags: ['cat', 'cute', 'compact'],
            mood: ['playful', 'friendly'],
            style: 'compact',
            weight: 20,
            description: 'Steam 留言板萌猫点字'
          },
          {
            id: 'braille_star_sparkle',
            type: 'braille',
            content: '⠀⠀⠀⢠⡄⠀⠀⠀\n⠀⠀⢀⣸⣇⡀⠀⠀\n⠒⠚⠛⣿⣿⠛⠓⠒\n⠀⠀⠘⠛⣿⠃⠀⠀\n⠀⠀⠀⠠⠿⠄⠀⠀',
            enabled: true,
            tags: ['star', 'sparkle'],
            mood: ['positive'],
            style: 'mini',
            weight: 12,
            description: '闪烁星星点字'
          }
        ]
      },
      {
        file: 'kaomoji.json',
        items: [
          {
            id: 'kaomoji_chill_wave',
            type: 'kaomoji',
            content: '(・ω・)ノ +rep 祝今天游戏顺风！',
            enabled: true,
            tags: ['warm', 'greeting', 'rep'],
            mood: ['happy', 'friendly'],
            style: 'single_line',
            weight: 25,
            description: '日常招手 +rep'
          },
          {
            id: 'kaomoji_cat_rep',
            type: 'kaomoji',
            content: '(˶˃ ᵕ ˂˶) +rep 主页很帅，谢谢留言～',
            enabled: true,
            tags: ['happy', 'compliment', 'rep'],
            mood: ['happy', 'playful'],
            style: 'single_line',
            weight: 22,
            description: '夸赞回评颜文字'
          },
          {
            id: 'kaomoji_thumbs_gg',
            type: 'kaomoji',
            content: '( •̀ ω •́ )✧ +rep GGWP，有空一起开黑！',
            enabled: true,
            tags: ['cheer', 'gaming', 'power'],
            mood: ['positive', 'playful'],
            style: 'single_line',
            weight: 20,
            description: '开黑鼓励颜文字'
          },
          {
            id: 'kaomoji_comfy_cat',
            type: 'kaomoji',
            content: 'ฅ^•ﻌ•^ฅ +rep 祝每天都开心，把把连胜～',
            enabled: true,
            tags: ['cute', 'cat', 'warm'],
            mood: ['friendly', 'warm'],
            style: 'single_line',
            weight: 18,
            description: '猫猫颜文字 +rep'
          }
        ]
      },
      {
        file: 'ascii.json',
        items: [
          {
            id: 'ascii_mini_cat_rep',
            type: 'ascii',
            content: '  ∧,,,∧\n(  ̳• · • ̳)\n/  づ♡  +rep!',
            enabled: true,
            tags: ['cat', 'mini', 'rep'],
            mood: ['cute', 'friendly'],
            style: 'compact',
            weight: 22,
            description: 'Steam 非等宽安全小猫 +rep'
          },
          {
            id: 'ascii_bunny_gaming',
            type: 'ascii',
            content: ' (\\_/)\n( •_•)\n/ >🎮  +rep GGWP!',
            enabled: true,
            tags: ['bunny', 'gaming', 'mini'],
            mood: ['playful', 'friendly'],
            style: 'compact',
            weight: 18,
            description: '手柄兔兔 +rep'
          },
          {
            id: 'ascii_rep_banner',
            type: 'ascii',
            content: '★ ━━━━━━━━━ ★\n   +rep  ɴɪᴄᴇ ᴘʀᴏꜰɪʟᴇ ✨\n★ ━━━━━━━━━ ★',
            enabled: true,
            tags: ['star', 'rep', 'blessing'],
            mood: ['happy', 'warm'],
            style: 'badge',
            weight: 15,
            description: '星标 +rep 横幅'
          }
        ]
      },
      {
        file: 'emoji.json',
        items: [
          {
            id: 'emoji_gaming_vibes',
            type: 'emoji',
            content: '🎮 +rep GGWP! 祝排位连胜、箱箱出金 ✨🏆',
            enabled: true,
            tags: ['gaming', 'victory', 'vibes'],
            mood: ['playful', 'happy'],
            style: 'combo',
            weight: 22,
            description: '排位连胜出金 Emoji'
          },
          {
            id: 'emoji_bro_fist',
            type: 'emoji',
            content: '🤝🔥 +rep 靠谱好兄弟，祝天天顺风！',
            enabled: true,
            tags: ['gaming', 'rep', 'bro'],
            mood: ['friendly', 'positive'],
            style: 'combo',
            weight: 20,
            description: '好兄弟碰拳 +rep'
          },
          {
            id: 'emoji_cozy_coffee',
            type: 'emoji',
            content: '☕🎧 +rep 主页很有品味，祝游戏愉快～',
            enabled: true,
            tags: ['cozy', 'warm', 'gaming'],
            mood: ['warm', 'relaxing'],
            style: 'combo',
            weight: 18,
            description: '休闲听歌打游戏氛围'
          }
        ]
      },
      {
        file: 'steam.json',
        items: [
          {
            id: 'steam_rep_friendly',
            type: 'steam',
            content: '★ +rep 靠谱好队友，有空继续开黑！ 🎮',
            enabled: true,
            tags: ['rep', 'steam_style'],
            mood: ['friendly'],
            style: 'steam_rep',
            weight: 25,
            description: '现代 Steam 好队友 +rep'
          },
          {
            id: 'steam_rep_clean',
            type: 'steam',
            content: '➕ ʀᴇᴘ  ɴɪᴄᴇ ᴘʀᴏꜰɪʟᴇ & ɢɢᴡᴘ ★',
            enabled: true,
            tags: ['rep', 'steam_style'],
            mood: ['cool', 'friendly'],
            style: 'steam_rep',
            weight: 22,
            description: '经典小型大写字母 +rep'
          },
          {
            id: 'steam_rep_luck',
            type: 'steam',
            content: '+rep 好哥们，祝把把顺风不坐牢 ✨',
            enabled: true,
            tags: ['rep', 'steam_style'],
            mood: ['playful', 'friendly'],
            style: 'steam_rep',
            weight: 20,
            description: '接地气玩家日常 +rep'
          }
        ]
      },
      {
        file: 'custom.json',
        items: []
      }
    ];

    for (const seeder of defaultSeeders) {
      const filePath = path.join(this.baseDir, seeder.file);
      if (!fs.existsSync(filePath)) {
        try {
          fs.writeFileSync(filePath, JSON.stringify(seeder.items, null, 2), 'utf8');
        } catch (err: any) {
          console.warn(`[VisualReplyLibrary] Failed to seed ${filePath}:`, err.message);
        }
      }
    }
  }

  /**
   * Loads all *.json files from baseDir into memory.
   */
  public loadAll(): void {
    this.items.clear();
    this.itemFileMap.clear();

    if (!fs.existsSync(this.baseDir)) return;

    try {
      const files = fs.readdirSync(this.baseDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const filePath = path.join(this.baseDir, file);
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          const data = JSON.parse(content);
          if (Array.isArray(data)) {
            for (const item of data) {
              if (item && item.id && item.content) {
                const normalized: VisualReplyItem = {
                  id: String(item.id),
                  type: (item.type || 'custom') as VisualItemType,
                  content: String(item.content),
                  enabled: item.enabled !== false,
                  tags: Array.isArray(item.tags) ? item.tags : [],
                  mood: Array.isArray(item.mood) ? item.mood : [],
                  style: item.style || 'default',
                  weight: typeof item.weight === 'number' && item.weight > 0 ? item.weight : 10,
                  description: item.description,
                  cooldownSeconds: item.cooldownSeconds,
                  allowRepeat: item.allowRepeat !== false,
                  createdAt: item.createdAt,
                  updatedAt: item.updatedAt
                };
                this.items.set(normalized.id, normalized);
                this.itemFileMap.set(normalized.id, file);
              }
            }
          }
        } catch (err: any) {
          console.warn(`[VisualReplyLibrary] Error parsing ${file}:`, err.message);
        }
      }
    } catch (err: any) {
      console.warn(`[VisualReplyLibrary] Failed to list files in ${this.baseDir}:`, err.message);
    }
  }

  public getAllItems(filter?: { type?: VisualItemType; enabledOnly?: boolean }): VisualReplyItem[] {
    let list = Array.from(this.items.values());
    if (filter) {
      if (filter.enabledOnly) {
        list = list.filter(i => i.enabled);
      }
      if (filter.type) {
        list = list.filter(i => i.type === filter.type);
      }
    }
    return list;
  }

  public getItemById(id: string): VisualReplyItem | undefined {
    return this.items.get(id);
  }

  /**
   * Adds or updates a visual reply item and writes atomically to disk.
   * Strictly validates type & file containment to prevent path traversal.
   */
  public saveItem(item: VisualReplyItem, fileCategory?: string): void {
    const ALLOWED_TYPES = new Set<string>(['braille', 'ascii', 'kaomoji', 'emoji', 'steam', 'custom']);
    const normalizedType = ALLOWED_TYPES.has(String(item.type)) ? item.type : 'custom';
    item.type = normalizedType as VisualItemType;

    const existingFile = this.itemFileMap.get(item.id);
    let safeBaseName = `${normalizedType}.json`;
    if (fileCategory && typeof fileCategory === 'string') {
      const stripped = fileCategory.trim().replace(/\.json$/i, '');
      if (ALLOWED_TYPES.has(stripped)) {
        safeBaseName = `${stripped}.json`;
      }
    }

    const targetFile = safeBaseName;
    const resolvedBase = path.resolve(this.baseDir);
    const filePath = path.resolve(resolvedBase, targetFile);
    if (!filePath.startsWith(resolvedBase + path.sep)) {
      throw new Error('Invalid visual reply storage target path');
    }

    const now = new Date().toISOString();
    if (!item.createdAt) item.createdAt = now;
    item.updatedAt = now;

    // If item changed category/type file on update, remove it from old file cleanly
    if (existingFile && existingFile !== targetFile) {
      const oldPath = path.resolve(resolvedBase, existingFile);
      if (oldPath.startsWith(resolvedBase + path.sep) && fs.existsSync(oldPath)) {
        try {
          const oldItems = JSON.parse(fs.readFileSync(oldPath, 'utf8'));
          if (Array.isArray(oldItems)) {
            const filtered = oldItems.filter((i: any) => i.id !== item.id);
            const tmpOld = `${oldPath}.tmp.${process.pid}`;
            fs.writeFileSync(tmpOld, JSON.stringify(filtered, null, 2), 'utf8');
            fs.renameSync(tmpOld, oldPath);
          }
        } catch {}
      }
    }

    // Load or initialize array in target file
    let fileItems: VisualReplyItem[] = [];
    if (fs.existsSync(filePath)) {
      try {
        fileItems = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!Array.isArray(fileItems)) fileItems = [];
      } catch {
        fileItems = [];
      }
    }

    const idx = fileItems.findIndex(i => i.id === item.id);
    if (idx >= 0) {
      fileItems[idx] = item;
    } else {
      fileItems.push(item);
    }

    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(fileItems, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);

    this.items.set(item.id, item);
    this.itemFileMap.set(item.id, targetFile);
  }

  /**
   * Toggles the enabled state of an item.
   */
  public toggleEnabled(id: string, enabledState?: boolean): VisualReplyItem | null {
    const item = this.items.get(id);
    if (!item) return null;

    item.enabled = typeof enabledState === 'boolean' ? enabledState : !item.enabled;
    this.saveItem(item);
    return item;
  }

  /**
   * Deletes an item by ID from memory and disk.
   */
  public deleteItem(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;

    const file = this.itemFileMap.get(id);
    if (file) {
      const filePath = path.join(this.baseDir, file);
      if (fs.existsSync(filePath)) {
        try {
          let fileItems: VisualReplyItem[] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          if (Array.isArray(fileItems)) {
            fileItems = fileItems.filter(i => i.id !== id);
            fs.writeFileSync(filePath, JSON.stringify(fileItems, null, 2), 'utf8');
          }
        } catch (err: any) {
          console.warn(`[VisualReplyLibrary] Failed to delete item from ${file}:`, err.message);
        }
      }
    }

    this.items.delete(id);
    this.itemFileMap.delete(id);
    return true;
  }

  /**
   * Selects a curated visual reply item based on criteria, weights, cooldowns, language, and anti-repeat history.
   * When `criteria.type` is provided, applies tiered relaxation (type+tags+mood -> type+tags -> type+mood -> type)
   * so 100% of enabled items in that category remain reachable rather than silently stranded by overly narrow moods.
   */
  public select(
    criteria: VisualSelectCriteria,
    context?: { commenterSteamId?: string }
  ): VisualReplyItem | null {
    const now = Date.now();
    const steamId = context?.commenterSteamId;
    const userHistory = steamId ? this.userRecentSelections.get(steamId) || [] : [];

    const enabledItems = Array.from(this.items.values()).filter((i) => {
      if (!i.enabled) return false;
      // Enforce item-level cooldownSeconds if configured
      if (i.cooldownSeconds && i.cooldownSeconds > 0) {
        const lastUsed = this.lastSelectedAt.get(i.id);
        if (lastUsed && now - lastUsed < i.cooldownSeconds * 1000) {
          return false;
        }
      }
      // Enforce allowRepeat === false for the same commenter
      if (i.allowRepeat === false && userHistory.includes(i.id)) {
        return false;
      }
      return true;
    });
    if (enabledItems.length === 0) return null;

    // Optional language compatibility filter (items with undefined/'any' match all languages)
    const applyLangFilter = (list: VisualReplyItem[]) => {
      if (!criteria.language) return list;
      const langMatched = list.filter((i) => !i.language || i.language === 'any' || i.language === criteria.language);
      return langMatched.length > 0 ? langMatched : list;
    };

    let basePool = applyLangFilter(enabledItems);

    // Filter by type first (strict unless complement is true)
    if (criteria.type) {
      const allowedTypes = Array.isArray(criteria.type) ? criteria.type : [criteria.type];
      const typeMatches = basePool.filter((i) => allowedTypes.includes(i.type));

      if (typeMatches.length > 0) {
        basePool = typeMatches;
      } else if (criteria.complement) {
        const complementTypes: VisualItemType[] = ['kaomoji', 'emoji', 'steam', 'custom'];
        const complementMatches = basePool.filter((i) => complementTypes.includes(i.type));
        if (complementMatches.length > 0) {
          basePool = complementMatches;
        }
      } else {
        return null;
      }
    }

    const hasTags = Boolean(criteria.tags && criteria.tags.length > 0);
    const hasMood = Boolean(criteria.mood && criteria.mood.length > 0);
    const filterTags = (list: VisualReplyItem[]) =>
      list.filter((i) => i.tags && i.tags.some((t) => criteria.tags!.includes(t)));
    const filterMood = (list: VisualReplyItem[]) =>
      list.filter((i) => i.mood && i.mood.some((m) => criteria.mood!.includes(m)));

    let pool: VisualReplyItem[] = basePool;

    if (criteria.type) {
      // Tiered relaxation within the matched type so all seeded items remain reachable
      let matched = basePool;
      if (hasTags && hasMood) {
        const tier1 = filterMood(filterTags(basePool));
        const tier2 = tier1.length > 0 ? tier1 : filterTags(basePool);
        const tier3 = tier2.length > 0 ? tier2 : filterMood(basePool);
        matched = tier3.length > 0 ? tier3 : basePool;
      } else if (hasTags) {
        const tier1 = filterTags(basePool);
        matched = tier1.length > 0 ? tier1 : basePool;
      } else if (hasMood) {
        const tier1 = filterMood(basePool);
        matched = tier1.length > 0 ? tier1 : basePool;
      }
      pool = matched;
    } else {
      // Explicit tag/mood-only query without type: match strictly
      if (hasTags) {
        pool = filterTags(pool);
        if (pool.length === 0) return null;
      }
      if (hasMood) {
        pool = filterMood(pool);
        if (pool.length === 0) return null;
      }
    }

    // Anti-repeat: avoid recently selected items globally
    let candidates = pool.filter((i) => !this.recentSelections.includes(i.id));
    if (candidates.length === 0) candidates = pool;

    // Anti-repeat: avoid recently selected items for this user
    if (steamId && userHistory.length > 0) {
      const userFiltered = candidates.filter((i) => !userHistory.includes(i.id));
      if (userFiltered.length > 0) {
        candidates = userFiltered;
      }
    }

    // Weighted Random Selection
    const selected = this.weightedRandomSelect(candidates);
    if (selected) {
      this.recordSelection(selected.id, steamId);
    }

    return selected;
  }

  private weightedRandomSelect(items: VisualReplyItem[]): VisualReplyItem | null {
    if (items.length === 0) return null;
    if (items.length === 1) return items[0];

    let totalWeight = 0;
    for (const it of items) {
      totalWeight += Math.max(1, it.weight || 10);
    }

    let randomVal = Math.random() * totalWeight;
    for (const it of items) {
      const w = Math.max(1, it.weight || 10);
      if (randomVal < w) {
        return it;
      }
      randomVal -= w;
    }

    return items[items.length - 1];
  }

  private recordSelection(id: string, steamId?: string): void {
    this.lastSelectedAt.set(id, Date.now());
    this.recentSelections.push(id);
    if (this.recentSelections.length > this.maxHistory) {
      this.recentSelections.shift();
    }

    if (steamId) {
      let list = this.userRecentSelections.get(steamId);
      if (list) {
        // Refresh insertion order for LRU eviction
        this.userRecentSelections.delete(steamId);
      } else {
        list = [];
      }
      list.push(id);
      if (list.length > 10) {
        list.shift();
      }
      this.userRecentSelections.set(steamId, list);
      while (this.userRecentSelections.size > this.maxTrackedUsers) {
        const oldestKey = this.userRecentSelections.keys().next().value;
        if (oldestKey === undefined) break;
        this.userRecentSelections.delete(oldestKey);
      }
    }
  }
}

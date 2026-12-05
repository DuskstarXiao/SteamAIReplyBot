import * as crypto from 'crypto';
import { DeepSeekClient } from '../ai/deepseek';
import { InteractionUsersRepository, InteractionUserRecord } from '../db/repositories/interactionUsers';
import {
  OutreachCampaignRecord,
  OutreachRepository,
  OutreachTaskRecord
} from '../db/repositories/outreach';
import { NicknameResolver } from '../reply/nicknameResolver';
import { Logger } from '../utils/logger';

export const DEFAULT_OUTREACH_TEMPLATES: string[] = [
  '{nickname}，好久不见呀！最近在玩什么好游戏呢，有空来主页坐坐～',
  '好久没见{nickname}来串门啦，最近一切顺利吗？祝游戏把把顺风！',
  '{nickname}，最近忙啥呢～好久没互评了，来给你点个 +rep 祝天天开心！',
  '路过来看看老朋友{nickname}！最近欧气满满吧，有空常来逛逛～'
];

export interface DormantFriendItem extends InteractionUserRecord {
  days_inactive: number;
  effective_nickname: string | null;
  effective_nickname_source: 'manual' | 'wall_inferred' | 'local_rule' | 'none';
}

export interface OutreachPreviewItem {
  steamId: string;
  displayName: string;
  profileUrl: string;
  nicknameUsed: string | null;
  messageText: string;
  scheduledAt: string;
  daysInactive: number;
  redirectBoardUrl: string | null;
  redirectBoardTitle: string | null;
}

export interface CreateOutreachOptions {
  name?: string;
  steamIds?: string[];
  customItems?: Array<{ steamId: string; messageText: string }>;
  templates?: string[];
  useAiVariation?: boolean;
  minDelaySec?: number;
  maxDelaySec?: number;
  nowMs?: number;
}

/**
 * Safely interpolates `{nickname}` into an outreach template.
 * When nickname is absent, removes dangling punctuation/spaces so output always reads naturally.
 */
export function renderOutreachTemplate(template: string, nickname?: string | null): string {
  const cleanNick = (nickname || '').trim();
  let text = String(template || '').trim();
  if (!text) return '';

  if (cleanNick) {
    text = text.replace(/\{nickname\}/gi, cleanNick);
  } else {
    // Strip leading "{nickname}，" cleanly while preserving clause-separating commas when {nickname} appears mid-sentence
    text = text
      .replace(/^\s*\{nickname\}\s*[，,、：:]+\s*/i, '')
      .replace(/\s*\{nickname\}\s*/gi, '')
      .replace(/^[，,、：:\s]+/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return text;
}

/**
 * Splits a multi-template textarea input by `---` lines or blank lines into a clean template pool.
 */
export function parseTemplatePool(input: string | string[] | undefined): string[] {
  if (Array.isArray(input)) {
    const cleaned = input.map((s) => String(s || '').trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : [...DEFAULT_OUTREACH_TEMPLATES];
  }
  if (typeof input === 'string' && input.trim()) {
    const parts = input
      .split(/\r?\n\s*---+\s*\r?\n|\r?\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return [...DEFAULT_OUTREACH_TEMPLATES];
}

export class OutreachManager {
  public static readonly MAX_BATCH_SIZE = 50;
  public static readonly MIN_SAFE_DELAY_SEC = 45;

  constructor(
    private interactionRepo: InteractionUsersRepository,
    private outreachRepo: OutreachRepository,
    private nicknameResolver: NicknameResolver,
    private deepseek: DeepSeekClient | null,
    private logger: Logger
  ) {}

  public listDormantFriends(options: {
    minInteractions?: number;
    minReplied?: number;
    inactiveDays?: number;
    excludeContactedWithinDays?: number;
    onlyFavorites?: boolean;
    limit?: number;
    nowMs?: number;
  } = {}): DormantFriendItem[] {
    const nowMs = options.nowMs ?? Date.now();
    const raw = this.interactionRepo.listDormantFrequentFriends({
      ...options,
      nowMs
    });
    return raw.map((u) => {
      const lastTs = u.last_interaction_at ? new Date(u.last_interaction_at).getTime() : nowMs;
      const daysInactive = Number.isFinite(lastTs)
        ? Math.max(0, Math.floor((nowMs - lastTs) / (24 * 60 * 60 * 1000)))
        : 0;
      const meta = this.nicknameResolver.resolveWithMeta(u.steam_id, u.display_name || '');
      return {
        ...u,
        days_inactive: daysInactive,
        effective_nickname: meta.nickname,
        effective_nickname_source: meta.source
      };
    });
  }

  private async varyMessageWithAi(
    baseMessage: string,
    nickname: string | null,
    language: string = 'zh'
  ): Promise<string> {
    if (!this.deepseek) return baseMessage;
    const systemPrompt = [
      '你是 Steam 个人资料友好老友问候润色助手。',
      '请把给定问候语做轻微自然改写，保持亲切口语、简短（不超过 60 字），不加任何网址/链接/广告，不改变原意。',
      nickname ? `若原句包含称呼「${nickname}」，请自然保留该称呼。` : '不要臆造称呼。',
      `请使用与原句一致的语言（优先 ${language}），只返回 JSON：{"message": "改写后的问候"}`
    ].join('\n');

    try {
      const raw = await this.deepseek.generateChat(systemPrompt, `原问候语：${baseMessage}`, {
        temperature: 0.75,
        jsonResponse: true,
        timeoutMs: 10000,
        maxTokens: 160
      });
      if (!raw) return baseMessage;
      const parsed = JSON.parse(raw);
      const candidate = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
      const guard = DeepSeekClient.sanitizeOutboundReply(candidate);
      if (guard.safe && guard.text) {
        return guard.text;
      }
    } catch {}
    return baseMessage;
  }

  public async previewCampaign(options: CreateOutreachOptions): Promise<{
    items: OutreachPreviewItem[];
    templates: string[];
    minDelaySec: number;
    maxDelaySec: number;
  }> {
    const nowMs = options.nowMs ?? Date.now();
    const templates = parseTemplatePool(options.templates);
    const minDelaySec = Math.max(
      OutreachManager.MIN_SAFE_DELAY_SEC,
      Math.min(1800, Math.round(options.minDelaySec ?? 90))
    );
    const maxDelaySec = Math.max(
      minDelaySec,
      Math.min(3600, Math.round(options.maxDelaySec ?? 240))
    );

    const uniqueSteamIds: string[] = [];
    const seen = new Set<string>();
    const inputIds = options.customItems?.length
      ? options.customItems.map((i) => i.steamId)
      : options.steamIds || [];
    for (const sid of inputIds) {
      const clean = String(sid || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        uniqueSteamIds.push(clean);
      }
      if (uniqueSteamIds.length >= OutreachManager.MAX_BATCH_SIZE) break;
    }

    const customMsgMap = new Map<string, string>();
    for (const ci of options.customItems || []) {
      if (ci.steamId && typeof ci.messageText === 'string' && ci.messageText.trim()) {
        customMsgMap.set(ci.steamId.trim(), ci.messageText.trim());
      }
    }

    const items: OutreachPreviewItem[] = [];
    let cursorMs = nowMs + 15 * 1000;

    for (let idx = 0; idx < uniqueSteamIds.length; idx++) {
      const sid = uniqueSteamIds[idx];
      const user = this.interactionRepo.findBySteamId(sid);
      if (!user || user.blacklisted === 1) continue;

      const meta = this.nicknameResolver.resolveWithMeta(user.steam_id, user.display_name || '');
      const template = templates[idx % templates.length];
      let msg = customMsgMap.get(sid) || renderOutreachTemplate(template, meta.nickname);

      if (!customMsgMap.has(sid) && options.useAiVariation && this.deepseek) {
        msg = await this.varyMessageWithAi(msg, meta.nickname, user.language || 'zh');
      }

      const guard = DeepSeekClient.sanitizeOutboundReply(msg);
      if (!guard.safe) {
        msg = renderOutreachTemplate(DEFAULT_OUTREACH_TEMPLATES[idx % DEFAULT_OUTREACH_TEMPLATES.length], meta.nickname);
      } else {
        msg = guard.text;
      }

      const lastTs = user.last_interaction_at ? new Date(user.last_interaction_at).getTime() : nowMs;
      const daysInactive = Number.isFinite(lastTs)
        ? Math.max(0, Math.floor((nowMs - lastTs) / (24 * 60 * 60 * 1000)))
        : 0;

      if (idx > 0) {
        const stepSec = Math.floor(minDelaySec + Math.random() * (maxDelaySec - minDelaySec + 1));
        cursorMs += stepSec * 1000;
      }

      items.push({
        steamId: user.steam_id,
        displayName: user.display_name || user.steam_id,
        profileUrl: user.profile_url || `https://steamcommunity.com/profiles/${user.steam_id}`,
        nicknameUsed: meta.nickname,
        messageText: msg,
        scheduledAt: new Date(cursorMs).toISOString(),
        daysInactive,
        redirectBoardUrl: user.redirect_board_url || null,
        redirectBoardTitle: user.redirect_board_title || null
      });
    }

    return { items, templates, minDelaySec, maxDelaySec };
  }

  public async createCampaign(options: CreateOutreachOptions): Promise<{
    campaign: OutreachCampaignRecord;
    tasks: OutreachTaskRecord[];
  }> {
    const preview = await this.previewCampaign(options);
    if (preview.items.length === 0) {
      throw new Error('没有符合条件且未拉黑的目标老友可加入缓发队列');
    }

    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    const campaignId = `outreach_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const campaignName =
      (options.name || '').trim().slice(0, 60) ||
      `老友召回 (${preview.items.length} 人 · ${nowIso.slice(0, 10)})`;

    const campaign: OutreachCampaignRecord = {
      campaign_id: campaignId,
      name: campaignName,
      templates_json: JSON.stringify(preview.templates),
      use_ai_variation: options.useAiVariation ? 1 : 0,
      min_delay_sec: preview.minDelaySec,
      max_delay_sec: preview.maxDelaySec,
      total_count: preview.items.length,
      status: 'running',
      created_at: nowIso,
      updated_at: nowIso
    };

    const tasks: OutreachTaskRecord[] = preview.items.map((item, idx) => ({
      task_id: `${campaignId}_t${idx + 1}`,
      campaign_id: campaignId,
      steam_id: item.steamId,
      profile_url: item.profileUrl,
      display_name: item.displayName,
      nickname_used: item.nicknameUsed,
      message_text: item.messageText,
      status: 'scheduled',
      scheduled_at: item.scheduledAt,
      created_at: nowIso
    }));

    this.outreachRepo.createCampaignWithTasks(campaign, tasks);
    this.logger.info('OUTREACH_CAMPAIGN_CREATED', {
      campaignId,
      name: campaignName,
      totalCount: tasks.length,
      minDelaySec: preview.minDelaySec,
      maxDelaySec: preview.maxDelaySec,
      useAiVariation: Boolean(options.useAiVariation)
    });

    return { campaign, tasks };
  }
}

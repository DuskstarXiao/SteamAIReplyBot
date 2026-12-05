import * as fs from 'fs';
import * as path from 'path';
import { BotConfig, DEFAULT_CONFIG } from './schema';
import { getAppRoot, getDataDir } from '../utils/paths';
import { normalizeTimezone } from '../utils/time';

function parseBool(val: any, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'true' || low === '1' || low === 'yes') return true;
    if (low === 'false' || low === '0' || low === 'no') return false;
  }
  return fallback;
}

function parseClampedInt(val: any, fallback: number, min: number, max: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const n = typeof val === 'number' ? val : parseInt(String(val), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parseTimeHHMM(val: any, fallback: string): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed) ? trimmed : fallback;
}

export function sanitizeBotConfig(raw: Partial<BotConfig>): BotConfig {
  const cfg: BotConfig = {
    ...DEFAULT_CONFIG,
    ...raw
  };

  cfg.STEAM_PROFILE_URL = String(cfg.STEAM_PROFILE_URL || '').trim();
  cfg.DEEPSEEK_API_KEY = String(cfg.DEEPSEEK_API_KEY || '').trim();
  cfg.DEEPSEEK_MODEL = String(cfg.DEEPSEEK_MODEL || DEFAULT_CONFIG.DEEPSEEK_MODEL).trim() || DEFAULT_CONFIG.DEEPSEEK_MODEL;
  cfg.DEEPSEEK_BASE_URL = String(cfg.DEEPSEEK_BASE_URL || DEFAULT_CONFIG.DEEPSEEK_BASE_URL || '').trim() || DEFAULT_CONFIG.DEEPSEEK_BASE_URL;

  cfg.CHECK_INTERVAL_MIN_SECONDS = parseClampedInt(cfg.CHECK_INTERVAL_MIN_SECONDS, DEFAULT_CONFIG.CHECK_INTERVAL_MIN_SECONDS, 15, 3600);
  cfg.CHECK_INTERVAL_MAX_SECONDS = parseClampedInt(cfg.CHECK_INTERVAL_MAX_SECONDS, DEFAULT_CONFIG.CHECK_INTERVAL_MAX_SECONDS, 20, 7200);
  if (cfg.CHECK_INTERVAL_MIN_SECONDS > cfg.CHECK_INTERVAL_MAX_SECONDS) {
    cfg.CHECK_INTERVAL_MAX_SECONDS = cfg.CHECK_INTERVAL_MIN_SECONDS;
  }

  cfg.MIN_REPLY_DELAY_SECONDS = parseClampedInt(cfg.MIN_REPLY_DELAY_SECONDS, DEFAULT_CONFIG.MIN_REPLY_DELAY_SECONDS, 5, 3600);
  cfg.MAX_REPLY_DELAY_SECONDS = parseClampedInt(cfg.MAX_REPLY_DELAY_SECONDS, DEFAULT_CONFIG.MAX_REPLY_DELAY_SECONDS, 10, 7200);
  if (cfg.MIN_REPLY_DELAY_SECONDS > cfg.MAX_REPLY_DELAY_SECONDS) {
    cfg.MAX_REPLY_DELAY_SECONDS = cfg.MIN_REPLY_DELAY_SECONDS;
  }

  cfg.MAX_REPLIES_PER_HOUR = parseClampedInt(cfg.MAX_REPLIES_PER_HOUR, DEFAULT_CONFIG.MAX_REPLIES_PER_HOUR, 1, 120);
  cfg.MAX_REPLIES_PER_DAY = parseClampedInt(cfg.MAX_REPLIES_PER_DAY, DEFAULT_CONFIG.MAX_REPLIES_PER_DAY, 1, 500);
  cfg.MAX_HOLIDAY_MESSAGES_PER_DAY = parseClampedInt(cfg.MAX_HOLIDAY_MESSAGES_PER_DAY, DEFAULT_CONFIG.MAX_HOLIDAY_MESSAGES_PER_DAY, 0, 100);
  cfg.HOLIDAY_ACTIVE_DAYS = parseClampedInt(cfg.HOLIDAY_ACTIVE_DAYS, DEFAULT_CONFIG.HOLIDAY_ACTIVE_DAYS, 1, 365);
  cfg.HOLIDAY_SEND_START = parseTimeHHMM(cfg.HOLIDAY_SEND_START, DEFAULT_CONFIG.HOLIDAY_SEND_START);
  cfg.HOLIDAY_SEND_END = parseTimeHHMM(cfg.HOLIDAY_SEND_END, DEFAULT_CONFIG.HOLIDAY_SEND_END);

  cfg.DEFAULT_LANGUAGE = ['zh', 'en', 'ja'].includes(String(cfg.DEFAULT_LANGUAGE))
    ? (cfg.DEFAULT_LANGUAGE as 'zh' | 'en' | 'ja')
    : DEFAULT_CONFIG.DEFAULT_LANGUAGE;
  cfg.TIMEZONE = normalizeTimezone(cfg.TIMEZONE || DEFAULT_CONFIG.TIMEZONE);

  cfg.AI_REQUEST_DELAY_MS = parseClampedInt(cfg.AI_REQUEST_DELAY_MS, DEFAULT_CONFIG.AI_REQUEST_DELAY_MS, 0, 60000);
  cfg.MEMORY_WARNING_MB = parseClampedInt(cfg.MEMORY_WARNING_MB, DEFAULT_CONFIG.MEMORY_WARNING_MB, 128, 8192);
  cfg.MEMORY_CRITICAL_MB = parseClampedInt(cfg.MEMORY_CRITICAL_MB, DEFAULT_CONFIG.MEMORY_CRITICAL_MB, 200, 16384);
  if (cfg.MEMORY_WARNING_MB > cfg.MEMORY_CRITICAL_MB) {
    cfg.MEMORY_CRITICAL_MB = cfg.MEMORY_WARNING_MB + 100;
  }

  cfg.DRY_RUN = parseBool(cfg.DRY_RUN, DEFAULT_CONFIG.DRY_RUN);
  cfg.BOT_ENABLED = parseBool(cfg.BOT_ENABLED, DEFAULT_CONFIG.BOT_ENABLED);
  cfg.EMERGENCY_STOP = parseBool(cfg.EMERGENCY_STOP, DEFAULT_CONFIG.EMERGENCY_STOP);
  cfg.HEADLESS = parseBool(cfg.HEADLESS, DEFAULT_CONFIG.HEADLESS ?? true);
  cfg.CLASH_SUB_ENABLED = parseBool(cfg.CLASH_SUB_ENABLED, false);
  cfg.STEAM_ACCELERATOR_ENABLED = parseBool(cfg.STEAM_ACCELERATOR_ENABLED, false);
  cfg.NICKNAME_INFER_ENABLED = parseBool(cfg.NICKNAME_INFER_ENABLED, DEFAULT_CONFIG.NICKNAME_INFER_ENABLED ?? true);
  cfg.NICKNAME_INFER_MIN_INTERACTIONS = parseClampedInt(
    cfg.NICKNAME_INFER_MIN_INTERACTIONS,
    DEFAULT_CONFIG.NICKNAME_INFER_MIN_INTERACTIONS ?? 3,
    1,
    50
  );
  cfg.NICKNAME_INFER_AUTO_APPLY = parseBool(cfg.NICKNAME_INFER_AUTO_APPLY, DEFAULT_CONFIG.NICKNAME_INFER_AUTO_APPLY ?? true);
  cfg.NICKNAME_INFER_COOLDOWN_DAYS = parseClampedInt(
    cfg.NICKNAME_INFER_COOLDOWN_DAYS,
    DEFAULT_CONFIG.NICKNAME_INFER_COOLDOWN_DAYS ?? 14,
    1,
    90
  );
  cfg.MONITOR_OWN_PROFILE = parseBool(cfg.MONITOR_OWN_PROFILE, DEFAULT_CONFIG.MONITOR_OWN_PROFILE ?? true);
  cfg.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE = parseBool(
    cfg.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE,
    DEFAULT_CONFIG.REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE ?? true
  );
  cfg.REDIRECT_REQUIRE_SAME_OWNER = parseBool(
    cfg.REDIRECT_REQUIRE_SAME_OWNER,
    DEFAULT_CONFIG.REDIRECT_REQUIRE_SAME_OWNER ?? true
  );

  const upperBotMode = String(cfg.BOT_MODE || '').trim().toUpperCase();
  cfg.BOT_MODE = ['LOCAL_ONLY', 'AI_ENHANCED', 'DISABLED'].includes(upperBotMode)
    ? (upperBotMode as 'LOCAL_ONLY' | 'AI_ENHANCED' | 'DISABLED')
    : DEFAULT_CONFIG.BOT_MODE;

  const upperBrowserMode = String(cfg.BROWSER_MODE || '').trim().toUpperCase();
  cfg.BROWSER_MODE = ['AUTO', 'CHROME', 'EDGE'].includes(upperBrowserMode)
    ? (upperBrowserMode as 'AUTO' | 'CHROME' | 'EDGE')
    : 'AUTO';

  const lowTransportMode = String(cfg.TRANSPORT_MODE || 'auto').trim().toLowerCase();
  cfg.TRANSPORT_MODE = ['auto', 'http', 'browser'].includes(lowTransportMode)
    ? (lowTransportMode as 'auto' | 'http' | 'browser')
    : 'auto';

  cfg.CLASH_SUB_URL = String(cfg.CLASH_SUB_URL || '').trim();
  cfg.CLASH_SUB_SELECTED_NODE = String(cfg.CLASH_SUB_SELECTED_NODE || 'STEAM_AUTO').trim() || 'STEAM_AUTO';
  cfg.STEAM_ACCELERATOR_CUSTOM_IPS = String(cfg.STEAM_ACCELERATOR_CUSTOM_IPS || '').trim();
  cfg.PROXY_SERVER = String(cfg.PROXY_SERVER || '').trim();
  cfg.PROXY_BYPASS = String(cfg.PROXY_BYPASS ?? DEFAULT_CONFIG.PROXY_BYPASS ?? '').trim();
  cfg.PROXY_USERNAME = String(cfg.PROXY_USERNAME || '').trim();
  cfg.PROXY_PASSWORD = String(cfg.PROXY_PASSWORD || '').trim();
  cfg.BROWSER_HOST_RESOLVER_RULES = String(cfg.BROWSER_HOST_RESOLVER_RULES || '').trim();
  cfg.STEAM_TIMEOUT_MS = parseClampedInt(cfg.STEAM_TIMEOUT_MS, DEFAULT_CONFIG.STEAM_TIMEOUT_MS ?? 35000, 5000, 120000);

  return cfg;
}

export function loadConfig(configPath?: string): BotConfig {
  const merged: Record<string, any> = { ...DEFAULT_CONFIG };
  const root = getAppRoot();
  const dataDir = getDataDir();

  // 1. Read .env into a local map (NEVER mutate global process.env, so config.json edits via Web UI persist across restarts!)
  const envFileVars: Record<string, string> = {};
  const envCandidates = [
    path.resolve(dataDir, 'config', '.env'),
    path.resolve(dataDir, '.env'),
    path.resolve(root, '.env'),
    path.resolve(process.cwd(), '.env')
  ];

  for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
      try {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            const key = trimmed.substring(0, eqIdx).trim();
            const val = trimmed.substring(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
            if (key && envFileVars[key] === undefined) {
              envFileVars[key] = val;
            }
          }
        }
      } catch {
        // Ignore env read errors
      }
      break;
    }
  }

  const applyStringMap = (src: Record<string, string | undefined>) => {
    const keys = [
      'STEAM_PROFILE_URL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'DEEPSEEK_BASE_URL',
      'CHECK_INTERVAL_MIN_SECONDS', 'CHECK_INTERVAL_MAX_SECONDS', 'DRY_RUN',
      'MAX_REPLIES_PER_HOUR', 'MAX_REPLIES_PER_DAY', 'MAX_HOLIDAY_MESSAGES_PER_DAY',
      'HOLIDAY_ACTIVE_DAYS', 'HOLIDAY_SEND_START', 'HOLIDAY_SEND_END',
      'DEFAULT_LANGUAGE', 'TIMEZONE', 'MIN_REPLY_DELAY_SECONDS', 'MAX_REPLY_DELAY_SECONDS',
      'AI_REQUEST_DELAY_MS', 'MEMORY_WARNING_MB', 'MEMORY_CRITICAL_MB',
      'BOT_ENABLED', 'EMERGENCY_STOP', 'BOT_MODE', 'BROWSER_PATH', 'BROWSER_EXECUTABLE_PATH',
      'BROWSER_MODE', 'BROWSER_CHANNEL', 'HEADLESS', 'TRANSPORT_MODE',
      'NICKNAME_INFER_ENABLED', 'NICKNAME_INFER_MIN_INTERACTIONS',
      'NICKNAME_INFER_AUTO_APPLY', 'NICKNAME_INFER_COOLDOWN_DAYS',
      'MONITOR_OWN_PROFILE', 'REDIRECT_RESTRICTED_PROFILE_TO_SHAREDFILE',
      'REDIRECT_REQUIRE_SAME_OWNER',
      'CLASH_SUB_ENABLED', 'CLASH_SUB_URL', 'CLASH_SUB_SELECTED_NODE',
      'STEAM_ACCELERATOR_ENABLED', 'STEAM_ACCELERATOR_CUSTOM_IPS',
      'PROXY_SERVER', 'PROXY_BYPASS', 'PROXY_USERNAME', 'PROXY_PASSWORD',
      'BROWSER_HOST_RESOLVER_RULES', 'STEAM_TIMEOUT_MS'
    ];
    for (const k of keys) {
      if (src[k] !== undefined && src[k] !== '') {
        merged[k] = src[k];
      }
    }
    if (src.STEAM_PROXY_SERVER) merged.PROXY_SERVER = src.STEAM_PROXY_SERVER;
    if (src.STEAM_PROXY_BYPASS) merged.PROXY_BYPASS = src.STEAM_PROXY_BYPASS;
    if (src.BROWSER_PATH) merged.BROWSER_EXECUTABLE_PATH = src.BROWSER_PATH;
    if (src.BROWSER_EXECUTABLE_PATH) merged.BROWSER_PATH = src.BROWSER_EXECUTABLE_PATH;
  };

  // Precedence: DEFAULT_CONFIG < .env file < config.json < real OS process.env
  applyStringMap(envFileVars);

  // 2. Read config.json
  const configCandidates = configPath
    ? [path.resolve(configPath), path.resolve(root, configPath)]
    : [
        path.resolve(dataDir, 'config', 'config.json'),
        path.resolve(dataDir, 'config.json'),
        path.resolve(root, 'config.json'),
        path.resolve(root, 'config', 'config.json')
      ];

  for (const targetJsonPath of configCandidates) {
    if (fs.existsSync(targetJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(targetJsonPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          Object.assign(merged, parsed);
        }
        break;
      } catch (e) {
        console.warn(`[Config] Failed to parse config file at ${targetJsonPath}:`, (e as Error).message);
      }
    }
  }

  // 3. Real OS process.env overrides everything
  applyStringMap(process.env as Record<string, string | undefined>);

  return sanitizeBotConfig(merged);
}

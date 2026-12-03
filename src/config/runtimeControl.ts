import * as fs from 'fs';
import * as path from 'path';
import { getRuntimeControlPath } from '../utils/paths';
import { BotMode, BotLifecycleState } from './schema';

export interface RuntimeControlState {
  mode: BotMode;
  lifecycleState: BotLifecycleState;
  lastError?: string | null;

  botEnabled: boolean;
  emergencyStop: boolean;
  dryRunOverride?: boolean | null;
  updatedAt?: string;
  notes?: string;
}

export class RuntimeControl {
  private static customFilePath: string | null = null;
  private static lastGoodState: RuntimeControlState | null = null;

  public static setCustomPath(customPath: string): void {
    this.customFilePath = path.resolve(customPath);
    this.lastGoodState = null;
  }

  public static getFilePath(): string {
    return this.customFilePath || getRuntimeControlPath();
  }

  private static atomicWrite(filePath: string, data: RuntimeControlState): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  public static load(
    defaultBotEnabled: boolean = false,
    defaultEmergencyStop: boolean = false,
    defaultMode?: BotMode
  ): RuntimeControlState {
    const filePath = this.getFilePath();
    const fallbackMode: BotMode = defaultMode || (defaultBotEnabled ? 'AI_ENHANCED' : 'DISABLED');
    const fallbackState: BotLifecycleState = defaultBotEnabled ? 'WAITING' : 'STOPPED';

    if (!fs.existsSync(filePath)) {
      const initial: RuntimeControlState = {
        mode: fallbackMode,
        lifecycleState: fallbackState,
        lastError: null,
        botEnabled: defaultBotEnabled,
        emergencyStop: defaultEmergencyStop,
        dryRunOverride: null,
        updatedAt: new Date().toISOString(),
        notes: 'Edit this file at runtime to dynamically adjust mode, lifecycle state, or emergency-stop without restarting the bot.'
      };
      try {
        this.atomicWrite(filePath, initial);
      } catch {
        // Ignore write error
      }
      this.lastGoodState = initial;
      return { ...initial };
    }

    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(content);

      const emergencyStop = parsed.emergencyStop !== undefined ? Boolean(parsed.emergencyStop) : defaultEmergencyStop;
      let mode: BotMode = fallbackMode;
      let botEnabled: boolean = defaultBotEnabled;

      if (parsed.mode && ['LOCAL_ONLY', 'AI_ENHANCED', 'DISABLED'].includes(parsed.mode)) {
        mode = parsed.mode as BotMode;
        botEnabled = parsed.botEnabled !== undefined ? Boolean(parsed.botEnabled) : mode !== 'DISABLED';
        if (mode === 'DISABLED') botEnabled = false;
      } else if (parsed.botEnabled !== undefined) {
        botEnabled = Boolean(parsed.botEnabled);
        mode = botEnabled ? 'AI_ENHANCED' : 'DISABLED';
      }

      let lifecycleState: BotLifecycleState = fallbackState;
      if (
        parsed.lifecycleState &&
        ['STARTING', 'RUNNING', 'WAITING', 'STOPPING', 'STOPPED', 'ERROR'].includes(parsed.lifecycleState)
      ) {
        lifecycleState = parsed.lifecycleState as BotLifecycleState;
      }

      const loaded: RuntimeControlState = {
        mode,
        lifecycleState,
        lastError: parsed.lastError !== undefined ? parsed.lastError : null,
        botEnabled,
        emergencyStop,
        dryRunOverride: parsed.dryRunOverride !== undefined ? parsed.dryRunOverride : null,
        updatedAt: parsed.updatedAt,
        notes: typeof parsed.notes === 'string' ? parsed.notes : undefined
      };
      this.lastGoodState = loaded;
      return { ...loaded };
    } catch (e: any) {
      console.warn(`[RuntimeControl] Failed to parse ${filePath}:`, e.message);
      if (this.lastGoodState) {
        return { ...this.lastGoodState };
      }
      return {
        mode: fallbackMode,
        lifecycleState: fallbackState,
        lastError: null,
        botEnabled: defaultBotEnabled,
        emergencyStop: defaultEmergencyStop
      };
    }
  }

  public static update(state: Partial<RuntimeControlState>): RuntimeControlState {
    const filePath = this.getFilePath();
    const current = this.lastGoodState ? { ...this.lastGoodState } : this.load();

    let nextMode = state.mode !== undefined ? state.mode : current.mode;
    let nextBotEnabled = state.botEnabled !== undefined ? state.botEnabled : current.botEnabled;

    if (state.mode !== undefined && state.botEnabled === undefined) {
      nextBotEnabled = state.mode !== 'DISABLED';
    } else if (state.botEnabled !== undefined && state.mode === undefined) {
      if (state.botEnabled && nextMode === 'DISABLED') {
        nextMode = 'AI_ENHANCED';
      } else if (!state.botEnabled) {
        nextMode = 'DISABLED';
      }
    }

    const merged: RuntimeControlState = {
      ...current,
      ...state,
      mode: nextMode,
      botEnabled: nextBotEnabled,
      updatedAt: new Date().toISOString()
    };

    this.lastGoodState = merged;
    try {
      this.atomicWrite(filePath, merged);
    } catch (e: any) {
      console.warn(`[RuntimeControl] Atomic write warning for ${filePath}:`, e.message);
    }
    return { ...merged };
  }
}

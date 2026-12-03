import { execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { getRuntimeRoot } from './paths';

export interface AutostartStatusResult {
  enabled: boolean;
  taskName: string;
  trigger?: 'ONSTART' | 'ONLOGON' | 'UNKNOWN';
  targetCommand?: string;
  exeExists?: boolean;
  details?: string;
  rawOutput?: string;
  queryError?: boolean;
}

export interface AutostartActionResult {
  success: boolean;
  message: string;
  commandExecuted?: string;
  trigger?: 'ONSTART' | 'ONLOGON';
  launchMode?: 'exe' | 'vbs_fallback' | 'node_fallback';
}

function tokenizeSchtasksCommand(cmd: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && cmd[i + 1] === '"') {
      current += '"';
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) args.push(current);
  // Strip leading executable name ("schtasks" / "schtasks.exe")
  if (args.length > 0 && /^schtasks(\.exe)?$/i.test(args[0])) {
    args.shift();
  }
  return args;
}

function formatSchtasksDelay(delaySec: number): string {
  const clamped = Math.max(0, Math.min(9999 * 60 + 59, Math.floor(delaySec)));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(4, '0')}:${String(secs).padStart(2, '0')}`;
}

export class WindowsServiceHelper {
  public static readonly TASK_NAME = 'SteamAIReplyBotDaemon';
  public static readonly SCHTASKS_TIMEOUT_MS = 3000;

  public static resolveTargetExe(customExePath?: string): string {
    if (customExePath && fs.existsSync(customExePath)) {
      return path.resolve(customExePath);
    }

    const root = getRuntimeRoot();
    const candidate1 = path.resolve(root, 'SteamAIReplyBot.exe');
    if (fs.existsSync(candidate1)) return candidate1;

    const candidate2 = path.resolve(root, 'release', 'SteamAIReplyBot.exe');
    if (fs.existsSync(candidate2)) return candidate2;

    const candidate3 = path.resolve(process.cwd(), 'SteamAIReplyBot.exe');
    if (fs.existsSync(candidate3)) return candidate3;

    return candidate1;
  }

  /**
   * Pluggable runner for executing schtasks with strict timeout and ZERO shell interpolation.
   */
  public static executeSchtasks: (cmd: string, timeoutMs?: number) => { stdout: string; error?: any } = (
    cmd: string,
    timeoutMs: number = 3000
  ) => {
    try {
      const argv = tokenizeSchtasksCommand(cmd);
      const output = execFileSync('schtasks.exe', argv, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        windowsHide: true
      });
      return { stdout: output };
    } catch (err: any) {
      return { stdout: '', error: err };
    }
  };

  /**
   * Inspects the current registration status of the Windows Task Scheduler task.
   * Uses `/fo LIST /v` so Trigger and Task To Run fields are reliably emitted.
   */
  public static getAutostartStatus(taskName: string = this.TASK_NAME): AutostartStatusResult {
    const safeName = taskName.replace(/["&|<>^%]/g, '');
    const res = this.executeSchtasks(`schtasks /query /tn "${safeName}" /fo LIST /v`, this.SCHTASKS_TIMEOUT_MS);
    if (res.error) {
      const err = res.error;
      const isTimeout = err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
      if (isTimeout) {
        console.warn(`[TaskScheduler] Query for task '${safeName}' timed out after ${this.SCHTASKS_TIMEOUT_MS}ms.`);
      }
      return {
        enabled: false,
        taskName: safeName,
        queryError: isTimeout,
        details: isTimeout
          ? `Querying task '${safeName}' timed out after ${this.SCHTASKS_TIMEOUT_MS}ms.`
          : `Task '${safeName}' is not registered or cannot be queried.`
      };
    }

    const output = res.stdout;
    let trigger: 'ONSTART' | 'ONLOGON' | 'UNKNOWN' = 'UNKNOWN';
    const upper = output.toUpperCase();
    if (
      upper.includes('ONSTART') ||
      upper.includes('AT SYSTEM STARTUP') ||
      upper.includes('AT STARTUP') ||
      upper.includes('开机时') ||
      upper.includes('启动时') ||
      upper.includes('系统启动')
    ) {
      trigger = 'ONSTART';
    } else if (
      upper.includes('ONLOGON') ||
      upper.includes('AT LOGON') ||
      upper.includes('登录时') ||
      upper.includes('用户登录')
    ) {
      trigger = 'ONLOGON';
    }

    let targetCommand: string | undefined;
    const match = output.match(/(?:Task To Run|要运行的任务)\s*:\s*(.+)/i);
    if (match && match[1]) {
      targetCommand = match[1].trim();
    }

    const exeExists = fs.existsSync(this.resolveTargetExe());

    return {
      enabled: true,
      taskName: safeName,
      trigger,
      targetCommand,
      exeExists,
      details: `Task '${safeName}' is registered in Windows Task Scheduler (Trigger: ${trigger}).`,
      rawOutput: output
    };
  }

  public static resolveAutostartTargetCommand(options?: {
    exePath?: string;
    preferNodeFallback?: boolean;
    dryRun?: boolean;
  }): { taskRun: string; launchMode: 'exe' | 'vbs_fallback' | 'node_fallback' } {
    const targetExe = this.resolveTargetExe(options?.exePath);
    const exeExists = fs.existsSync(targetExe);

    if (!options?.preferNodeFallback && (exeExists || options?.dryRun)) {
      return {
        taskRun: `"${targetExe}" --background --headless`,
        launchMode: 'exe'
      };
    }

    const root = getRuntimeRoot();
    const candidates = [root, path.resolve(root, 'release'), process.cwd()];
    for (const dir of candidates) {
      const nodeExe = path.join(dir, 'bin', 'node.exe');
      const bootstrapJs = path.join(dir, 'bootstrap.js');
      if (fs.existsSync(nodeExe) && fs.existsSync(bootstrapJs)) {
        return {
          taskRun: `"${nodeExe}" --preserve-symlinks --preserve-symlinks-main "${bootstrapJs}" --background --headless`,
          launchMode: 'node_fallback'
        };
      }
      const vbsPath = path.join(dir, 'start-background.vbs');
      if (fs.existsSync(vbsPath)) {
        return {
          taskRun: `wscript.exe //B //NoLogo "${vbsPath}" --background --headless`,
          launchMode: 'vbs_fallback'
        };
      }
    }

    return {
      taskRun: `"${targetExe}" --background --headless`,
      launchMode: 'exe'
    };
  }

  public static enableAutostart(options?: {
    exePath?: string;
    trigger?: 'ONSTART' | 'ONLOGON';
    taskName?: string;
    dryRun?: boolean;
    delaySeconds?: number;
    preferNodeFallback?: boolean;
  }): AutostartActionResult {
    const taskName = (options?.taskName || this.TASK_NAME).replace(/["&|<>^%]/g, '');
    const trigger = options?.trigger || 'ONLOGON';
    const { taskRun, launchMode } = this.resolveAutostartTargetCommand({
      exePath: options?.exePath,
      preferNodeFallback: options?.preferNodeFallback,
      dryRun: options?.dryRun
    });
    const delaySec = options?.delaySeconds !== undefined ? options?.delaySeconds : 30;
    const delayArg = delaySec > 0 ? ` /delay ${formatSchtasksDelay(delaySec)}` : '';
    const escapedTaskRun = taskRun.replace(/"/g, '\\"');

    let cmd = '';
    if (trigger === 'ONSTART') {
      cmd = `schtasks /create /tn "${taskName}" /tr "${escapedTaskRun}"${delayArg} /sc onstart /ru "SYSTEM" /rl highest /f`;
    } else {
      cmd = `schtasks /create /tn "${taskName}" /tr "${escapedTaskRun}"${delayArg} /sc onlogon /rl highest /f`;
    }

    if (options?.dryRun) {
      return {
        success: true,
        message: `[DryRun] Autostart command verified for '${taskName}' with trigger [${trigger}] (mode: ${launchMode}).`,
        commandExecuted: cmd,
        trigger,
        launchMode
      };
    }

    console.log(`[TaskScheduler] Configuring autostart task '${taskName}' with trigger [${trigger}] (mode: ${launchMode})...`);
    const res = this.executeSchtasks(cmd, this.SCHTASKS_TIMEOUT_MS);
    if (res.error) {
      const err = res.error;
      const isTimeout = err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
      const errMsg = isTimeout
        ? `Task registration timed out after ${this.SCHTASKS_TIMEOUT_MS}ms.`
        : (err.stderr ? err.stderr.toString().trim() : (err.message || String(err)));
      console.error(`[TaskScheduler] Failed to configure autostart task '${taskName}':`, errMsg);
      return {
        success: false,
        message: errMsg,
        commandExecuted: cmd,
        trigger,
        launchMode
      };
    }

    const msg = `Successfully registered '${taskName}' with trigger ${trigger} (mode: ${launchMode}).`;
    console.log(`[TaskScheduler] ${msg}`);
    return {
      success: true,
      message: msg,
      commandExecuted: cmd,
      trigger,
      launchMode
    };
  }

  public static disableAutostart(taskName: string = this.TASK_NAME): AutostartActionResult {
    const safeName = taskName.replace(/["&|<>^%]/g, '');
    const cmd = `schtasks /delete /tn "${safeName}" /f`;

    const currentStatus = this.getAutostartStatus(safeName);
    if (currentStatus.queryError) {
      return {
        success: false,
        message: currentStatus.details || `Failed to inspect task '${safeName}' before deletion.`,
        commandExecuted: cmd
      };
    }
    if (!currentStatus.enabled) {
      return {
        success: true,
        message: `Task '${safeName}' was not registered (already disabled).`,
        commandExecuted: cmd
      };
    }

    console.log(`[TaskScheduler] Removing autostart task '${safeName}'...`);
    const res = this.executeSchtasks(cmd, this.SCHTASKS_TIMEOUT_MS);
    if (res.error) {
      const afterStatus = this.getAutostartStatus(safeName);
      if (!afterStatus.queryError && !afterStatus.enabled) {
        return {
          success: true,
          message: `Task '${safeName}' is successfully disabled.`,
          commandExecuted: cmd
        };
      }
      const err = res.error;
      const isTimeout = err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
      const errMsg = isTimeout
        ? `Task removal timed out after ${this.SCHTASKS_TIMEOUT_MS}ms.`
        : (err.stderr ? err.stderr.toString().trim() : (err.message || String(err)));
      console.error(`[TaskScheduler] Failed to disable autostart task '${safeName}':`, errMsg);
      return {
        success: false,
        message: errMsg,
        commandExecuted: cmd
      };
    }

    const msg = `Successfully removed scheduled task '${safeName}'.`;
    console.log(`[TaskScheduler] ${msg}`);
    return {
      success: true,
      message: msg,
      commandExecuted: cmd
    };
  }

  public static installTaskScheduler(exePath?: string, trigger: 'ONSTART' | 'ONLOGON' = 'ONLOGON'): boolean {
    return this.enableAutostart({ exePath, trigger }).success;
  }

  public static uninstallTaskScheduler(taskName: string = this.TASK_NAME): boolean {
    return this.disableAutostart(taskName).success;
  }
}

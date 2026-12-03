import * as fs from 'fs';
import * as path from 'path';
import { getLogsDir } from './paths';

export interface LogEntry {
  id: number;
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  event: string;
  details?: any;
}

export type LogListener = (entry: LogEntry) => void;

export class Logger {
  private logDir: string;
  private memoryLogs: LogEntry[] = [];
  private readonly maxMemoryLogs: number = 500;
  private nextLogId: number = 1;
  private listeners: Set<LogListener> = new Set();
  private timezone?: string;

  constructor(customLogDir?: string, timezone?: string) {
    this.logDir = customLogDir || getLogsDir();
    this.timezone = timezone;
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
    this.cleanOldLogs(30);
  }

  public setTimezone(tz: string): void {
    this.timezone = tz;
  }

  public subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getTodayLogFile(): string {
    let today = new Date().toISOString().substring(0, 10);
    if (this.timezone) {
      try {
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: this.timezone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        }).formatToParts(new Date());
        const y = parts.find((p) => p.type === 'year')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const d = parts.find((p) => p.type === 'day')?.value;
        if (y && m && d) today = `${y}-${m}-${d}`;
      } catch {
        // Fallback to UTC ISO date
      }
    }
    return path.join(this.logDir, `${today}.log`);
  }

  public log(level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', event: string, details?: any): void {
    const now = new Date().toISOString();
    let sanitizedDetails = '';
    let safeMemoryDetails: any = undefined;

    if (details !== undefined && details !== null) {
      if (typeof details === 'string') {
        sanitizedDetails = this.sanitize(details);
        safeMemoryDetails = sanitizedDetails;
      } else {
        try {
          const seen = new WeakSet();
          const rawJson = JSON.stringify(details, (_key, val) => {
            if (typeof val === 'object' && val !== null) {
              if (seen.has(val)) return '[Circular]';
              seen.add(val);
            }
            if (typeof val === 'bigint') return val.toString();
            return val;
          });
          sanitizedDetails = this.sanitize(rawJson);
          try {
            safeMemoryDetails = JSON.parse(sanitizedDetails);
          } catch {
            safeMemoryDetails = sanitizedDetails;
          }
        } catch {
          sanitizedDetails = '[Unserializable details]';
          safeMemoryDetails = sanitizedDetails;
        }
      }
    }

    const entry: LogEntry = {
      id: this.nextLogId++,
      timestamp: now,
      level,
      event,
      details: safeMemoryDetails
    };

    this.memoryLogs.push(entry);
    if (this.memoryLogs.length > this.maxMemoryLogs) {
      this.memoryLogs.shift();
    }

    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // Never let UI listener crash logging
      }
    }

    const logLine = `[${now}] [${level}] [${event}] ${sanitizedDetails}\n`;

    if (level === 'ERROR') {
      console.error(`[${level}] ${event}:`, sanitizedDetails);
    } else if (level === 'WARN') {
      console.warn(`[${level}] ${event}:`, sanitizedDetails);
    } else {
      console.log(`[${level}] ${event}:`, sanitizedDetails);
    }

    try {
      fs.appendFileSync(this.getTodayLogFile(), logLine, 'utf8');
    } catch {
      // Ignore write errors
    }
  }

  public info(event: string, details?: any): void {
    this.log('INFO', event, details);
  }

  public warn(event: string, details?: any): void {
    this.log('WARN', event, details);
  }

  public error(event: string, details?: any): void {
    this.log('ERROR', event, details);
  }

  public getRecentLogs(limit: number = 200, sinceId?: number): LogEntry[] {
    const safeLimit = Math.min(Math.max(1, limit), this.maxMemoryLogs);
    if (sinceId !== undefined && sinceId > 0) {
      return this.memoryLogs.filter((l) => l.id > sinceId).slice(-safeLimit);
    }
    return this.memoryLogs.slice(-safeLimit);
  }

  private sanitize(str: string): string {
    return str
      .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[a-zA-Z0-9_-]{10,}/gi, '$1***MASKED***')
      .replace(/sk-[a-zA-Z0-9_-]{15,}/gi, 'sk-***MASKED***')
      .replace(/(steamLoginSecure|steamRefresh_steam|refreshToken|refresh_token)["']?\s*[:=]\s*["']?[a-zA-Z0-9%._-]{10,}/gi, '$1=***MASKED***')
      .replace(/(sessionid["']?\s*[:=]\s*["']?)[a-zA-Z0-9%_-]{12,}/gi, '$1***MASKED***')
      .replace(/(password["']?\s*[:=]\s*["'])[^"']+(["'])/gi, '$1***MASKED***$2')
      .replace(/(Bearer\s+)[a-zA-Z0-9._-]{12,}/gi, '$1***MASKED***')
      .replace(/([?&](?:token|key|password|secret)=)[^&\s"'`]+/gi, '$1***MASKED***')
      .replace(/((?:https?|socks5h?):\/\/[^:@\s/]+:)[^@\s/]+@/gi, '$1***MASKED***@');
  }

  public cleanOldLogs(retentionDays: number = 30): void {
    try {
      if (!fs.existsSync(this.logDir)) return;
      const files = fs.readdirSync(this.logDir);
      const now = Date.now();
      const cutoffMs = retentionDays * 24 * 60 * 60 * 1000;

      for (const file of files) {
        if (!file.endsWith('.log')) continue;
        const filePath = path.join(this.logDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > cutoffMs) {
            fs.unlinkSync(filePath);
          }
        } catch {
          // Skip individual locked files without aborting remaining cleanup
        }
      }
    } catch {
      // Ignore directory read error
    }
  }
}

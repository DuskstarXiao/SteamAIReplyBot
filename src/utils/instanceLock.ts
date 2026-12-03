import * as net from 'net';
import * as fs from 'fs';
import { getLockFilePath } from './paths';

export const BOT_INSTANCE_MUTEX_PORT = 31989;

export interface InstanceInfo {
  pid: number;
  url: string | null;
  noUi: boolean;
  startedAt: string;
}

export class BotInstanceLock {
  private server: net.Server | null = null;
  private lockFilePath: string;
  private currentInfo: InstanceInfo;
  private acquired: boolean = false;

  constructor(noUi: boolean = false) {
    this.lockFilePath = getLockFilePath();
    this.currentInfo = {
      pid: process.pid,
      url: noUi ? null : 'http://127.0.0.1:3000',
      noUi,
      startedAt: new Date().toISOString()
    };
  }

  public updateInfo(partial: Partial<InstanceInfo>): void {
    Object.assign(this.currentInfo, partial);
    if (this.acquired) {
      this.syncLockFile();
    }
  }

  private syncLockFile(): void {
    try {
      const tmp = `${this.lockFilePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.currentInfo, null, 2), 'utf8');
      fs.renameSync(tmp, this.lockFilePath);
    } catch {}
  }

  public async acquire(): Promise<{ acquired: boolean; existing?: InstanceInfo }> {
    const attemptBind = (): Promise<{ acquired: boolean; existing?: InstanceInfo; retryableDeadHolder?: boolean }> =>
      new Promise((resolve) => {
        const s = net.createServer((socket) => {
          try {
            socket.write(JSON.stringify(this.currentInfo) + '\n');
            socket.end();
          } catch {}
        });

        s.once('error', async (err: any) => {
          try { s.close(); } catch {}
          if (err.code === 'EADDRINUSE') {
            const existing = await this.queryExistingInstance();
            if (existing && existing.pid > 0 && this.isProcessAlive(existing.pid)) {
              resolve({ acquired: false, existing });
              return;
            }
            // Port held by unknown/non-responding process or exiting previous instance:
            // NEVER switch to an alternative port (breaks mutual exclusion!).
            resolve({ acquired: false, existing, retryableDeadHolder: true });
          } else {
            // Fail closed on unexpected socket errors to prevent dual-instance DB corruption
            resolve({ acquired: false, existing: this.fallbackReadLockFile() });
          }
        });

        s.once('listening', () => {
          this.server = s;
          this.acquired = true;
          this.syncLockFile();
          resolve({ acquired: true });
        });

        s.listen(BOT_INSTANCE_MUTEX_PORT, '127.0.0.1');
      });

    const first = await attemptBind();
    if (first.acquired || !first.retryableDeadHolder) {
      return { acquired: first.acquired, existing: first.existing };
    }

    // Brief retry in case the previous process was mid-exit releasing the port
    await new Promise((r) => setTimeout(r, 300));
    const second = await attemptBind();
    return { acquired: second.acquired, existing: second.existing };
  }

  private queryExistingInstance(): Promise<InstanceInfo> {
    return new Promise<InstanceInfo>((resolve) => {
      const socket = new net.Socket();
      let data = '';
      let settled = false;
      const done = (info: InstanceInfo) => {
        if (settled) return;
        settled = true;
        resolve(info);
      };

      socket.setTimeout(1000);
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        if (data.includes('\n')) {
          socket.end();
        }
      });
      socket.once('end', () => {
        try {
          const parsed = JSON.parse(data.trim());
          done(parsed);
        } catch {
          done(this.fallbackReadLockFile());
        }
      });
      socket.once('error', () => done(this.fallbackReadLockFile()));
      socket.once('timeout', () => {
        socket.destroy();
        done(this.fallbackReadLockFile());
      });
      socket.connect(BOT_INSTANCE_MUTEX_PORT, '127.0.0.1');
    });
  }

  private fallbackReadLockFile(): InstanceInfo {
    try {
      if (fs.existsSync(this.lockFilePath)) {
        return JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
      }
    } catch {}
    return {
      pid: 0,
      url: 'http://127.0.0.1:3000',
      noUi: false,
      startedAt: new Date().toISOString()
    };
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  public release(): void {
    const wasAcquired = this.acquired;
    this.acquired = false;

    if (wasAcquired) {
      try {
        if (fs.existsSync(this.lockFilePath)) {
          const raw = fs.readFileSync(this.lockFilePath, 'utf8');
          const parsed = JSON.parse(raw);
          if (!parsed || parsed.pid === process.pid) {
            fs.unlinkSync(this.lockFilePath);
          }
        }
      } catch {
        // Ignore lockfile cleanup errors
      }
    }

    if (this.server) {
      try { this.server.close(); } catch {}
      this.server = null;
    }
  }
}

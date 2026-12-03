import * as path from 'path';
import * as fs from 'fs';
import { exec } from 'child_process';
import { Logger } from '../utils/logger';
import { getBrowserProfileDir, getPlaywrightTempDir, getBrowsersDir } from '../utils/paths';

export type BrowserMode = 'AUTO' | 'CHROME' | 'EDGE';

export interface SteamBrowserOptions {
  headless?: boolean;
  profileDir?: string;
  tempDir?: string;
  executablePath?: string;
  browserMode?: BrowserMode;
  channel?: string;
  proxyServer?: string;
  proxyBypass?: string;
  proxyUsername?: string;
  proxyPassword?: string;
  hostResolverRules?: string;
  spkiPin?: string;
}

export interface ResolvedBrowserInfo {
  browserName: 'Google Chrome' | 'Microsoft Edge' | 'Custom Chromium' | 'Playwright Bundled';
  executablePath: string;
}

export class BrowserLifecycleError extends Error {
  public readonly isLifecycleError = true;
  constructor(message: string) {
    super(message);
    this.name = 'BrowserLifecycleError';
  }
}

export interface BrowserBootCheckResult {
  profile: string;
  existingEdgeProcess: boolean;
  staleLockDetected: boolean;
  lockCleanup: boolean;
  launchAttempt: number;
}

export class SteamBrowserManager {
  private playwright: any = null;
  private browserContext: any = null;
  private logger: Logger;
  private profileDir: string;
  private tempDir: string;
  private headless: boolean;
  private executablePath?: string;
  private browserMode: BrowserMode;
  private channel?: string;
  private proxyServer?: string;
  private proxyBypass?: string;
  private proxyUsername?: string;
  private proxyPassword?: string;
  private hostResolverRules?: string;
  private spkiPin?: string;
  private contextId: string = '';
  private chromiumPid: number | null = null;
  private selectedBrowserInfo: ResolvedBrowserInfo | null = null;
  private isClosing: boolean = false;
  private contextCreatedAt: number = 0;
  private cachedChromiumMemoryMb: number = 0;
  private lastChromiumMemoryCheckAt: number = 0;
  private activePages: Set<any> = new Set();
  private inFlightGetContext: Promise<any> | null = null;
  private inFlightReset: Promise<void> | null = null;
  private inFlightClose: Promise<void> | null = null;
  private resetAbortedByClose: boolean = false;
  private insideResetClose: boolean = false;
  private launchedRealContext: boolean = false;
  private slowCdnAbortUntil: number = 0;
  private scriptAllowedPages: WeakSet<any> = new WeakSet<any>();

  public enableFastHtmlFallback(durationMs: number = 30 * 60 * 1000): void {
    this.slowCdnAbortUntil = Date.now() + durationMs;
  }

  public isFastHtmlFallbackEnabled(): boolean {
    return Date.now() < this.slowCdnAbortUntil;
  }

  /**
   * Builds a User-Agent matching the actual installed Chrome/Edge binary major version
   * so User-Agent aligns with Chromium's Sec-CH-UA client hints (never stale Chrome/122 or HeadlessChrome).
   */
  public static resolveMatchingUserAgent(executablePath?: string): string {
    const exeLower = (executablePath || '').toLowerCase();
    const isEdge = exeLower.includes('msedge');
    let majorVersion = '136';

    if (executablePath) {
      try {
        const appDir = path.dirname(executablePath);
        if (fs.existsSync(appDir)) {
          const versions = fs
            .readdirSync(appDir)
            .map(name => {
              const m = name.match(/^(\d{2,3})\.\d+\.\d+\.\d+$/);
              return m ? parseInt(m[1], 10) : 0;
            })
            .filter(v => v >= 100)
            .sort((a, b) => b - a);
          if (versions.length > 0) {
            majorVersion = String(versions[0]);
          }
        }
      } catch {
        // Fallback to modern major version
      }
    }

    if (isEdge) {
      return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36 Edg/${majorVersion}.0.0.0`;
    }
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`;
  }

  public static normalizeProxyServer(raw?: string): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!trimmed.includes('://')) {
      return `http://${trimmed}`;
    }
    return trimmed;
  }

  constructor(logger: Logger, options: SteamBrowserOptions = {}) {
    this.logger = logger;
    this.headless = options.headless !== undefined ? options.headless : true;
    this.profileDir = path.resolve(options.profileDir || getBrowserProfileDir());
    this.tempDir = path.resolve(options.tempDir || getPlaywrightTempDir());
    this.executablePath = options.executablePath;
    this.browserMode = options.browserMode || 'AUTO';
    this.channel = options.channel;
    this.proxyServer = SteamBrowserManager.normalizeProxyServer(options.proxyServer);
    this.proxyBypass = options.proxyBypass ? options.proxyBypass.trim() : undefined;
    this.proxyUsername = options.proxyUsername ? options.proxyUsername.trim() : undefined;
    this.proxyPassword = options.proxyPassword ? options.proxyPassword.trim() : undefined;
    this.hostResolverRules = options.hostResolverRules ? options.hostResolverRules.trim() : undefined;
    this.spkiPin = options.spkiPin ? options.spkiPin.trim() : undefined;

    if (!fs.existsSync(this.profileDir)) {
      fs.mkdirSync(this.profileDir, { recursive: true });
    }

    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }

    if (this.profileDir.toLowerCase() === this.tempDir.toLowerCase()) {
      throw new Error(`Profile directory and temp directory must not be the same: ${this.profileDir}`);
    }
  }

  /**
   * Returns PIDs of Edge/Chrome processes whose command line explicitly locks this bot's profileDir.
   * Never matches the user's unrelated desktop Edge/Chrome windows.
   */
  private getProfileProcessPidsWindows(): number[] {
    if (process.platform !== 'win32') return [];
    try {
      const { execSync } = require('child_process');
      const normProfile = this.profileDir.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
      const escapedForPs = normProfile.replace(/'/g, "''");
      const psCmd = `powershell -NoProfile -Command "$t='${escapedForPs}'; Get-CimInstance Win32_Process -Filter \\"Name='msedge.exe' OR Name='chrome.exe'\\" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Replace('/','\\\\').Contains($t) } | Select-Object -ExpandProperty ProcessId"`;
      const stdout = execSync(psCmd, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
        windowsHide: true
      });
      if (!stdout || typeof stdout !== 'string') return [];
      return stdout
        .split(/\r?\n/)
        .map(s => parseInt(s.trim(), 10))
        .filter(n => !isNaN(n) && n > 0 && n !== process.pid);
    } catch {
      return [];
    }
  }

  /**
   * Checks if a browser process is actively occupying THIS bot's isolated profileDir.
   */
  public isEdgeProcessActive(): boolean {
    if (process.platform !== 'win32') return false;
    return this.getProfileProcessPidsWindows().length > 0;
  }

  /**
   * Browser Profile Health Check:
   * 1. Detects Chromium lock artifacts in data/cookies:
   *    - SingletonLock, SingletonSocket, SingletonCookie, lockfile
   * 2. Distinguishes live browser occupancy vs stale post-crash locks.
   * 3. Safely removes only orphan lock files without touching cookies, Local State, or Steam session.
   */
  public checkAndCleanProfileLocks(): { staleLockDetected: boolean; lockCleanup: boolean; activeProcess: boolean } {
    const lockFiles = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile'];
    const existingLocks = lockFiles.filter(lockName => fs.existsSync(path.join(this.profileDir, lockName)));
    if (existingLocks.length === 0) {
      return { staleLockDetected: false, lockCleanup: false, activeProcess: false };
    }

    const staleLockDetected = true;
    let lockCleanup = false;
    const activeProcess = this.isEdgeProcessActive();

    for (const lockName of existingLocks) {
      const lockPath = path.join(this.profileDir, lockName);
      if (!activeProcess) {
        try {
          fs.unlinkSync(lockPath);
          lockCleanup = true;
        } catch (e: any) {
          this.logger.warn('PROFILE_LOCK_REMOVE_FAILED', { file: lockName, error: e.message });
        }
      } else {
        this.logger.warn('PROFILE_LOCK_ACTIVE_PROCESS_PRESERVED', { file: lockName, reason: 'Edge process is running' });
      }
    }

    return { staleLockDetected, lockCleanup, activeProcess };
  }

  private loadPlaywright(): any {
    if (this.playwright) return this.playwright;
    try {
      this.playwright = require('playwright');
      return this.playwright;
    } catch {
      try {
        const userHome = process.env.USERPROFILE || process.env.HOME || '';
        const codexPath = userHome ? path.join(userHome, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright') : '';
        if (codexPath && fs.existsSync(codexPath)) {
          this.playwright = require(codexPath);
          return this.playwright;
        }
      } catch {}
      throw new Error('[BROWSER_ERROR] Playwright module not found. Run "npm install playwright".');
    }
  }

  /**
   * Discovers candidate browser executable paths on the current system.
   */
  public static getStandardChromeCandidates(): string[] {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ].filter(Boolean);
  }

  public static getStandardEdgeCandidates(): string[] {
    return [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ].filter(Boolean);
  }

  /**
   * Resolves browser executable according to configured mode and priorities:
   * 1. Explicitly configured executablePath (must exist, else throws)
   * 2. BROWSER_MODE === 'CHROME': Checks Chrome candidates (must exist, else throws)
   * 3. BROWSER_MODE === 'EDGE': Checks Edge candidates (must exist, else throws)
   * 4. BROWSER_MODE === 'AUTO' (Default):
   *    - Release bundled Chrome/Chromium
   *    - Google Chrome (standard installation paths)
   *    - Microsoft Edge (standard installation paths)
   *    - Playwright bundled chromium
   *    - Throws error if no compatible Chromium browser found
   */
  public resolveExecutablePath(): string {
    const mode = (this.browserMode || 'AUTO').toUpperCase() as BrowserMode;

    // 1. Explicit custom executable path specified
    if (this.executablePath && this.executablePath.trim()) {
      const explicit = path.resolve(this.executablePath.trim());
      if (!fs.existsSync(explicit)) {
        throw new Error(`[BROWSER_ERROR] Configured browser executable path does not exist: "${explicit}"`);
      }
      this.selectedBrowserInfo = {
        browserName: explicit.toLowerCase().includes('msedge') ? 'Microsoft Edge' : explicit.toLowerCase().includes('chrome') ? 'Google Chrome' : 'Custom Chromium',
        executablePath: explicit
      };
      this.logger.info('BROWSER_SELECTED', {
        browserName: this.selectedBrowserInfo.browserName,
        executablePath: explicit,
        mode: 'EXPLICIT_CONFIG'
      });
      return explicit;
    }

    // 2. Explicit CHROME mode
    if (mode === 'CHROME') {
      const chromeCandidates = SteamBrowserManager.getStandardChromeCandidates();
      for (const cand of chromeCandidates) {
        if (fs.existsSync(cand)) {
          this.selectedBrowserInfo = { browserName: 'Google Chrome', executablePath: cand };
          this.logger.info('BROWSER_SELECTED', {
            browserName: 'Google Chrome',
            executablePath: cand,
            mode: 'CHROME'
          });
          return cand;
        }
      }
      throw new Error(
        `[BROWSER_ERROR] Google Chrome was explicitly requested (BROWSER_MODE=CHROME), but Chrome was not found at standard installation locations:\n` +
        chromeCandidates.map(c => `  - ${c}`).join('\n')
      );
    }

    // 3. Explicit EDGE mode
    if (mode === 'EDGE') {
      const edgeCandidates = SteamBrowserManager.getStandardEdgeCandidates();
      for (const cand of edgeCandidates) {
        if (fs.existsSync(cand)) {
          this.selectedBrowserInfo = { browserName: 'Microsoft Edge', executablePath: cand };
          this.logger.info('BROWSER_SELECTED', {
            browserName: 'Microsoft Edge',
            executablePath: cand,
            mode: 'EDGE'
          });
          return cand;
        }
      }
      throw new Error(
        `[BROWSER_ERROR] Microsoft Edge was explicitly requested (BROWSER_MODE=EDGE), but Edge was not found at standard installation locations:\n` +
        edgeCandidates.map(c => `  - ${c}`).join('\n')
      );
    }

    // 4. AUTO mode:
    const releaseBrowsers = getBrowsersDir();
    if (fs.existsSync(releaseBrowsers)) {
      const candidates = [
        path.join(releaseBrowsers, 'chrome-win', 'chrome.exe'),
        path.join(releaseBrowsers, 'chromium', 'chrome.exe')
      ];
      for (const cand of candidates) {
        if (fs.existsSync(cand)) {
          this.selectedBrowserInfo = { browserName: 'Custom Chromium', executablePath: cand };
          this.logger.info('BROWSER_SELECTED', {
            browserName: 'Custom Chromium',
            executablePath: cand,
            mode: 'AUTO'
          });
          return cand;
        }
      }
    }

    // Priority B: System Google Chrome
    const chromeCandidates = SteamBrowserManager.getStandardChromeCandidates();
    for (const cand of chromeCandidates) {
      if (cand && fs.existsSync(cand)) {
        this.selectedBrowserInfo = { browserName: 'Google Chrome', executablePath: cand };
        this.logger.info('BROWSER_SELECTED', {
          browserName: 'Google Chrome',
          executablePath: cand,
          mode: 'AUTO'
        });
        return cand;
      }
    }

    // Priority C: System Microsoft Edge (Standard for Windows Server / Windows 10/11)
    const edgeCandidates = SteamBrowserManager.getStandardEdgeCandidates();
    for (const cand of edgeCandidates) {
      if (cand && fs.existsSync(cand)) {
        this.selectedBrowserInfo = { browserName: 'Microsoft Edge', executablePath: cand };
        this.logger.info('BROWSER_SELECTED', {
          browserName: 'Microsoft Edge',
          executablePath: cand,
          mode: 'AUTO'
        });
        return cand;
      }
    }

    // Priority D: Playwright bundled chromium
    try {
      const pw = this.loadPlaywright();
      if (pw && pw.chromium && typeof pw.chromium.executablePath === 'function') {
        const pwExe = pw.chromium.executablePath();
        if (pwExe && fs.existsSync(pwExe)) {
          this.selectedBrowserInfo = { browserName: 'Playwright Bundled', executablePath: pwExe };
          this.logger.info('BROWSER_SELECTED', {
            browserName: 'Playwright Bundled',
            executablePath: pwExe,
            mode: 'AUTO'
          });
          return pwExe;
        }
      }
    } catch {}

    // None found -> Fail explicitly with clear instructions
    throw new Error(
      `[BROWSER_ERROR] No suitable Chromium browser found on this system!\n` +
      `Tested locations:\n` +
      `  Google Chrome:\n` + chromeCandidates.map(c => `    - ${c}`).join('\n') + `\n` +
      `  Microsoft Edge:\n` + edgeCandidates.map(c => `    - ${c}`).join('\n') + `\n` +
      `Please install Microsoft Edge or Google Chrome, or set BROWSER_PATH in .env / config.json to your browser executable.`
    );
  }

  public getSelectedBrowserInfo(): ResolvedBrowserInfo | null {
    return this.selectedBrowserInfo;
  }

  public setHeadless(headless: boolean): void {
    this.headless = headless;
  }

  public isHeadless(): boolean {
    return this.headless;
  }

  public isContextActive(): boolean {
    return this.browserContext !== null;
  }

  public updateNetworkOptions(opts: {
    proxyServer?: string;
    proxyBypass?: string;
    proxyUsername?: string;
    proxyPassword?: string;
    hostResolverRules?: string;
    spkiPin?: string;
  }): boolean {
    let changed = false;
    if (opts.proxyServer !== undefined) {
      const next = SteamBrowserManager.normalizeProxyServer(opts.proxyServer);
      if (next !== this.proxyServer) changed = true;
      this.proxyServer = next;
    }
    if (opts.proxyBypass !== undefined) {
      const next = opts.proxyBypass.trim() || undefined;
      if (next !== this.proxyBypass) changed = true;
      this.proxyBypass = next;
    }
    if (opts.proxyUsername !== undefined) {
      const next = opts.proxyUsername.trim() || undefined;
      if (next !== this.proxyUsername) changed = true;
      this.proxyUsername = next;
    }
    if (opts.proxyPassword !== undefined) {
      const next = opts.proxyPassword.trim() || undefined;
      if (next !== this.proxyPassword) changed = true;
      this.proxyPassword = next;
    }
    if (opts.hostResolverRules !== undefined) {
      const next = opts.hostResolverRules.trim() || undefined;
      if (next !== this.hostResolverRules) changed = true;
      this.hostResolverRules = next;
    }
    if (opts.spkiPin !== undefined) {
      const next = opts.spkiPin.trim() || undefined;
      if (next !== this.spkiPin) changed = true;
      this.spkiPin = next;
    }
    return changed;
  }

  public getNetworkOptions(): {
    proxyServer: string;
    proxyBypass: string;
    hasCredentials: boolean;
    hostResolverRules: string;
    usingBuiltinAccelerator: boolean;
  } {
    let safeServer = this.proxyServer || '';
    if (safeServer.includes('@')) {
      safeServer = safeServer.replace(/\/\/[^@]+@/, '//***@');
    }
    return {
      proxyServer: safeServer,
      proxyBypass: this.proxyBypass || '127.0.0.1,localhost,*.deepseek.com',
      hasCredentials: Boolean(this.proxyUsername || this.proxyPassword),
      hostResolverRules: this.hostResolverRules || '',
      usingBuiltinAccelerator: Boolean(this.spkiPin)
    };
  }

  public getContextAgeMs(): number {
    if (!this.browserContext || !this.contextCreatedAt) return 0;
    return Math.max(0, Date.now() - this.contextCreatedAt);
  }

  private clearContextRefs(): void {
    this.browserContext = null;
    this.chromiumPid = null;
    this.contextId = '';
    this.contextCreatedAt = 0;
    this.cachedChromiumMemoryMb = 0;
    this.launchedRealContext = false;
    this.activePages.clear();
  }

  public hasActivePages(): boolean {
    for (const p of Array.from(this.activePages)) {
      try {
        if (typeof p.isClosed === 'function' && p.isClosed()) {
          this.activePages.delete(p);
        }
      } catch {
        this.activePages.delete(p);
      }
    }
    return this.activePages.size > 0;
  }

  private trackActivePage(page: any): any {
    if (!page) return page;
    this.activePages.add(page);
    if (typeof page.once === 'function') {
      try {
        page.once('close', () => {
          this.activePages.delete(page);
        });
      } catch {}
    }
    return page;
  }

  private isCurrentContextConnected(): boolean {
    if (!this.browserContext) return false;
    try {
      if (typeof this.browserContext.browser === 'function') {
        const b = this.browserContext.browser();
        if (b && typeof b.isConnected === 'function' && !b.isConnected()) {
          return false;
        }
      }
      if (typeof this.browserContext.pages === 'function') {
        this.browserContext.pages();
      }
      return true;
    } catch {
      return false;
    }
  }

  public async getContext(): Promise<any> {
    if (this.inFlightClose) {
      try {
        await this.inFlightClose;
      } catch {}
    }

    if (this.browserContext) {
      if (this.isCurrentContextConnected()) {
        return this.browserContext;
      }
      this.logger.warn('BROWSER_CONTEXT_DEAD_DETECTED', {
        contextId: this.contextId,
        chromiumPid: this.chromiumPid
      });
      this.clearContextRefs();
    }

    if (this.inFlightGetContext) {
      return this.inFlightGetContext;
    }

    this.inFlightGetContext = this.launchOrAttachContext().finally(() => {
      this.inFlightGetContext = null;
    });
    return this.inFlightGetContext;
  }

  private async launchOrAttachContext(): Promise<any> {
    if (this.browserContext && this.isCurrentContextConnected()) {
      return this.browserContext;
    }

    const pw = this.loadPlaywright();
    const resolvedExe = this.resolveExecutablePath();

    const launchArgs = [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-translate',
      '--disable-features=msEdgeStartupBoost',
      '--disable-background-mode',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--disable-gpu-shader-disk-cache',
      '--disk-cache-size=10485760',
      '--media-cache-size=1048576',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--safebrowsing-disable-auto-update',
      `--disk-cache-dir=${path.join(this.tempDir, 'cache')}`
    ];

    if (this.headless) {
      launchArgs.push('--hide-scrollbars');
      launchArgs.push('--blink-settings=imagesEnabled=false');
    } else {
      launchArgs.push('--start-maximized');
    }

    if (this.hostResolverRules) {
      launchArgs.push(`--host-resolver-rules=${this.hostResolverRules}`);
    }

    if (this.spkiPin) {
      launchArgs.push(`--ignore-certificate-errors-spki-list=${this.spkiPin}`);
    }

    const launchOptions: any = {
      headless: this.headless,
      args: launchArgs,
      viewport: this.headless ? { width: 1280, height: 720 } : null,
      userAgent: SteamBrowserManager.resolveMatchingUserAgent(resolvedExe),
      artifactsDir: this.tempDir,
      downloadsPath: path.join(this.tempDir, 'downloads')
    };

    if (this.proxyServer) {
      const proxyCfg: any = {
        server: this.proxyServer,
        bypass: this.proxyBypass || '127.0.0.1,localhost,*.deepseek.com'
      };
      if (this.proxyUsername) proxyCfg.username = this.proxyUsername;
      if (this.proxyPassword) proxyCfg.password = this.proxyPassword;
      launchOptions.proxy = proxyCfg;
    }

    if (resolvedExe) {
      launchOptions.executablePath = resolvedExe;
    } else if (this.channel) {
      launchOptions.channel = this.channel;
    }

    // Playwright launch retry intervals: Attempt 1 -> 5s -> Attempt 2 -> 10s -> Attempt 3 -> 30s
    const retryDelaysMs = [0, 5000, 10000, 30000];
    const maxAttempts = 3;
    let lastError: any = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        const delay = retryDelaysMs[attempt - 1] || 5000;
        this.logger.warn('BROWSER_LAUNCH_RETRY_WAIT', {
          attempt,
          maxAttempts,
          delaySeconds: delay / 1000,
          previousError: lastError?.message || String(lastError)
        });
        await new Promise(resolve => setTimeout(resolve, delay));
      }

      // 1. Health check and safe lock clean
      const healthCheck = this.checkAndCleanProfileLocks();

      // 2. Output diagnostic log
      console.log(`[BROWSER_BOOT_CHECK] profile: ${this.profileDir} existingEdgeProcess: ${healthCheck.activeProcess} staleLockDetected: ${healthCheck.staleLockDetected} lockCleanup: ${healthCheck.lockCleanup} launchAttempt: ${attempt}`);
      this.logger.info('BROWSER_BOOT_CHECK', {
        profile: this.profileDir,
        existingEdgeProcess: healthCheck.activeProcess,
        staleLockDetected: healthCheck.staleLockDetected,
        lockCleanup: healthCheck.lockCleanup,
        launchAttempt: attempt
      });

      this.logger.info('BROWSER_LAUNCHING', {
        headless: this.headless,
        profileDir: this.profileDir,
        tempDir: this.tempDir,
        launchAttempt: attempt,
        executablePath: resolvedExe || 'bundled/default',
        proxyConfigured: Boolean(this.proxyServer),
        usingBuiltinAccelerator: Boolean(this.spkiPin),
        hasHostResolverRules: Boolean(this.hostResolverRules)
      });

      try {
        this.browserContext = await pw.chromium.launchPersistentContext(this.profileDir, launchOptions);
        this.launchedRealContext = true;
        this.contextId = 'ctx_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 7);
        this.contextCreatedAt = Date.now();

        const launchedContextId = this.contextId;
        if (typeof this.browserContext.on === 'function') {
          this.browserContext.on('close', () => {
            if (!this.isClosing && this.contextId === launchedContextId) {
              this.logger.warn('BROWSER_CONTEXT_UNEXPECTEDLY_CLOSED', {
                contextId: launchedContextId,
                chromiumPid: this.chromiumPid
              });
              this.clearContextRefs();
            }
          });
        }

        // Extract Chromium PID if available
        let pid: number | null = null;
        try {
          if (this.browserContext._browserProcess && typeof this.browserContext._browserProcess.pid === 'number') {
            pid = this.browserContext._browserProcess.pid;
          } else if (this.browserContext._browser && this.browserContext._browser._process && typeof this.browserContext._browser._process.pid === 'number') {
            pid = this.browserContext._browser._process.pid;
          } else if (typeof this.browserContext.browser === 'function' && this.browserContext.browser()?._process?.pid) {
            pid = this.browserContext.browser()._process.pid;
          }
        } catch {}
        this.chromiumPid = pid;

        this.logger.info('BROWSER_LAUNCHED', {
          profileDir: this.profileDir,
          contextId: this.contextId,
          chromiumPid: this.chromiumPid,
          headless: this.headless,
          launchAttempt: attempt
        });

        // Route blocking to reduce memory and weak-network latency in headless mode only
        if (this.headless && typeof this.browserContext.route === 'function') {
          await this.browserContext.route('**/*', (route: any) => {
            try {
              const req = route.request();
              const resType = req.resourceType();
              const urlLower = (req.url() || '').toLowerCase();
              if (['image', 'media', 'font'].includes(resType)) {
                return route.abort().catch(() => {});
              }
              if (
                urlLower.includes('google-analytics.com') ||
                urlLower.includes('googletagmanager.com') ||
                urlLower.includes('doubleclick.net') ||
                urlLower.includes('avatars.steamstatic.com') ||
                urlLower.includes('steamstatic.com/public/images') ||
                urlLower.includes('.woff') ||
                urlLower.includes('.mp4') ||
                urlLower.includes('.webm')
              ) {
                return route.abort().catch(() => {});
              }
              if (resType === 'stylesheet') {
                return route.abort().catch(() => {});
              }
              if (
                this.isFastHtmlFallbackEnabled() &&
                resType === 'script' &&
                (urlLower.includes('steamstatic.com') || urlLower.includes('akamaihd.net'))
              ) {
                let scriptsAllowedForPage = false;
                try {
                  const frame = typeof req.frame === 'function' ? req.frame() : null;
                  const ownerPage = frame && typeof frame.page === 'function' ? frame.page() : null;
                  if (ownerPage && this.scriptAllowedPages.has(ownerPage)) {
                    scriptsAllowedForPage = true;
                  }
                } catch {}
                if (!scriptsAllowedForPage) {
                  return route.abort().catch(() => {});
                }
              }
              return route.continue().catch(() => {});
            } catch {
              try {
                return route.continue().catch(() => {});
              } catch {}
            }
          });
        }

        return this.browserContext;
      } catch (err: any) {
        lastError = err;
        const msg = err.message || String(err);
        this.logger.error('BROWSER_LAUNCH_FAILED_ATTEMPT', {
          attempt,
          maxAttempts,
          error: msg,
          profileDir: this.profileDir
        });

        const isTransientCrash =
          msg.includes('closed') ||
          msg.includes('1002') ||
          msg.includes('Target page, context or browser has been closed') ||
          msg.includes('Protocol error');

        if (!isTransientCrash && attempt >= maxAttempts) {
          break;
        }
      }
    }

    // If all attempts exhausted, throw fatal error with clear reason
    const finalReason = `Failed to launch browser after ${maxAttempts} attempts. Final Error: ${lastError?.message || String(lastError)}`;
    this.logger.error('BROWSER_LAUNCH_FATAL', {
      attempts: maxAttempts,
      profileDir: this.profileDir,
      error: finalReason
    });
    throw new Error(`[BROWSER_ERROR] ${finalReason}`);
  }

  public getProfileDir(): string {
    return this.profileDir;
  }

  public getContextId(): string {
    return this.contextId;
  }

  public getChromiumPid(): number | null {
    return this.chromiumPid;
  }

  public isBrowserClosing(): boolean {
    return this.isClosing;
  }

  private async createPageWithTimeout(ctx: any, timeoutMs: number = 15000): Promise<any> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Browser newPage timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      return await Promise.race([ctx.newPage(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async openEphemeralPage(options?: { allowScripts?: boolean }): Promise<any> {
    if (this.isClosing) {
      throw new BrowserLifecycleError('Browser is currently closing or restarting');
    }
    let ctx = await this.getContext();
    if (this.isClosing || !ctx) {
      throw new BrowserLifecycleError('Browser context is not available');
    }
    const markPage = (p: any) => {
      if (p && options?.allowScripts) {
        this.scriptAllowedPages.add(p);
      }
      return this.trackActivePage(p);
    };
    try {
      return markPage(await this.createPageWithTimeout(ctx, 15000));
    } catch (err: any) {
      const msg = err.message || String(err);
      const isLifecycle =
        msg.includes('closed') ||
        msg.includes('Protocol error') ||
        msg.includes('Failed to open a new tab') ||
        msg.includes('timed out');

      if (isLifecycle && !this.isClosing) {
        this.logger.warn('BROWSER_EPHEMERAL_PAGE_RECOVERY', {
          error: msg,
          action: 'Resetting browser context and retrying once'
        });
        try {
          await this.close();
          ctx = await this.getContext();
          if (!this.isClosing && ctx) {
            return markPage(await this.createPageWithTimeout(ctx, 15000));
          }
        } catch (retryErr: any) {
          const retryMsg = retryErr?.message || String(retryErr);
          throw new BrowserLifecycleError(`Browser context recovery failed during page creation: ${retryMsg}`);
        }
      }

      if (isLifecycle) {
        throw new BrowserLifecycleError(`Browser context closed during page creation: ${msg}`);
      }
      throw err;
    }
  }

  public getOpenPagesCount(): number {
    if (!this.browserContext) return 0;
    try {
      return this.browserContext.pages().length;
    } catch {
      return 0;
    }
  }

  /**
   * Queries total WorkingSet memory (MB) of the managed Chromium process tree on Windows.
   * Cached for up to 3 minutes to keep overhead negligible on low-spec servers.
   */
  public async getChromiumMemoryMb(forceRefresh: boolean = false): Promise<number> {
    if (!this.browserContext || !this.chromiumPid) {
      this.cachedChromiumMemoryMb = 0;
      return 0;
    }
    const now = Date.now();
    if (!forceRefresh && now - this.lastChromiumMemoryCheckAt < 3 * 60 * 1000) {
      return this.cachedChromiumMemoryMb;
    }
    this.lastChromiumMemoryCheckAt = now;

    if (process.platform !== 'win32') {
      return this.cachedChromiumMemoryMb;
    }

    const pid = this.chromiumPid;
    return await new Promise<number>((resolve) => {
      const psCmd = `powershell -NoProfile -Command "$p=${pid}; $s=(Get-CimInstance Win32_Process -Filter 'ProcessId='+$p+' OR ParentProcessId='+$p | Measure-Object -Property WorkingSetSize -Sum).Sum; if($s){[math]::Round($s/1MB)}else{0}"`;
      exec(psCmd, { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (!err && stdout) {
          const parsed = parseInt(stdout.trim(), 10);
          if (!isNaN(parsed) && parsed >= 0) {
            this.cachedChromiumMemoryMb = parsed;
            resolve(parsed);
            return;
          }
        }
        resolve(this.cachedChromiumMemoryMb);
      });
    });
  }

  public async cleanupStrayPages(): Promise<void> {
    if (!this.browserContext || this.isClosing) return;
    try {
      const pages = this.browserContext.pages();
      let keptBlank = false;
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        try {
          if (p.isClosed && p.isClosed()) continue;
          if (this.activePages.has(p)) continue;
          const url = typeof p.url === 'function' ? p.url() : '';
          if (url === 'about:blank' && !keptBlank) {
            keptBlank = true;
            continue;
          }
          await Promise.race([
            p.close(),
            new Promise<void>((r) => setTimeout(r, 3000))
          ]);
        } catch {
          // Ignore
        }
      }
    } catch {
      // Ignore
    }
  }

  public async resetContext(): Promise<void> {
    if (this.inFlightReset) {
      return this.inFlightReset;
    }
    this.resetAbortedByClose = false;
    this.inFlightReset = (async () => {
      this.logger.warn('BROWSER_RESET_CONTEXT', 'Resetting browser context for self-healing');
      this.insideResetClose = true;
      try {
        await this.close();
      } finally {
        this.insideResetClose = false;
      }
      await new Promise(r => setTimeout(r, 1500));
      if (this.resetAbortedByClose || this.isClosing) {
        return;
      }
      await this.getContext();
    })().finally(() => {
      this.inFlightReset = null;
    });
    return this.inFlightReset;
  }

  private async forceKillChromiumPid(pid: number | null): Promise<void> {
    if (!pid || process.platform !== 'win32') return;
    await new Promise<void>((resolve) => {
      exec(`taskkill /PID ${pid} /T /F`, { timeout: 3000, windowsHide: true }, () => resolve());
    });
  }

  private async cleanupOrphanProfileProcessesWindows(): Promise<void> {
    if (process.platform !== 'win32') return;
    const pids = this.getProfileProcessPidsWindows();
    for (const pid of pids) {
      await this.forceKillChromiumPid(pid);
    }
  }

  public async close(): Promise<void> {
    const isExternalClose = !this.insideResetClose;
    if (isExternalClose) {
      this.resetAbortedByClose = true;
    }
    await this.closeInternal();
    if (isExternalClose && this.inFlightReset) {
      try {
        await this.inFlightReset;
      } catch {}
      if (this.browserContext) {
        await this.closeInternal();
      }
    }
  }

  private async closeInternal(): Promise<void> {
    if (this.inFlightClose) {
      return this.inFlightClose;
    }
    this.inFlightClose = (async () => {
      this.isClosing = true;
      const wasRealContext = this.launchedRealContext;
      try {
        // Wait for any in-flight launch to settle before closing so we never orphan a newly spawned Chromium!
        if (this.inFlightGetContext) {
          await this.inFlightGetContext.catch(() => {});
        }
        if (this.browserContext) {
          const pidToKill = this.chromiumPid;
          let closeTimedOut = false;
          let closeTimer: NodeJS.Timeout | null = null;
          try {
            const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
              closeTimer = setTimeout(() => {
                closeTimedOut = true;
                resolve('TIMEOUT');
              }, 8000);
            });
            const res = await Promise.race([
              this.browserContext.close().then(() => 'CLOSED' as const),
              timeoutPromise
            ]);
            if (res === 'TIMEOUT' || closeTimedOut) {
              this.logger.warn('BROWSER_CLOSE_TIMEOUT_FORCE_KILL', { pid: pidToKill });
              await this.forceKillChromiumPid(pidToKill);
              if (wasRealContext) {
                await this.cleanupOrphanProfileProcessesWindows();
              }
            }
          } catch (e: any) {
            this.logger.warn('BROWSER_CLOSE_ERROR', e.message);
            await this.forceKillChromiumPid(pidToKill);
            if (wasRealContext) {
              await this.cleanupOrphanProfileProcessesWindows();
            }
          } finally {
            if (closeTimer) clearTimeout(closeTimer);
            this.clearContextRefs();
          }
        }
        // Settle file locks on Windows file systems and ensure profileDir is free
        await new Promise(r => setTimeout(r, 800));
        if (wasRealContext) {
          const leftover = this.getProfileProcessPidsWindows();
          if (leftover.length > 0) {
            this.logger.warn('BROWSER_CLOSE_LEFTOVER_PROFILE_PIDS', { pids: leftover });
            await this.cleanupOrphanProfileProcessesWindows();
            await new Promise(r => setTimeout(r, 400));
          }
        }
      } finally {
        this.isClosing = false;
      }
    })().finally(() => {
      this.inFlightClose = null;
    });
    return this.inFlightClose;
  }
}

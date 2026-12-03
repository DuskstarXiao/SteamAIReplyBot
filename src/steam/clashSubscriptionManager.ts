import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import * as tls from 'tls';
import { ChildProcess, exec, spawn } from 'child_process';
import { Logger } from '../utils/logger';
import { getAppRoot, getDataDir, getRuntimeRoot } from '../utils/paths';

export interface SubscriptionUserinfo {
  uploadBytes: number;
  downloadBytes: number;
  usedBytes: number;
  totalBytes: number;
  usedPercent: number | null;
  expireTimestamp: number | null;
  expireIso: string | null;
}

export interface ClashProxyNodeInfo {
  name: string;
  type: string;
  delayMs: number | null;
}

export interface ClashSubscriptionStatus {
  running: boolean;
  enabled: boolean;
  configuredEnabled?: boolean;
  binaryAvailable: boolean;
  hasSubscription: boolean;
  proxyUrl: string;
  port: number | null;
  selectedNode: string;
  effectiveNode: string | null;
  effectiveLatencyMs: number | null;
  nodeCount: number;
  autoNodeCount: number;
  nodes: ClashProxyNodeInfo[];
  maskedUrl: string;
  sourceType: 'url' | 'raw' | null;
  updatedAt: string | null;
  userinfo: SubscriptionUserinfo | null;
  lastError: string | null;
}

export interface ClashSteamProbeResult {
  reachable: boolean;
  latencyMs: number;
  statusCode?: number;
  serverHeader?: string;
  effectiveNode: string | null;
  error?: string;
  details: string;
}

export interface ClashSubscriptionManagerOptions {
  storageDir?: string;
  binaryPath?: string;
  skipInitialDelayTest?: boolean;
}

interface PersistedSubMeta {
  sourceType: 'url' | 'raw';
  maskedUrl: string;
  updatedAt: string;
  nodeCount: number;
  selectedNode: string;
  userinfo: SubscriptionUserinfo | null;
}

const DEFAULT_EXCLUDE_FILTER =
  '(?i)(剩余|流量|到期|过期|官网|重置|套餐|网址|客服|通知|公告|群组|邀请|订阅|到期时间|expire|traffic|direct|直连|回国|中国大陆)';

const PROXY_URI_SCHEME_RE =
  /(?:^|\r?\n)\s*(?:vmess|vless|trojan|ss|ssr|hysteria2|hy2|hysteria|tuic|anytls|socks5|socks|http|https):\/\/\S+/i;

export function maskSubscriptionUrl(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}/***`;
  } catch {
    return '***';
  }
}

export function parseSubscriptionUserinfo(headerVal?: string): SubscriptionUserinfo | null {
  if (!headerVal || typeof headerVal !== 'string') return null;
  const pairs: Record<string, number> = {};
  for (const seg of headerVal.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim().toLowerCase();
    const v = Number(seg.slice(idx + 1).trim());
    if (Number.isFinite(v) && v >= 0) {
      pairs[k] = v;
    }
  }
  if (
    pairs.upload === undefined &&
    pairs.download === undefined &&
    pairs.total === undefined &&
    pairs.expire === undefined
  ) {
    return null;
  }
  const uploadBytes = pairs.upload || 0;
  const downloadBytes = pairs.download || 0;
  const usedBytes = uploadBytes + downloadBytes;
  const totalBytes = pairs.total || 0;
  const usedPercent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : null;
  const expireTimestamp = pairs.expire && pairs.expire > 0 ? pairs.expire : null;
  const expireIso = expireTimestamp ? new Date(expireTimestamp * 1000).toISOString() : null;
  return {
    uploadBytes,
    downloadBytes,
    usedBytes,
    totalBytes,
    usedPercent,
    expireTimestamp,
    expireIso
  };
}

export function validateSubscriptionContent(raw: string): {
  valid: boolean;
  format?: 'clash_yaml' | 'uri_list' | 'base64_uri_list';
  normalizedContent?: string;
  error?: string;
} {
  const cleaned = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned || cleaned.length < 10) {
    return { valid: false, error: '订阅内容为空或过短，请确认订阅链接有效' };
  }

  const headLower = cleaned.slice(0, 512).toLowerCase();
  if (
    headLower.includes('<!doctype html') ||
    headLower.includes('<html') ||
    headLower.includes('<head>') ||
    headLower.includes('<title>')
  ) {
    return {
      valid: false,
      error: '订阅链接返回的是网页 HTML 而非节点配置，请检查订阅链接是否已失效、被拦截或需要登录'
    };
  }

  // 1. Clash YAML format
  if (/^proxies\s*:/m.test(cleaned)) {
    return { valid: true, format: 'clash_yaml', normalizedContent: cleaned };
  }

  // Detect provider-only Clash template without inline proxies
  if (/^proxy-providers\s*:/m.test(cleaned) && !/^proxies\s*:/m.test(cleaned)) {
    return {
      valid: false,
      error: '该 YAML 仅包含外链 proxy-providers 而没有内嵌 proxies 节点列表，请导入机场直接提供的订阅链接或含 proxies 节点的配置'
    };
  }

  // 2. Plaintext URI list (vmess://, vless://, trojan://, ss://, hy2://, etc.)
  if (PROXY_URI_SCHEME_RE.test(cleaned)) {
    return { valid: true, format: 'uri_list', normalizedContent: cleaned };
  }

  // 3. Base64-encoded URI list
  const compact = cleaned.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=_-]+$/.test(compact) && compact.length >= 16) {
    try {
      const b64Norm = compact.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(b64Norm, 'base64').toString('utf8');
      if (PROXY_URI_SCHEME_RE.test(decoded)) {
        return { valid: true, format: 'base64_uri_list', normalizedContent: compact };
      }
      if (/^proxies\s*:/m.test(decoded)) {
        return { valid: true, format: 'clash_yaml', normalizedContent: decoded };
      }
    } catch {
      // Fall through to invalid error
    }
  }

  return {
    valid: false,
    error: '无法识别为有效的 Clash YAML 或 Base64/节点链接列表，请确认复制的是 Clash 订阅链接或完整配置'
  };
}

export function resolveMihomoBinaryPath(overridePath?: string): string | null {
  const candidates: string[] = [];
  if (overridePath && overridePath.trim()) {
    candidates.push(path.resolve(overridePath.trim()));
  }
  if (process.env.MIHOMO_BIN_PATH && process.env.MIHOMO_BIN_PATH.trim()) {
    candidates.push(path.resolve(process.env.MIHOMO_BIN_PATH.trim()));
  }

  const exeName = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo';
  const appRoot = getAppRoot();
  const runtimeRoot = getRuntimeRoot();
  const dataDir = getDataDir();

  candidates.push(
    path.join(appRoot, 'bin', exeName),
    path.join(runtimeRoot, 'bin', exeName),
    path.join(appRoot, 'release', 'bin', exeName),
    path.join(process.cwd(), 'release', 'bin', exeName),
    path.join(process.cwd(), 'bin', exeName),
    path.join(dataDir, 'bin', exeName)
  );

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {}
  }
  return null;
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate free loopback port'));
      });
    });
  });
}

export class ClashSubscriptionManager {
  private logger?: Logger;
  private storageDir: string;
  private binaryOverride?: string;
  private skipInitialDelayTest: boolean;

  private child: ChildProcess | null = null;
  private running: boolean = false;
  private mixedPort: number | null = null;
  private controllerPort: number | null = null;
  private controllerSecret: string = '';

  private selectedNode: string = 'STEAM_AUTO';
  private effectiveNode: string | null = null;
  private effectiveLatencyMs: number | null = null;
  private nodes: ClashProxyNodeInfo[] = [];
  private autoNodeCount: number = 0;
  private delayMap: Map<string, number> = new Map();
  private lastError: string | null = null;
  private recentOutput: string[] = [];

  private meta: PersistedSubMeta | null = null;
  private exitHookRegistered: boolean = false;

  constructor(logger?: Logger, options?: ClashSubscriptionManagerOptions) {
    this.logger = logger;
    this.storageDir = path.resolve(options?.storageDir || path.join(getDataDir(), 'clash-sub'));
    this.binaryOverride = options?.binaryPath;
    this.skipInitialDelayTest = Boolean(options?.skipInitialDelayTest);
    this.loadMetaFromDisk();
  }

  private get providerPath(): string {
    return path.join(this.storageDir, 'provider.yaml');
  }

  private get configPath(): string {
    return path.join(this.storageDir, 'config.yaml');
  }

  private get metaPath(): string {
    return path.join(this.storageDir, 'meta.json');
  }

  private get pidPath(): string {
    return path.join(this.storageDir, 'mihomo.pid');
  }

  private ensureStorageDir(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  private loadMetaFromDisk(): void {
    try {
      if (fs.existsSync(this.metaPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.meta = parsed as PersistedSubMeta;
          if (parsed.selectedNode && typeof parsed.selectedNode === 'string') {
            this.selectedNode = parsed.selectedNode;
          }
        }
      }
    } catch {
      this.meta = null;
    }
  }

  private saveMetaToDisk(): void {
    try {
      this.ensureStorageDir();
      if (this.meta) {
        fs.writeFileSync(this.metaPath, JSON.stringify(this.meta, null, 2), 'utf8');
      }
    } catch {}
  }

  public isBinaryAvailable(): boolean {
    return resolveMihomoBinaryPath(this.binaryOverride) !== null;
  }

  public hasCachedSubscription(): boolean {
    try {
      return fs.existsSync(this.providerPath) && fs.statSync(this.providerPath).size > 10;
    } catch {
      return false;
    }
  }

  public isRunning(): boolean {
    return this.running && this.child !== null && !this.child.killed && this.mixedPort !== null;
  }

  public getProxyUrl(): string {
    if (!this.isRunning() || !this.mixedPort) return '';
    return `http://127.0.0.1:${this.mixedPort}`;
  }

  public getStatus(): ClashSubscriptionStatus {
    return {
      running: this.isRunning(),
      enabled: this.isRunning(),
      binaryAvailable: this.isBinaryAvailable(),
      hasSubscription: this.hasCachedSubscription(),
      proxyUrl: this.getProxyUrl(),
      port: this.mixedPort,
      selectedNode: this.selectedNode,
      effectiveNode: this.effectiveNode,
      effectiveLatencyMs: this.effectiveLatencyMs,
      nodeCount: this.nodes.length || this.meta?.nodeCount || 0,
      autoNodeCount: this.autoNodeCount,
      nodes: this.nodes.map((n) => ({ ...n })),
      maskedUrl: this.meta?.maskedUrl || '',
      sourceType: this.meta?.sourceType || null,
      updatedAt: this.meta?.updatedAt || null,
      userinfo: this.meta?.userinfo || null,
      lastError: this.lastError
    };
  }

  private cleanupStalePid(): void {
    try {
      if (!fs.existsSync(this.pidPath)) return;
      const pidStr = fs.readFileSync(this.pidPath, 'utf8').trim();
      const pid = parseInt(pidStr, 10);
      try {
        fs.unlinkSync(this.pidPath);
      } catch {}
      if (!pid || isNaN(pid) || pid === process.pid) return;
      try {
        process.kill(pid, 0);
      } catch {
        return; // Not running
      }
      if (process.platform === 'win32') {
        // Verify PID actually belongs to mihomo.exe before killing (prevents Windows PID reuse hazard!)
        exec(
          `tasklist /FI "PID eq ${pid}" /FO CSV /NH`,
          { timeout: 2500, windowsHide: true },
          (err, stdout) => {
            if (err || !stdout) return;
            if (/mihomo\.exe/i.test(stdout)) {
              exec(`taskkill /PID ${pid} /T /F`, { timeout: 2500, windowsHide: true }, () => {});
            }
          }
        );
      } else {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    } catch {}
  }

  private registerExitHook(): void {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.once('exit', () => {
      if (this.child && !this.child.killed) {
        try {
          this.child.kill();
        } catch {}
      }
    });
  }

  private generateMihomoConfigYaml(
    mixedPort: number,
    controllerPort: number,
    secret: string,
    useExcludeFilter: boolean
  ): string {
    const lines = [
      `mixed-port: ${mixedPort}`,
      'bind-address: 127.0.0.1',
      'allow-lan: false',
      'mode: rule',
      'log-level: warning',
      `external-controller: 127.0.0.1:${controllerPort}`,
      `secret: "${secret}"`,
      'dns:',
      '  enable: false',
      'proxy-providers:',
      '  sub:',
      '    type: file',
      '    path: ./provider.yaml',
      'proxy-groups:',
      '  - name: STEAM_AUTO',
      '    type: url-test',
      '    use: [sub]',
      '    url: "https://steamcommunity.com/"',
      '    expected-status: "200-399"',
      '    interval: 300',
      '    tolerance: 150',
      '    lazy: true'
    ];
    if (useExcludeFilter) {
      lines.push(`    exclude-filter: "${DEFAULT_EXCLUDE_FILTER}"`);
    }
    lines.push(
      '  - name: STEAM_SELECT',
      '    type: select',
      '    proxies:',
      '      - STEAM_AUTO',
      '    use: [sub]',
      'rules:',
      '  - DOMAIN-SUFFIX,steamcommunity.com,STEAM_SELECT',
      '  - DOMAIN-SUFFIX,steampowered.com,STEAM_SELECT',
      '  - DOMAIN-SUFFIX,steamstatic.com,STEAM_SELECT',
      '  - DOMAIN-SUFFIX,steamcontent.com,STEAM_SELECT',
      '  - DOMAIN-SUFFIX,steamgames.com,STEAM_SELECT',
      '  - DOMAIN-SUFFIX,akamaihd.net,STEAM_SELECT',
      '  - MATCH,DIRECT'
    );
    return lines.join('\n') + '\n';
  }

  private controllerRequest<T = any>(
    method: 'GET' | 'PUT' | 'POST',
    reqPath: string,
    bodyObj?: any,
    timeoutMs: number = 4000
  ): Promise<T> {
    if (!this.controllerPort) {
      return Promise.reject(new Error('Mihomo controller port is not initialized'));
    }
    return new Promise<T>((resolve, reject) => {
      const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${this.controllerSecret}`
      };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.controllerPort!,
          method,
          path: reqPath,
          headers,
          timeout: timeoutMs
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => {
            if (raw.length < 2 * 1024 * 1024) raw += c.toString('utf8');
          });
          res.on('end', () => {
            const status = res.statusCode || 0;
            if (status >= 200 && status < 300) {
              if (!raw.trim()) {
                resolve({} as T);
                return;
              }
              try {
                resolve(JSON.parse(raw));
              } catch {
                resolve(raw as unknown as T);
              }
            } else {
              reject(new Error(`Mihomo API ${method} ${reqPath} failed (HTTP ${status}): ${raw.slice(0, 200)}`));
            }
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Mihomo API ${method} ${reqPath} timed out`));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  public async refreshLiveStateFromController(): Promise<ClashSubscriptionStatus> {
    if (!this.isRunning()) {
      return this.getStatus();
    }
    const data = await this.controllerRequest<{ proxies?: Record<string, any> }>('GET', '/proxies', undefined, 3500);
    const proxiesMap = (data && data.proxies) || {};
    const selectGroup = proxiesMap.STEAM_SELECT;
    const autoGroup = proxiesMap.STEAM_AUTO;

    const allNames: string[] = Array.isArray(selectGroup?.all)
      ? selectGroup.all.filter((n: string) => n && n !== 'STEAM_AUTO' && n !== 'DIRECT' && n !== 'REJECT')
      : [];
    const autoNames: string[] = Array.isArray(autoGroup?.all)
      ? autoGroup.all.filter((n: string) => n && n !== 'DIRECT' && n !== 'REJECT')
      : [];

    this.autoNodeCount = autoNames.length;
    this.nodes = allNames.map((name) => {
      const info = proxiesMap[name] || {};
      const history = Array.isArray(info.history) ? info.history : [];
      const latestDelay =
        history.length > 0 && typeof history[history.length - 1]?.delay === 'number' && history[history.length - 1].delay > 0
          ? history[history.length - 1].delay
          : this.delayMap.get(name) ?? null;
      if (latestDelay !== null) {
        this.delayMap.set(name, latestDelay);
      }
      return {
        name,
        type: String(info.type || 'Proxy'),
        delayMs: latestDelay
      };
    });

    const currentSelected = typeof selectGroup?.now === 'string' ? selectGroup.now : this.selectedNode;
    this.selectedNode = currentSelected || 'STEAM_AUTO';

    if (this.selectedNode === 'STEAM_AUTO') {
      this.effectiveNode = typeof autoGroup?.now === 'string' && autoGroup.now ? autoGroup.now : allNames[0] || null;
    } else {
      this.effectiveNode = this.selectedNode;
    }

    const effEntry = this.effectiveNode ? this.nodes.find((n) => n.name === this.effectiveNode) : null;
    this.effectiveLatencyMs = effEntry ? effEntry.delayMs : null;

    if (this.meta) {
      this.meta.nodeCount = this.nodes.length;
      this.meta.selectedNode = this.selectedNode;
      this.saveMetaToDisk();
    }

    return this.getStatus();
  }

  private async spawnAndWaitReady(
    binaryPath: string,
    useExcludeFilter: boolean
  ): Promise<void> {
    const [mixedPort, controllerPort] = await Promise.all([
      findFreeLoopbackPort(),
      findFreeLoopbackPort()
    ]);
    const secret = crypto.randomBytes(12).toString('hex');
    const yaml = this.generateMihomoConfigYaml(mixedPort, controllerPort, secret, useExcludeFilter);

    this.ensureStorageDir();
    fs.writeFileSync(this.configPath, yaml, 'utf8');

    this.mixedPort = mixedPort;
    this.controllerPort = controllerPort;
    this.controllerSecret = secret;
    this.recentOutput = [];

    const proc = spawn(binaryPath, ['-d', this.storageDir, '-f', this.configPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = proc;
    this.running = true;
    this.registerExitHook();

    if (proc.pid) {
      try {
        fs.writeFileSync(this.pidPath, String(proc.pid), 'utf8');
      } catch {}
    }

    const pushLog = (buf: Buffer) => {
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        this.recentOutput.push(l);
        if (this.recentOutput.length > 25) this.recentOutput.shift();
      }
    };
    if (proc.stdout) proc.stdout.on('data', pushLog);
    if (proc.stderr) proc.stderr.on('data', pushLog);

    let earlyExitCode: number | null = null;
    let earlySpawnErr: Error | null = null;
    proc.once('error', (err) => {
      earlySpawnErr = err;
      this.running = false;
    });
    proc.once('exit', (code) => {
      earlyExitCode = code === null ? -1 : code;
      if (this.child === proc) {
        this.running = false;
        this.child = null;
        this.mixedPort = null;
        this.controllerPort = null;
      }
    });

    const deadline = Date.now() + 6500;
    while (Date.now() < deadline) {
      if (earlySpawnErr) {
        throw new Error(`启动 Mihomo 失败: ${(earlySpawnErr as Error).message}`);
      }
      if (earlyExitCode !== null) {
        const tail = this.recentOutput.slice(-4).join(' | ');
        throw new Error(`Mihomo 启动后异常退出 (code=${earlyExitCode}): ${tail || '请检查订阅配置格式'}`);
      }
      try {
        await this.controllerRequest('GET', '/proxies', undefined, 800);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    const tail = this.recentOutput.slice(-4).join(' | ');
    await this.stop();
    throw new Error(`Mihomo 控制器在 6.5 秒内未就绪: ${tail || '启动超时'}`);
  }

  public async start(preferredNode?: string): Promise<ClashSubscriptionStatus> {
    if (this.isRunning()) {
      if (preferredNode && preferredNode !== this.selectedNode) {
        return this.selectNode(preferredNode);
      }
      return this.refreshLiveStateFromController();
    }

    const binaryPath = resolveMihomoBinaryPath(this.binaryOverride);
    if (!binaryPath) {
      this.lastError = '未找到内置 Mihomo 核心程序 (bin/mihomo.exe)';
      throw new Error(this.lastError);
    }

    if (!this.hasCachedSubscription()) {
      this.lastError = '尚未导入 Clash 订阅，请先粘贴订阅链接或节点内容';
      throw new Error(this.lastError);
    }

    this.cleanupStalePid();
    this.lastError = null;
    this.delayMap.clear();

    try {
      await this.spawnAndWaitReady(binaryPath, true);
      await this.refreshLiveStateFromController();

      // If exclude-filter filtered out all nodes from STEAM_AUTO while raw nodes exist, retry without filter
      if (this.autoNodeCount === 0 && this.nodes.length > 0) {
        await this.stop();
        await this.spawnAndWaitReady(binaryPath, false);
        await this.refreshLiveStateFromController();
      }
    } catch (firstErr: any) {
      // Retry once without exclude-filter in case all nodes matched filter and Mihomo rejected empty url-test group
      await this.stop();
      try {
        await this.spawnAndWaitReady(binaryPath, false);
        await this.refreshLiveStateFromController();
      } catch (secondErr: any) {
        await this.stop();
        const errMsg = secondErr?.message || firstErr?.message || String(firstErr);
        this.lastError = errMsg;
        throw new Error(errMsg);
      }
    }

    if (this.nodes.length === 0) {
      await this.stop();
      this.lastError = '订阅解析完成但未找到任何可用代理节点，请检查订阅链接是否有效或已过期';
      throw new Error(this.lastError);
    }

    const desiredNode = (preferredNode || this.selectedNode || 'STEAM_AUTO').trim();
    if (desiredNode && desiredNode !== 'STEAM_AUTO' && this.nodes.some((n) => n.name === desiredNode)) {
      await this.selectNode(desiredNode);
    } else {
      this.selectedNode = 'STEAM_AUTO';
      if (this.meta) {
        this.meta.selectedNode = 'STEAM_AUTO';
        this.saveMetaToDisk();
      }
    }

    const st = this.getStatus();
    if (this.logger) {
      this.logger.info('CLASH_SUB_STARTED', {
        proxyUrl: st.proxyUrl,
        nodeCount: st.nodeCount,
        autoNodeCount: st.autoNodeCount,
        selectedNode: st.selectedNode,
        effectiveNode: st.effectiveNode,
        maskedUrl: st.maskedUrl
      });
    }
    return st;
  }

  public async stop(): Promise<void> {
    const proc = this.child;
    const wasRunning = this.running;
    const pid = proc?.pid || null;

    this.running = false;
    this.child = null;
    this.mixedPort = null;
    this.controllerPort = null;
    this.effectiveNode = null;
    this.effectiveLatencyMs = null;

    if (proc && !proc.killed) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        proc.once('exit', finish);
        try {
          proc.kill();
        } catch {}
        setTimeout(() => {
          if (!done && pid && process.platform === 'win32') {
            exec(`taskkill /PID ${pid} /T /F`, { timeout: 2500, windowsHide: true }, () => finish());
          } else {
            finish();
          }
        }, 1200);
      });
    }

    try {
      if (fs.existsSync(this.pidPath)) fs.unlinkSync(this.pidPath);
    } catch {}

    if (wasRunning && this.logger) {
      this.logger.info('CLASH_SUB_STOPPED', { pid });
    }
  }

  public async selectNode(nodeName: string): Promise<ClashSubscriptionStatus> {
    const clean = String(nodeName || '').trim() || 'STEAM_AUTO';
    this.selectedNode = clean;
    if (this.meta) {
      this.meta.selectedNode = clean;
      this.saveMetaToDisk();
    }
    if (!this.isRunning()) {
      return this.getStatus();
    }
    await this.controllerRequest('PUT', '/proxies/STEAM_SELECT', { name: clean }, 3500);
    const st = await this.refreshLiveStateFromController();
    if (this.logger) {
      this.logger.info('CLASH_SUB_NODE_SELECTED', {
        selectedNode: st.selectedNode,
        effectiveNode: st.effectiveNode,
        effectiveLatencyMs: st.effectiveLatencyMs
      });
    }
    return st;
  }

  public async testDelays(timeoutMs: number = 5000): Promise<ClashSubscriptionStatus> {
    if (!this.isRunning()) {
      throw new Error('Clash 订阅加速尚未运行，请先导入并开启');
    }
    const testUrl = encodeURIComponent('https://steamcommunity.com/');
    try {
      const delays = await this.controllerRequest<Record<string, number>>(
        'GET',
        `/group/STEAM_AUTO/delay?url=${testUrl}&timeout=${timeoutMs}`,
        undefined,
        timeoutMs + 3000
      );
      if (delays && typeof delays === 'object') {
        for (const [name, ms] of Object.entries(delays)) {
          if (typeof ms === 'number' && ms > 0) {
            this.delayMap.set(name, ms);
          }
        }
      }
    } catch {
      // Group delay endpoint may return 504 if all nodes timed out; still refresh state below
    }
    return this.refreshLiveStateFromController();
  }

  public async fetchSubscriptionFromUrl(
    subUrl: string,
    options?: { proxyUrl?: string; timeoutMs?: number; maxRedirects?: number }
  ): Promise<{ body: string; userinfo: SubscriptionUserinfo | null }> {
    const cleanUrl = String(subUrl || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('订阅链接必须以 http:// 或 https:// 开头');
    }

    const timeoutMs = options?.timeoutMs ?? 15000;
    const maxRedirects = options?.maxRedirects ?? 5;

    const doSingleFetch = (
      targetUrl: string,
      redirectsLeft: number,
      proxyUrl?: string
    ): Promise<{ body: string; userinfo: SubscriptionUserinfo | null }> => {
      return new Promise((resolve, reject) => {
        let u: URL;
        try {
          u = new URL(targetUrl);
        } catch {
          return reject(new Error('无效的订阅链接格式'));
        }
        const isHttps = u.protocol === 'https:';
        const reqHeaders: Record<string, string> = {
          'User-Agent': 'clash-verge/v2.2.0',
          Accept: '*/*',
          Connection: 'close'
        };

        const handleRes = (res: http.IncomingMessage) => {
          const status = res.statusCode || 0;
          const loc = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(loc, targetUrl).toString();
            doSingleFetch(nextUrl, redirectsLeft - 1, proxyUrl).then(resolve, reject);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            reject(new Error(`拉取订阅失败 (HTTP ${status})，请检查订阅链接是否有效或服务器网络连通性`));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (c: Buffer) => {
            totalBytes += c.length;
            if (totalBytes <= 12 * 1024 * 1024) {
              chunks.push(c);
            }
          });
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const userinfoHeader =
              typeof res.headers['subscription-userinfo'] === 'string'
                ? res.headers['subscription-userinfo']
                : undefined;
            resolve({
              body,
              userinfo: parseSubscriptionUserinfo(userinfoHeader)
            });
          });
          res.on('error', reject);
        };

        if (proxyUrl && proxyUrl.startsWith('http://')) {
          const pUrl = new URL(proxyUrl);
          const pHost = pUrl.hostname;
          const pPort = parseInt(pUrl.port, 10) || 7890;
          if (isHttps) {
            const connectReq = http.request({
              host: pHost,
              port: pPort,
              method: 'CONNECT',
              path: `${u.hostname}:${u.port || 443}`,
              headers: { Host: `${u.hostname}:${u.port || 443}` },
              timeout: timeoutMs
            });
            connectReq.on('connect', (cRes, socket) => {
              if (cRes.statusCode !== 200) {
                socket.destroy();
                return reject(new Error(`通过代理拉取订阅失败 (CONNECT ${cRes.statusCode})`));
              }
              const req = https.request(
                {
                  agent: false,
                  createConnection: () =>
                    tls.connect({
                      socket,
                      servername: u.hostname,
                      rejectUnauthorized: true
                    }),
                  host: u.hostname,
                  port: u.port ? parseInt(u.port, 10) : 443,
                  path: `${u.pathname}${u.search}`,
                  method: 'GET',
                  headers: { ...reqHeaders, Host: u.host },
                  timeout: timeoutMs
                },
                handleRes
              );
              req.on('error', reject);
              req.on('timeout', () => {
                req.destroy();
                reject(new Error(`拉取订阅超时 (${timeoutMs}ms)`));
              });
              req.end();
            });
            connectReq.on('error', reject);
            connectReq.on('timeout', () => {
              connectReq.destroy();
              reject(new Error(`代理连接订阅超时 (${timeoutMs}ms)`));
            });
            connectReq.end();
            return;
          } else {
            const req = http.request(
              {
                agent: false,
                host: pHost,
                port: pPort,
                path: u.toString(),
                method: 'GET',
                headers: { ...reqHeaders, Host: u.host },
                timeout: timeoutMs
              },
              handleRes
            );
            req.on('error', reject);
            req.on('timeout', () => {
              req.destroy();
              reject(new Error(`拉取订阅超时 (${timeoutMs}ms)`));
            });
            req.end();
            return;
          }
        }

        const lib = isHttps ? https : http;
        const req = lib.request(
          {
            hostname: u.hostname,
            port: u.port ? parseInt(u.port, 10) : isHttps ? 443 : 80,
            path: `${u.pathname}${u.search}`,
            method: 'GET',
            headers: reqHeaders,
            timeout: timeoutMs
          },
          handleRes
        );
        req.on('error', (err: any) => {
          reject(new Error(`拉取订阅失败 (${err?.code || err?.message || String(err)})`));
        });
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`拉取订阅超时 (${timeoutMs}ms)，若机场订阅域名在云服务器被屏蔽，可在本地下载配置后粘贴到下方「手动粘贴配置」框导入`));
        });
        req.end();
      });
    };

    try {
      return await doSingleFetch(cleanUrl, maxRedirects, undefined);
    } catch (directErr) {
      // If Mihomo or an explicit proxy is available, retry via proxy (handles blocked subscription domains!)
      const fallbackProxy = options?.proxyUrl || (this.isRunning() ? this.getProxyUrl() : '');
      if (fallbackProxy && fallbackProxy.startsWith('http://')) {
        return await doSingleFetch(cleanUrl, maxRedirects, fallbackProxy);
      }
      throw directErr;
    }
  }

  public async importSubscription(params: {
    url?: string;
    rawContent?: string;
    autoStart?: boolean;
    selectedNode?: string;
    fallbackProxyUrl?: string;
  }): Promise<ClashSubscriptionStatus> {
    const cleanUrl = String(params.url || '').trim();
    const cleanRaw = String(params.rawContent || '').trim();
    if (!cleanUrl && !cleanRaw) {
      throw new Error('请填写 Clash 订阅链接，或直接粘贴 Clash YAML / 节点内容');
    }

    let payload = '';
    let userinfo: SubscriptionUserinfo | null = null;
    let sourceType: 'url' | 'raw' = 'raw';

    if (cleanRaw) {
      payload = cleanRaw;
      sourceType = 'raw';
    } else {
      const fetched = await this.fetchSubscriptionFromUrl(cleanUrl, {
        proxyUrl: params.fallbackProxyUrl || (this.isRunning() ? this.getProxyUrl() : undefined)
      });
      payload = fetched.body;
      userinfo = fetched.userinfo;
      sourceType = 'url';
    }

    const validation = validateSubscriptionContent(payload);
    if (!validation.valid || !validation.normalizedContent) {
      this.lastError = validation.error || '订阅格式无效';
      throw new Error(this.lastError);
    }

    this.ensureStorageDir();
    const hadOld = fs.existsSync(this.providerPath);
    const oldBackup = hadOld ? fs.readFileSync(this.providerPath, 'utf8') : null;
    const oldMeta = this.meta ? { ...this.meta } : null;

    fs.writeFileSync(this.providerPath, validation.normalizedContent, 'utf8');
    this.meta = {
      sourceType,
      maskedUrl: cleanUrl ? maskSubscriptionUrl(cleanUrl) : oldMeta?.maskedUrl || '',
      updatedAt: new Date().toISOString(),
      nodeCount: 0,
      selectedNode: params.selectedNode || this.selectedNode || 'STEAM_AUTO',
      userinfo: userinfo || (sourceType === 'url' ? null : oldMeta?.userinfo || null)
    };
    this.saveMetaToDisk();

    if (params.autoStart === false) {
      return this.getStatus();
    }

    // Restart Mihomo to load new subscription cleanly
    if (this.isRunning()) {
      await this.stop();
    }

    try {
      await this.start(params.selectedNode || this.selectedNode);
      if (!this.skipInitialDelayTest) {
        await this.testDelays(4500).catch(() => {});
      }
      const st = this.getStatus();
      if (this.logger) {
        this.logger.info('CLASH_SUB_IMPORTED', {
          sourceType,
          format: validation.format,
          maskedUrl: st.maskedUrl,
          nodeCount: st.nodeCount,
          autoNodeCount: st.autoNodeCount,
          effectiveNode: st.effectiveNode,
          effectiveLatencyMs: st.effectiveLatencyMs
        });
      }
      return st;
    } catch (err: any) {
      // Restore previous working subscription if validation/start failed
      if (oldBackup !== null) {
        try {
          fs.writeFileSync(this.providerPath, oldBackup, 'utf8');
          this.meta = oldMeta;
          this.saveMetaToDisk();
        } catch {}
      }
      throw err;
    }
  }

  public async probeSteamThroughProxy(timeoutMs: number = 8000): Promise<ClashSteamProbeResult> {
    const t0 = Date.now();
    if (!this.isRunning() || !this.mixedPort) {
      return {
        reachable: false,
        latencyMs: Date.now() - t0,
        effectiveNode: this.effectiveNode,
        error: 'CLASH_SUB_NOT_RUNNING',
        details: 'Clash 订阅加速尚未启动'
      };
    }

    const mixedPort = this.mixedPort;
    const effNode = this.effectiveNode;

    return new Promise<ClashSteamProbeResult>((resolve) => {
      let settled = false;
      let activeSocket: net.Socket | null = null;
      let activeTls: tls.TLSSocket | null = null;
      let activeReq: http.ClientRequest | null = null;
      let connectReq: http.ClientRequest | null = null;

      const done = (r: ClashSteamProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        resolve(r);
      };

      const overallTimer = setTimeout(() => {
        try { activeReq?.destroy(); } catch {}
        try { activeTls?.destroy(); } catch {}
        try { activeSocket?.destroy(); } catch {}
        try { connectReq?.destroy(); } catch {}
        done({
          reachable: false,
          latencyMs: Date.now() - t0,
          effectiveNode: effNode,
          error: 'TIMEOUT',
          details: `通过 Clash 节点连接/握手 Steam 超时 (${timeoutMs}ms)，可尝试切换其他海外节点`
        });
      }, timeoutMs);

      connectReq = http.request({
        host: '127.0.0.1',
        port: mixedPort,
        method: 'CONNECT',
        path: 'steamcommunity.com:443',
        headers: { Host: 'steamcommunity.com:443' },
        timeout: timeoutMs
      });

      connectReq.on('connect', (cRes, socket) => {
        activeSocket = socket;
        if (settled) {
          socket.destroy();
          return;
        }
        if (cRes.statusCode !== 200) {
          socket.destroy();
          done({
            reachable: false,
            latencyMs: Date.now() - t0,
            effectiveNode: effNode,
            error: `CONNECT_HTTP_${cRes.statusCode}`,
            details: `Clash 代理隧道连接失败 (HTTP ${cRes.statusCode})`
          });
          return;
        }

        const tlsSock = tls.connect(
          {
            socket,
            servername: 'steamcommunity.com',
            rejectUnauthorized: true
          },
          () => {
            if (settled) {
              tlsSock.destroy();
              return;
            }
            const req = https.request(
              {
                createConnection: () => tlsSock,
                host: 'steamcommunity.com',
                path: '/',
                method: 'HEAD',
                headers: {
                  Host: 'steamcommunity.com',
                  'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
                  Connection: 'close'
                },
                agent: false,
                timeout: timeoutMs
              },
              (res) => {
                res.resume();
                const status = res.statusCode || 0;
                const serverHeader = String(res.headers['server'] || '');
                const ok = status >= 200 && status < 400;
                done({
                  reachable: ok,
                  latencyMs: Date.now() - t0,
                  statusCode: status,
                  serverHeader,
                  effectiveNode: effNode,
                  error: ok ? undefined : `HTTP_${status}`,
                  details: ok
                    ? `Clash 订阅加速直达 Steam (${effNode || '自动节点'}, Server: ${serverHeader || 'nginx'}) 畅通`
                    : `通过 Clash 节点访问 Steam 返回 HTTP ${status}`
                });
              }
            );
            activeReq = req;
            req.on('error', (err: any) => {
              done({
                reachable: false,
                latencyMs: Date.now() - t0,
                effectiveNode: effNode,
                error: err?.code || err?.message || String(err),
                details: `通过 Clash 节点访问 Steam 失败: ${err?.message || String(err)}`
              });
            });
            req.on('timeout', () => {
              req.destroy();
              done({
                reachable: false,
                latencyMs: Date.now() - t0,
                effectiveNode: effNode,
                error: 'TIMEOUT',
                details: `通过 Clash 节点访问 Steam 超时 (${timeoutMs}ms)，可尝试切换其他海外节点`
              });
            });
            req.end();
          }
        );
        activeTls = tlsSock;

        tlsSock.on('error', (err: any) => {
          done({
            reachable: false,
            latencyMs: Date.now() - t0,
            effectiveNode: effNode,
            error: err?.code || err?.message || String(err),
            details: `通过 Clash 节点建立 Steam TLS 失败: ${err?.message || String(err)}`
          });
        });
      });

      connectReq.on('error', (err: any) => {
        done({
          reachable: false,
          latencyMs: Date.now() - t0,
          effectiveNode: effNode,
          error: err?.code || err?.message || String(err),
          details: `连接本地 Clash 代理端口失败: ${err?.message || String(err)}`
        });
      });

      connectReq.on('timeout', () => {
        connectReq.destroy();
        done({
          reachable: false,
          latencyMs: Date.now() - t0,
          effectiveNode: effNode,
          error: 'TIMEOUT',
          details: `Clash 代理连接 Steam 超时 (${timeoutMs}ms)`
        });
      });

      connectReq.end();
    });
  }
}

import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';
import { Logger } from '../utils/logger';

export interface AcceleratorEndpoint {
  host: string;
  port: number;
  family?: 4 | 6;
  latencyMs: number;
  supportsStaticCdn?: boolean;
  cooldownUntil?: number;
  failures?: number;
  source?: string;
}

export interface AcceleratorTestOverrides {
  akamaiEndpoints?: Array<{
    host: string;
    port: number;
    family?: 4 | 6;
    latencyMs?: number;
    supportsStaticCdn?: boolean;
  }>;
  akamaiIpv6Endpoints?: Array<{
    host: string;
    port: number;
    latencyMs?: number;
    supportsStaticCdn?: boolean;
  }>;
  fastlyEndpoints?: Array<{
    host: string;
    port: number;
    latencyMs?: number;
  }>;
  skipDohDiscovery?: boolean;
  upstreamRejectUnauthorized?: boolean;
}

export interface SteamLocalAcceleratorOptions {
  customIps?: string | string[];
  bindHost?: string;
  bindPort?: number;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  refreshIntervalMs?: number;
  testOverrides?: AcceleratorTestOverrides;
}

export interface SteamLocalAcceleratorStatus {
  running: boolean;
  enabled: boolean;
  bindHost: string;
  port: number | null;
  proxyUrl: string;
  spkiPin: string;
  ipv6Available: boolean;
  commentRouteMode: 'IPV6_DIRECT' | 'IPV4_DIRECT';
  activeAkamaiIpv6: string | null;
  activeAkamaiIpv6LatencyMs: number | null;
  healthyAkamaiIpv6Count: number;
  akamaiIpv6Pool: Array<{
    host: string;
    port: number;
    latencyMs: number;
    supportsStaticCdn: boolean;
    inCooldown: boolean;
    source: string;
  }>;
  activeAkamaiIp: string | null;
  activeAkamaiLatencyMs: number | null;
  healthyAkamaiCount: number;
  akamaiPool: Array<{
    host: string;
    port: number;
    latencyMs: number;
    supportsStaticCdn: boolean;
    inCooldown: boolean;
    source: string;
  }>;
  activeFastlyIp: string | null;
  activeFastlyLatencyMs: number | null;
  healthyFastlyCount: number;
  customIps: string[];
  requestsTotal: number;
  requestsFailed: number;
  failovers: number;
  passthroughCount: number;
  startedAt: string | null;
  lastProbeAt: string | null;
  lastError: string | null;
}

export interface AcceleratorProbeSummary {
  reachable: boolean;
  latencyMs: number;
  statusCode?: number;
  serverHeader?: string;
  upstreamIp?: string | null;
  ipv6Reachable?: boolean;
  ipv6UpstreamIp?: string | null;
  ipv6LatencyMs?: number | null;
  commentRouteMode?: 'IPV6_DIRECT' | 'IPV4_DIRECT';
  error?: string;
  details: string;
}

// =============================================================================
// Pure Node.js Zero-Dependency ASN.1 DER X.509 v3 SAN Certificate Builder
// =============================================================================

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, ...parts);
}

function derSet(...parts: Buffer[]): Buffer {
  return derTag(0x31, ...parts);
}

function derInt(bufOrNum: Buffer | number): Buffer {
  let b: Buffer;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) {
      b = Buffer.from([0]);
    } else {
      const hex = bufOrNum.toString(16);
      b = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
    }
  } else {
    b = Buffer.from(bufOrNum);
  }
  if (b.length === 0) b = Buffer.from([0]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}

function derBitStr(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.from([0]), buf);
}

function derOid(oidStr: string): Buffer {
  const nums = oidStr.split('.').map(Number);
  const out: number[] = [nums[0] * 40 + nums[1]];
  for (let i = 2; i < nums.length; i++) {
    let n = nums[i];
    const enc: number[] = [n & 0x7f];
    n >>= 7;
    while (n > 0) {
      enc.unshift((n & 0x7f) | 0x80);
      n >>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  if (year >= 2050) {
    const s =
      `${year}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
      `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return derTag(0x18, Buffer.from(s, 'ascii'));
  }
  const yy = String(year).slice(-2);
  const s =
    `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function derCommonName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))));
}

function toPem(der: Buffer, label: string): string {
  const b64 = (der.toString('base64').match(/.{1,64}/g) || []).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

// ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2
const SIG_ALG_ECDSA_SHA256 = derSeq(derOid('1.2.840.10045.4.3.2'));

export function buildSelfSignedSanCertPem(
  hostname: string,
  privateKey: crypto.KeyObject,
  publicKeySpkiDer: Buffer
): string {
  const cleanHost = hostname.toLowerCase().trim() || 'steamcommunity.com';
  const serial = crypto.randomBytes(12);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = Date.now();
  const notBefore = new Date(now - 3600 * 1000);
  const notAfter = new Date(now + 365 * 24 * 3600 * 1000);

  const sanNames = [cleanHost];
  if (cleanHost.includes('.') && !net.isIP(cleanHost)) {
    const parts = cleanHost.split('.');
    if (parts.length >= 2) {
      const wildcard = `*.${parts.slice(-2).join('.')}`;
      if (!sanNames.includes(wildcard)) {
        sanNames.push(wildcard);
      }
    }
  }

  const sanSeq = derSeq(...sanNames.map((d) => derTag(0x82, Buffer.from(d, 'ascii'))));
  const sanExt = derSeq(derOid('2.5.29.17'), derTag(0x04, sanSeq));
  const bcExt = derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derTag(0x04, derSeq()));
  const ekuExt = derSeq(derOid('2.5.29.37'), derTag(0x04, derSeq(derOid('1.3.6.1.5.5.7.3.1'))));
  const exts = derTag(0xa3, derSeq(bcExt, ekuExt, sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(serial),
    SIG_ALG_ECDSA_SHA256,
    derCommonName(cleanHost),
    derSeq(derTime(notBefore), derTime(notAfter)),
    derCommonName(cleanHost),
    publicKeySpkiDer,
    exts
  );

  const signer = crypto.createSign('SHA256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbs, SIG_ALG_ECDSA_SHA256, derBitStr(sig));
  return toPem(certDer, 'CERTIFICATE');
}

// =============================================================================
// Domain Classification & IP Validation Helpers
// =============================================================================

const STEAM_AKAMAI_EXACT_HOSTS = new Set([
  'steamcommunity.com',
  'www.steamcommunity.com',
  'store.steampowered.com',
  'login.steampowered.com',
  'api.steampowered.com',
  'help.steampowered.com',
  'checkout.steampowered.com',
  'media.steampowered.com',
  'partner.steampowered.com'
]);

const AKAMAI_DISCOVERY_CNAMES = [
  'steamcommunity-a.akamaihd.net.edgesuite.net',
  'steamuserimages-a.akamaihd.net.edgesuite.net',
  'steamstore-a.akamaihd.net.edgesuite.net',
  'eaassets-a.akamaihd.net.edgesuite.net'
];

const AKAMAI_IPV6_DISCOVERY_CNAMES = [
  'steamuserimages-a.akamaihd.net.edgesuite.net',
  'a1639.dscb.akamai.net',
  'shared.akamai.steamstatic.com',
  'avatars.akamai.steamstatic.com',
  'img-s-msn-com.akamaized.net',
  'statuspage.akamaized.net'
];

const FASTLY_DISCOVERY_HOSTS = [
  'community.fastly.steamstatic.com',
  'shared.fastly.steamstatic.com'
];

const CURATED_AKAMAI_FALLBACK_IPS = [
  '23.206.203.178',
  '23.206.203.57',
  '23.49.104.59',
  '184.50.187.66'
];

const CURATED_FASTLY_FALLBACK_IPS = [
  '151.101.66.172',
  '151.101.130.172',
  '151.101.194.172',
  '199.232.194.172'
];

const DOH_ENDPOINTS = [
  { host: '1.12.12.12' },
  { host: '223.5.5.5' }
];

const FASTLY_TO_AKAMAI_MIRROR: Record<string, string> = {
  'community.fastly.steamstatic.com': 'community.akamai.steamstatic.com',
  'avatars.fastly.steamstatic.com': 'avatars.akamai.steamstatic.com',
  'store.fastly.steamstatic.com': 'store.akamai.steamstatic.com'
};

export function isSteamRegionSensitivePath(reqUrl: string): boolean {
  const lower = (reqUrl || '').toLowerCase();
  return (
    lower.includes('/comment/') ||
    lower.includes('/forum/') ||
    lower.includes('discussions') ||
    lower.includes('tradingforum') ||
    lower.includes('eventcomments') ||
    lower.includes('/chat/beginfileupload/')
  );
}

export function classifySteamRoute(hostname: string): 'akamai' | 'fastly' | 'passthrough' {
  const h = (hostname || '').toLowerCase().trim();
  if (!h) return 'passthrough';
  if (
    STEAM_AKAMAI_EXACT_HOSTS.has(h) ||
    h.endsWith('.steamcommunity.com') ||
    h.endsWith('.akamai.steamstatic.com') ||
    /^steam[a-z0-9-]*\.akamaihd\.net$/i.test(h)
  ) {
    return 'akamai';
  }
  if (h.endsWith('.fastly.steamstatic.com') || h.endsWith('.steamstatic.com')) {
    return 'fastly';
  }
  return 'passthrough';
}

export function isUsablePublicIpv4(ip: string): boolean {
  const trimmed = (ip || '').trim();
  if (net.isIP(trimmed) !== 4) return false;
  const parts = trimmed.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  if (parts[0] === 192 && parts[1] === 168) return false;
  if (parts[0] >= 224) return false;
  return true;
}

export function isUsablePublicIpv6(ip: string): boolean {
  const trimmed = (ip || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(trimmed) !== 6) return false;
  if (trimmed === '::' || trimmed === '::1') return false;
  if (trimmed.startsWith('::ffff:')) return false;
  if (trimmed.startsWith('fe80:') || trimmed.startsWith('fe9') || trimmed.startsWith('fea') || trimmed.startsWith('feb')) {
    return false;
  }
  if (trimmed.startsWith('fc') || trimmed.startsWith('fd') || trimmed.startsWith('ff')) {
    return false;
  }
  // Global Unicast IPv6 starts with 2xxx or 3xxx (2000::/3)
  return trimmed.startsWith('2') || trimmed.startsWith('3');
}

export function isUsablePublicIp(ip: string): boolean {
  return isUsablePublicIpv4(ip) || isUsablePublicIpv6(ip);
}

export function parseCustomIpList(raw?: string | string[]): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const out: string[] = [];
  for (const item of items) {
    const cleaned = String(item || '').trim().replace(/^\[|\]$/g, '');
    if (isUsablePublicIp(cleaned) && !out.includes(cleaned)) {
      out.push(cleaned);
    }
  }
  return out;
}

// =============================================================================
// Built-in Steam Local Accelerator
// Zero external binaries, zero Windows root CA, zero system hosts edits.
// Uses DoH Akamai/Fastly IP discovery + empty-SNI TLS + SPKI pinning.
// =============================================================================

export class SteamLocalAccelerator {
  private logger?: Logger;
  private bindHost: string;
  private bindPort: number;
  private probeTimeoutMs: number;
  private requestTimeoutMs: number;
  private refreshIntervalMs: number;
  private customIps: string[];
  private testOverrides?: AcceleratorTestOverrides;

  private leafPrivateKey: crypto.KeyObject;
  private leafPrivatePem: string;
  private leafPublicSpkiDer: Buffer;
  private leafSpkiSha256: string;
  private certCache: Map<string, string> = new Map();

  private proxyServer: http.Server | null = null;
  private mitmHttpServer: http.Server | null = null;
  private akamaiAgent: https.Agent | null = null;
  private akamaiIpv6Agent: https.Agent | null = null;
  private fastlyAgent: https.Agent | null = null;
  private activeSockets: Set<net.Socket> = new Set();
  private activeUpReqs: Set<http.ClientRequest> = new Set();
  private refreshTimer: NodeJS.Timeout | null = null;

  private running: boolean = false;
  private listeningPort: number | null = null;
  private startedAt: string | null = null;
  private lastProbeAt: string | null = null;
  private lastError: string | null = null;

  private akamaiPool: AcceleratorEndpoint[] = [];
  private akamaiIpv6Pool: AcceleratorEndpoint[] = [];
  private fastlyPool: AcceleratorEndpoint[] = [];
  private inFlightRefresh: Promise<SteamLocalAcceleratorStatus> | null = null;

  private requestsTotal: number = 0;
  private requestsFailed: number = 0;
  private failovers: number = 0;
  private passthroughCount: number = 0;

  constructor(logger?: Logger, options?: SteamLocalAcceleratorOptions) {
    this.logger = logger;
    const opts = options || {};
    this.bindHost = opts.bindHost || '127.0.0.1';
    this.bindPort = typeof opts.bindPort === 'number' ? opts.bindPort : 0;
    this.probeTimeoutMs = opts.probeTimeoutMs || 4500;
    this.requestTimeoutMs = opts.requestTimeoutMs || 18000;
    this.refreshIntervalMs = opts.refreshIntervalMs || 30 * 60 * 1000;
    this.customIps = parseCustomIpList(opts.customIps);
    this.testOverrides = opts.testOverrides;

    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.leafPrivateKey = keyPair.privateKey;
    this.leafPrivatePem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    this.leafPublicSpkiDer = keyPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    this.leafSpkiSha256 = crypto.createHash('sha256').update(this.leafPublicSpkiDer).digest('base64');
  }

  public getSpkiPin(): string {
    return this.leafSpkiSha256;
  }

  public getLeafCertPem(hostname: string): string {
    const clean = (hostname || 'steamcommunity.com').toLowerCase().trim();
    const cached = this.certCache.get(clean);
    if (cached) return cached;
    if (this.certCache.size >= 128) {
      const oldestKey = this.certCache.keys().next().value;
      if (oldestKey) this.certCache.delete(oldestKey);
    }
    const pem = buildSelfSignedSanCertPem(clean, this.leafPrivateKey, this.leafPublicSpkiDer);
    this.certCache.set(clean, pem);
    return pem;
  }

  public isRunning(): boolean {
    return this.running && this.listeningPort !== null;
  }

  public getPort(): number | null {
    return this.listeningPort;
  }

  public getProxyUrl(): string {
    if (!this.running || !this.listeningPort) return '';
    return `http://${this.bindHost}:${this.listeningPort}`;
  }

  public setCustomIps(raw?: string | string[]): void {
    this.customIps = parseCustomIpList(raw);
  }

  public async start(): Promise<SteamLocalAcceleratorStatus> {
    if (this.running && this.listeningPort !== null) {
      return this.getStatus();
    }

    this.akamaiAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 32,
      maxFreeSockets: 8,
      timeout: this.requestTimeoutMs
    });
    this.akamaiIpv6Agent = new https.Agent({
      keepAlive: true,
      maxSockets: 24,
      maxFreeSockets: 6,
      timeout: this.requestTimeoutMs
    });
    this.fastlyAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 24,
      maxFreeSockets: 6,
      timeout: this.requestTimeoutMs
    });

    this.mitmHttpServer = http.createServer((pReq, pRes) => {
      this.handleMitmHttpRequest(pReq, pRes);
    });
    this.mitmHttpServer.on('upgrade', (pReq, clientSock, head) => {
      this.handleMitmUpgrade(pReq, clientSock as tls.TLSSocket, head);
    });
    this.mitmHttpServer.on('clientError', (_err, sock) => {
      try {
        sock.destroy();
      } catch {}
    });

    this.proxyServer = http.createServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('SteamLocalAccelerator expects HTTP CONNECT tunneling.');
    });

    this.proxyServer.on('connection', (sock) => {
      this.trackSocket(sock);
    });
    this.proxyServer.on('connect', (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket as net.Socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.proxyServer!;
      const onErr = (err: Error) => {
        srv.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        srv.removeListener('error', onErr);
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.listeningPort = addr.port;
        }
        resolve();
      };
      srv.once('error', onErr);
      srv.once('listening', onListen);
      srv.listen(this.bindPort, this.bindHost);
    });

    this.running = true;
    this.startedAt = new Date().toISOString();
    this.lastError = null;

    await this.refreshEndpoints();

    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        if (!this.running) return;
        this.refreshEndpoints().catch((err: any) => {
          this.lastError = err?.message || String(err);
        });
      }, this.refreshIntervalMs);
      if (typeof this.refreshTimer.unref === 'function') {
        this.refreshTimer.unref();
      }
    }

    const st = this.getStatus();
    if (this.logger) {
      this.logger.info('STEAM_ACCELERATOR_STARTED', {
        proxyUrl: st.proxyUrl,
        commentRouteMode: st.commentRouteMode,
        ipv6Available: st.ipv6Available,
        activeAkamaiIpv6: st.activeAkamaiIpv6,
        activeAkamaiIpv6LatencyMs: st.activeAkamaiIpv6LatencyMs,
        healthyAkamaiIpv6Count: st.healthyAkamaiIpv6Count,
        activeAkamaiIp: st.activeAkamaiIp,
        activeAkamaiLatencyMs: st.activeAkamaiLatencyMs,
        healthyAkamaiCount: st.healthyAkamaiCount,
        activeFastlyIp: st.activeFastlyIp,
        healthyFastlyCount: st.healthyFastlyCount
      });
    }
    return st;
  }

  public async stop(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }

    const wasRunning = this.running;
    this.running = false;
    this.listeningPort = null;

    for (const upReq of Array.from(this.activeUpReqs)) {
      try {
        upReq.destroy();
      } catch {}
    }
    this.activeUpReqs.clear();

    for (const sock of Array.from(this.activeSockets)) {
      try {
        sock.destroy();
      } catch {}
    }
    this.activeSockets.clear();

    if (this.akamaiAgent) {
      try {
        this.akamaiAgent.destroy();
      } catch {}
      this.akamaiAgent = null;
    }
    if (this.akamaiIpv6Agent) {
      try {
        this.akamaiIpv6Agent.destroy();
      } catch {}
      this.akamaiIpv6Agent = null;
    }
    if (this.fastlyAgent) {
      try {
        this.fastlyAgent.destroy();
      } catch {}
      this.fastlyAgent = null;
    }

    if (this.mitmHttpServer) {
      try {
        this.mitmHttpServer.close();
      } catch {}
      this.mitmHttpServer = null;
    }

    if (this.proxyServer) {
      const srv = this.proxyServer;
      this.proxyServer = null;
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    if (wasRunning && this.logger) {
      this.logger.info('STEAM_ACCELERATOR_STOPPED', {
        requestsTotal: this.requestsTotal,
        requestsFailed: this.requestsFailed,
        failovers: this.failovers
      });
    }
  }

  public getStatus(): SteamLocalAcceleratorStatus {
    const now = Date.now();
    const activeAkamaiIpv6 = this.pickIpv6Endpoint();
    const activeAkamai = this.pickEndpoint('akamai');
    const activeFastly = this.pickEndpoint('fastly');
    const healthyAkamaiIpv6Count = this.akamaiIpv6Pool.filter((e) => !e.cooldownUntil || e.cooldownUntil <= now).length;
    const healthyAkamaiCount = this.akamaiPool.filter((e) => !e.cooldownUntil || e.cooldownUntil <= now).length;
    const healthyFastlyCount = this.fastlyPool.filter((e) => !e.cooldownUntil || e.cooldownUntil <= now).length;
    const ipv6Available = healthyAkamaiIpv6Count > 0;

    return {
      running: this.isRunning(),
      enabled: this.isRunning(),
      bindHost: this.bindHost,
      port: this.listeningPort,
      proxyUrl: this.getProxyUrl(),
      spkiPin: this.leafSpkiSha256,
      ipv6Available,
      commentRouteMode: ipv6Available ? 'IPV6_DIRECT' : 'IPV4_DIRECT',
      activeAkamaiIpv6: activeAkamaiIpv6 ? activeAkamaiIpv6.host : null,
      activeAkamaiIpv6LatencyMs: activeAkamaiIpv6 ? activeAkamaiIpv6.latencyMs : null,
      healthyAkamaiIpv6Count,
      akamaiIpv6Pool: this.akamaiIpv6Pool.map((e) => ({
        host: e.host,
        port: e.port,
        latencyMs: e.latencyMs,
        supportsStaticCdn: Boolean(e.supportsStaticCdn),
        inCooldown: Boolean(e.cooldownUntil && e.cooldownUntil > now),
        source: e.source || 'doh_aaaa'
      })),
      activeAkamaiIp: activeAkamai ? activeAkamai.host : null,
      activeAkamaiLatencyMs: activeAkamai ? activeAkamai.latencyMs : null,
      healthyAkamaiCount,
      akamaiPool: this.akamaiPool.map((e) => ({
        host: e.host,
        port: e.port,
        latencyMs: e.latencyMs,
        supportsStaticCdn: Boolean(e.supportsStaticCdn),
        inCooldown: Boolean(e.cooldownUntil && e.cooldownUntil > now),
        source: e.source || 'doh'
      })),
      activeFastlyIp: activeFastly ? activeFastly.host : null,
      activeFastlyLatencyMs: activeFastly ? activeFastly.latencyMs : null,
      healthyFastlyCount,
      customIps: [...this.customIps],
      requestsTotal: this.requestsTotal,
      requestsFailed: this.requestsFailed,
      failovers: this.failovers,
      passthroughCount: this.passthroughCount,
      startedAt: this.startedAt,
      lastProbeAt: this.lastProbeAt,
      lastError: this.lastError
    };
  }

  public async refreshEndpoints(): Promise<SteamLocalAcceleratorStatus> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    this.inFlightRefresh = this.doRefreshEndpoints().finally(() => {
      this.inFlightRefresh = null;
    });
    return this.inFlightRefresh;
  }

  private async doRefreshEndpoints(): Promise<SteamLocalAcceleratorStatus> {
    if (this.testOverrides?.skipDohDiscovery) {
      this.akamaiPool = (this.testOverrides.akamaiEndpoints || []).map((ep) => ({
        host: ep.host,
        port: ep.port,
        family: ep.family || (net.isIP(ep.host) === 6 ? 6 : 4),
        latencyMs: ep.latencyMs ?? 5,
        supportsStaticCdn: ep.supportsStaticCdn !== false,
        source: 'test_override'
      }));
      this.akamaiIpv6Pool = (this.testOverrides.akamaiIpv6Endpoints || []).map((ep) => ({
        host: ep.host,
        port: ep.port,
        family: 6,
        latencyMs: ep.latencyMs ?? 5,
        supportsStaticCdn: ep.supportsStaticCdn !== false,
        source: 'test_override_v6'
      }));
      this.fastlyPool = (this.testOverrides.fastlyEndpoints || []).map((ep) => ({
        host: ep.host,
        port: ep.port,
        family: 4,
        latencyMs: ep.latencyMs ?? 5,
        source: 'test_override'
      }));
      this.lastProbeAt = new Date().toISOString();
      this.lastError = null;
      return this.getStatus();
    }

    const akamaiCandidates = new Map<string, string>();
    const akamaiIpv6Candidates = new Map<string, string>();
    for (const ip of this.customIps) {
      if (net.isIP(ip) === 6) {
        akamaiIpv6Candidates.set(ip, 'custom');
      } else {
        akamaiCandidates.set(ip, 'custom');
      }
    }

    const fastlyCandidates = new Map<string, string>();

    const dohQueries: Array<Promise<void>> = [];
    for (const cname of AKAMAI_DISCOVERY_CNAMES) {
      dohQueries.push(
        this.queryDohRecords(cname, 'A').then((ips) => {
          for (const ip of ips) {
            if (!akamaiCandidates.has(ip)) akamaiCandidates.set(ip, 'doh');
          }
        })
      );
    }
    for (const cname of AKAMAI_IPV6_DISCOVERY_CNAMES) {
      dohQueries.push(
        this.queryDohRecords(cname, 'AAAA').then((ips) => {
          for (const ip of ips) {
            if (!akamaiIpv6Candidates.has(ip)) akamaiIpv6Candidates.set(ip, 'doh_aaaa');
          }
        })
      );
    }
    for (const host of FASTLY_DISCOVERY_HOSTS) {
      dohQueries.push(
        this.queryDohRecords(host, 'A').then((ips) => {
          for (const ip of ips) {
            if (!fastlyCandidates.has(ip)) fastlyCandidates.set(ip, 'doh');
          }
        })
      );
    }

    await Promise.all(dohQueries);

    for (const ip of CURATED_AKAMAI_FALLBACK_IPS) {
      if (!akamaiCandidates.has(ip)) akamaiCandidates.set(ip, 'curated');
    }
    for (const ip of CURATED_FASTLY_FALLBACK_IPS) {
      if (!fastlyCandidates.has(ip)) fastlyCandidates.set(ip, 'curated');
    }

    const akamaiList = Array.from(akamaiCandidates.entries()).slice(0, 12);
    const akamaiIpv6List = Array.from(akamaiIpv6Candidates.entries()).slice(0, 10);
    const fastlyList = Array.from(fastlyCandidates.entries()).slice(0, 8);

    const [akamaiResults, akamaiIpv6Results, fastlyResults] = await Promise.all([
      Promise.all(akamaiList.map(([ip, source]) => this.probeAkamaiCandidate(ip, source, 4))),
      Promise.all(akamaiIpv6List.map(([ip, source]) => this.probeAkamaiCandidate(ip, source, 6))),
      Promise.all(fastlyList.map(([ip, source]) => this.probeFastlyCandidate(ip, source)))
    ]);

    const sortAkamai = (list: Array<AcceleratorEndpoint | null>): AcceleratorEndpoint[] =>
      list
        .filter((r): r is AcceleratorEndpoint => r !== null)
        .sort((a, b) => {
          const aCustom = a.source === 'custom' ? 1 : 0;
          const bCustom = b.source === 'custom' ? 1 : 0;
          if (aCustom !== bCustom) return bCustom - aCustom;
          const aStatic = a.supportsStaticCdn ? 1 : 0;
          const bStatic = b.supportsStaticCdn ? 1 : 0;
          if (aStatic !== bStatic) return bStatic - aStatic;
          return a.latencyMs - b.latencyMs;
        });

    const healthyAkamai = sortAkamai(akamaiResults);
    const healthyAkamaiIpv6 = sortAkamai(akamaiIpv6Results);

    const healthyFastly = fastlyResults
      .filter((r): r is AcceleratorEndpoint => r !== null)
      .sort((a, b) => a.latencyMs - b.latencyMs);

    // Only keep verified live IPv6 endpoints so IPv4-only hosts never stall on dead IPv6 routes
    this.akamaiIpv6Pool = healthyAkamaiIpv6;

    if (healthyAkamai.length > 0) {
      this.akamaiPool = healthyAkamai;
      this.lastError = null;
    } else if (this.akamaiPool.length === 0) {
      // Retain curated fallback entries even if probe temporarily timed out so proxy can still attempt
      this.akamaiPool = CURATED_AKAMAI_FALLBACK_IPS.map((ip) => ({
        host: ip,
        port: 443,
        family: 4,
        latencyMs: 9999,
        supportsStaticCdn: ip !== '184.50.187.66',
        source: 'fallback_unverified'
      }));
      this.lastError =
        healthyAkamaiIpv6.length > 0
          ? null
          : 'No Akamai EdgeSuite IP responded cleanly during probe; using fallback pool';
    }

    if (healthyFastly.length > 0) {
      this.fastlyPool = healthyFastly;
    } else if (this.fastlyPool.length === 0) {
      this.fastlyPool = CURATED_FASTLY_FALLBACK_IPS.map((ip) => ({
        host: ip,
        port: 443,
        family: 4,
        latencyMs: 9999,
        source: 'fallback_unverified'
      }));
    }

    this.lastProbeAt = new Date().toISOString();

    if (this.logger) {
      this.logger.info('STEAM_ACCELERATOR_ENDPOINTS_REFRESHED', {
        commentRouteMode: this.akamaiIpv6Pool.length > 0 ? 'IPV6_DIRECT' : 'IPV4_DIRECT',
        healthyAkamaiIpv6Count: healthyAkamaiIpv6.length,
        topAkamaiIpv6: this.akamaiIpv6Pool[0]
          ? `${this.akamaiIpv6Pool[0].host} (${this.akamaiIpv6Pool[0].latencyMs}ms)`
          : 'none',
        healthyAkamaiCount: healthyAkamai.length,
        topAkamai: this.akamaiPool[0]
          ? `${this.akamaiPool[0].host} (${this.akamaiPool[0].latencyMs}ms, static=${Boolean(this.akamaiPool[0].supportsStaticCdn)})`
          : 'none',
        healthyFastlyCount: healthyFastly.length,
        topFastly: this.fastlyPool[0] ? `${this.fastlyPool[0].host} (${this.fastlyPool[0].latencyMs}ms)` : 'none'
      });
    }

    return this.getStatus();
  }

  public async probeThroughAccelerator(timeoutMs: number = 8000): Promise<AcceleratorProbeSummary> {
    const t0 = Date.now();
    const ep4 = this.pickEndpoint('akamai');
    const ep6 = this.pickIpv6Endpoint();
    if (!this.isRunning() || (!ep4 && !ep6)) {
      return {
        reachable: false,
        latencyMs: Date.now() - t0,
        upstreamIp: ep4 ? ep4.host : ep6 ? ep6.host : null,
        ipv6Reachable: false,
        ipv6UpstreamIp: null,
        ipv6LatencyMs: null,
        commentRouteMode: 'IPV4_DIRECT',
        error: 'ACCELERATOR_NOT_RUNNING',
        details: '内置 Steam 轻加速尚未启动或无可用节点'
      };
    }

    const [res4, res6] = await Promise.all([
      ep4
        ? this.rawUpstreamHeadProbe(ep4.host, ep4.port, '', 'steamcommunity.com', '/', timeoutMs, true, 4)
        : Promise.resolve(null),
      ep6
        ? this.rawUpstreamHeadProbe(ep6.host, ep6.port, '', 'steamcommunity.com', '/', Math.min(timeoutMs, 5000), true, 6)
        : Promise.resolve(null)
    ]);

    const v6Ok = Boolean(res6 && res6.ok);
    const v4Ok = Boolean(res4 && res4.ok);
    const primaryRes = v6Ok ? res6! : res4 || res6!;
    const primaryEp = v6Ok ? ep6! : ep4 || ep6!;

    if (!v6Ok && !v4Ok) {
      return {
        reachable: false,
        latencyMs: primaryRes.latencyMs,
        statusCode: primaryRes.statusCode,
        serverHeader: primaryRes.serverHeader,
        upstreamIp: primaryEp.host,
        ipv6Reachable: false,
        ipv6UpstreamIp: ep6 ? ep6.host : null,
        ipv6LatencyMs: res6 ? res6.latencyMs : null,
        commentRouteMode: 'IPV4_DIRECT',
        error: primaryRes.error || `HTTP_${primaryRes.statusCode || 0}`,
        details: `通过内置加速节点 ${primaryEp.host} 访问 steamcommunity.com 失败: ${primaryRes.error || primaryRes.statusCode}`
      };
    }

    return {
      reachable: true,
      latencyMs: primaryRes.latencyMs,
      statusCode: primaryRes.statusCode,
      serverHeader: primaryRes.serverHeader,
      upstreamIp: primaryEp.host,
      ipv6Reachable: v6Ok,
      ipv6UpstreamIp: v6Ok && ep6 ? ep6.host : null,
      ipv6LatencyMs: v6Ok && res6 ? res6.latencyMs : null,
      commentRouteMode: v6Ok ? 'IPV6_DIRECT' : 'IPV4_DIRECT',
      details: v6Ok
        ? `内置加速 IPv6 直连 Akamai/Valve (${ep6!.host}, Server: ${res6!.serverHeader || 'nginx'}, ${res6!.latencyMs}ms) 畅通`
        : `内置加速 IPv4 直连 Akamai/Valve (${ep4!.host}, Server: ${res4!.serverHeader || 'nginx'}) 畅通（当前无可用 IPv6 节点）`
    };
  }

  private trackSocket(sock: net.Socket): void {
    this.activeSockets.add(sock);
    sock.once('close', () => {
      this.activeSockets.delete(sock);
    });
  }

  private queryDohRecords(domain: string, recordType: 'A' | 'AAAA'): Promise<string[]> {
    const expectedTypeCode = recordType === 'AAAA' ? 28 : 1;
    const validator = recordType === 'AAAA' ? isUsablePublicIpv6 : isUsablePublicIpv4;
    const perProvider = DOH_ENDPOINTS.map(
      (provider) =>
        new Promise<string[]>((resolve) => {
          const req = https.request(
            {
              host: provider.host,
              port: 443,
              path: `/resolve?name=${encodeURIComponent(domain)}&type=${recordType}`,
              method: 'GET',
              timeout: 3500,
              headers: {
                Accept: 'application/dns-json'
              }
            },
            (res) => {
              let data = '';
              res.on('data', (chunk) => {
                if (data.length < 32768) data += chunk.toString('utf8');
              });
              res.on('end', () => {
                try {
                  const parsed = JSON.parse(data);
                  const answers = Array.isArray(parsed?.Answer) ? parsed.Answer : [];
                  const ips = answers
                    .filter((a: any) => a && a.type === expectedTypeCode && typeof a.data === 'string' && validator(a.data))
                    .map((a: any) => a.data.trim());
                  resolve(ips);
                } catch {
                  resolve([]);
                }
              });
            }
          );
          req.on('error', () => resolve([]));
          req.on('timeout', () => {
            req.destroy();
            resolve([]);
          });
          req.end();
        })
    );

    return Promise.all(perProvider).then((lists) => {
      const seen = new Set<string>();
      for (const list of lists) {
        for (const ip of list) seen.add(ip);
      }
      return Array.from(seen);
    });
  }

  private verifyUpstreamIdentity(
    routeType: 'akamai' | 'fastly',
    hostname: string,
    cert: tls.PeerCertificate
  ): Error | undefined {
    const candidates =
      routeType === 'akamai'
        ? [
            hostname,
            'a248.e.akamai.net',
            'store.steampowered.com',
            'steamcommunity.com',
            'akamaihd.net'
          ]
        : [hostname];

    for (const cand of candidates) {
      if (!tls.checkServerIdentity(cand, cert)) {
        return undefined;
      }
    }
    return new Error(`Upstream TLS certificate SAN mismatch for ${hostname}`);
  }

  private rawUpstreamHeadProbe(
    ip: string,
    port: number,
    sni: string | undefined,
    hostHeader: string,
    reqPath: string,
    timeoutMs: number,
    isAkamai: boolean,
    family: 4 | 6 = 4
  ): Promise<{ ok: boolean; latencyMs: number; statusCode?: number; serverHeader?: string; error?: string }> {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let settled = false;
      const done = (res: { ok: boolean; latencyMs: number; statusCode?: number; serverHeader?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      const rejectUnauthorized =
        this.testOverrides?.upstreamRejectUnauthorized !== undefined
          ? this.testOverrides.upstreamRejectUnauthorized
          : true;

      const req = https.request(
        {
          host: ip,
          port,
          family,
          method: 'HEAD',
          path: reqPath,
          servername: sni,
          rejectUnauthorized,
          checkServerIdentity: rejectUnauthorized
            ? (_h, cert) => this.verifyUpstreamIdentity(isAkamai ? 'akamai' : 'fastly', hostHeader, cert)
            : () => undefined,
          headers: {
            Host: hostHeader,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
            Connection: 'close'
          },
          agent: false,
          timeout: timeoutMs
        },
        (res) => {
          res.resume();
          const status = res.statusCode || 0;
          const serverHeader = String(res.headers['server'] || '');
          const serverLower = serverHeader.toLowerCase();
          const isBlockedByProxyOrCdn =
            status === 403 ||
            status === 406 ||
            status === 429 ||
            status >= 500 ||
            serverLower.includes('akamaighost') ||
            serverLower.includes('watttoolkit') ||
            serverLower.includes('kestrel');
          const ok = status >= 200 && status < 400 && !isBlockedByProxyOrCdn;
          done({
            ok,
            latencyMs: Date.now() - t0,
            statusCode: status,
            serverHeader,
            error: ok ? undefined : `STATUS_${status}_${serverHeader || 'BLOCKED'}`
          });
        }
      );

      req.on('error', (err: any) => {
        done({ ok: false, latencyMs: Date.now() - t0, error: err?.code || err?.message || String(err) });
      });
      req.on('timeout', () => {
        req.destroy();
        done({ ok: false, latencyMs: Date.now() - t0, error: 'TIMEOUT' });
      });
      req.end();
    });
  }

  private async probeAkamaiCandidate(ip: string, source: string, family: 4 | 6 = 4): Promise<AcceleratorEndpoint | null> {
    const probeTimeout = family === 6 ? Math.min(this.probeTimeoutMs, 3500) : this.probeTimeoutMs;
    const communityProbe = await this.rawUpstreamHeadProbe(
      ip,
      443,
      '',
      'steamcommunity.com',
      '/',
      probeTimeout,
      true,
      family
    );
    if (!communityProbe.ok) {
      return null;
    }

    const staticProbe = await this.rawUpstreamHeadProbe(
      ip,
      443,
      '',
      'community.akamai.steamstatic.com',
      '/public/javascript/global.js',
      Math.min(this.probeTimeoutMs, 3500),
      true,
      family
    );

    return {
      host: ip,
      port: 443,
      family,
      latencyMs: communityProbe.latencyMs,
      supportsStaticCdn: staticProbe.ok,
      source
    };
  }

  private async probeFastlyCandidate(ip: string, source: string): Promise<AcceleratorEndpoint | null> {
    const res = await this.rawUpstreamHeadProbe(
      ip,
      443,
      'community.fastly.steamstatic.com',
      'community.fastly.steamstatic.com',
      '/public/javascript/global.js',
      Math.min(this.probeTimeoutMs, 3500),
      false,
      4
    );
    if (!res.ok) return null;
    return {
      host: ip,
      port: 443,
      family: 4,
      latencyMs: res.latencyMs,
      source
    };
  }

  private pickIpv6Endpoint(options?: { requireStaticCdn?: boolean; excludeHosts?: Set<string> }): AcceleratorEndpoint | null {
    if (this.akamaiIpv6Pool.length === 0) return null;
    const now = Date.now();
    const exclude = options?.excludeHosts;
    const candidates = this.akamaiIpv6Pool.filter((e) => !exclude || !exclude.has(e.host));
    if (candidates.length === 0) return null;
    if (options?.requireStaticCdn) {
      const staticHealthy = candidates.find(
        (e) => e.supportsStaticCdn && (!e.cooldownUntil || e.cooldownUntil <= now)
      );
      if (staticHealthy) return staticHealthy;
    }
    return candidates.find((e) => !e.cooldownUntil || e.cooldownUntil <= now) || null;
  }

  private pickEndpoint(
    routeType: 'akamai' | 'fastly',
    options?: { requireStaticCdn?: boolean; excludeHosts?: Set<string>; preferIpv6?: boolean }
  ): AcceleratorEndpoint | null {
    if (routeType === 'akamai' && options?.preferIpv6) {
      const v6 = this.pickIpv6Endpoint({
        requireStaticCdn: options.requireStaticCdn,
        excludeHosts: options.excludeHosts
      });
      if (v6) return v6;
    }

    const pool = routeType === 'akamai' ? this.akamaiPool : this.fastlyPool;
    if (pool.length === 0) return null;
    const now = Date.now();
    const exclude = options?.excludeHosts;

    const candidates = pool.filter((e) => !exclude || !exclude.has(e.host));
    if (candidates.length === 0) return null;

    if (routeType === 'akamai' && options?.requireStaticCdn) {
      const staticHealthy = candidates.find(
        (e) => e.supportsStaticCdn && (!e.cooldownUntil || e.cooldownUntil <= now)
      );
      if (staticHealthy) return staticHealthy;
    }

    const healthy = candidates.find((e) => !e.cooldownUntil || e.cooldownUntil <= now);
    if (healthy) return healthy;

    // All cooled down: return the one whose cooldown expires earliest
    return [...candidates].sort((a, b) => (a.cooldownUntil || 0) - (b.cooldownUntil || 0))[0] || null;
  }

  private markEndpointDegraded(endpoint: AcceleratorEndpoint, reason: string): void {
    endpoint.failures = (endpoint.failures || 0) + 1;
    endpoint.cooldownUntil = Date.now() + 2 * 60 * 1000;
    this.failovers++;
    this.lastError = `Endpoint ${endpoint.host} degraded: ${reason}`;
    if (this.logger) {
      this.logger.warn('STEAM_ACCELERATOR_ENDPOINT_DEGRADED', {
        ip: endpoint.host,
        reason,
        failures: endpoint.failures,
        failovers: this.failovers
      });
    }
  }

  private handleConnect(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer): void {
    this.trackSocket(clientSocket);

    const rawUrl = req.url || '';
    const lastColon = rawUrl.lastIndexOf(':');
    const hostname = (lastColon > 0 ? rawUrl.slice(0, lastColon) : rawUrl).replace(/^\[|\]$/g, '').toLowerCase();
    const port = lastColon > 0 ? parseInt(rawUrl.slice(lastColon + 1), 10) || 443 : 443;

    const routeType = port === 443 ? classifySteamRoute(hostname) : 'passthrough';

    if (routeType === 'passthrough' || !this.mitmHttpServer) {
      this.passthroughCount++;
      const upstream = net.connect(port, hostname, () => {
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length > 0) {
            upstream.write(head);
          }
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        } catch {
          upstream.destroy();
          clientSocket.destroy();
        }
      });
      this.trackSocket(upstream);
      upstream.setTimeout(this.requestTimeoutMs, () => upstream.destroy());
      upstream.on('error', () => {
        try {
          if (!clientSocket.destroyed) {
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          }
        } catch {}
        clientSocket.destroy();
      });
      clientSocket.on('error', () => upstream.destroy());
      clientSocket.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      return;
    }

    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    } catch {
      clientSocket.destroy();
      return;
    }

    // Push any already-buffered TLS ClientHello bytes back onto the underlying TCP socket BEFORE wrapping in TLSSocket
    if (head && head.length > 0) {
      clientSocket.unshift(head);
    }

    const tlsSock = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: this.leafPrivatePem,
      cert: this.getLeafCertPem(hostname),
      ALPNProtocols: ['http/1.1']
    });
    (tlsSock as any).__accelTargetHost = hostname;
    (tlsSock as any).__accelRouteType = routeType;
    this.trackSocket(tlsSock);

    tlsSock.on('error', () => {
      try {
        clientSocket.destroy();
      } catch {}
    });
    clientSocket.on('error', () => {
      try {
        tlsSock.destroy();
      } catch {}
    });

    this.mitmHttpServer.emit('connection', tlsSock);
  }

  private handleMitmHttpRequest(pReq: http.IncomingMessage, pRes: http.ServerResponse): void {
    const sock: any = pReq.socket;
    const rawHostHeader = String(pReq.headers.host || '').split(':')[0].toLowerCase().trim();
    const hostname = String(sock?.__accelTargetHost || rawHostHeader || 'steamcommunity.com').toLowerCase();
    const routeType: 'akamai' | 'fastly' =
      sock?.__accelRouteType === 'fastly' ? 'fastly' : classifySteamRoute(hostname) === 'fastly' ? 'fastly' : 'akamai';

    this.requestsTotal++;
    const method = (pReq.method || 'GET').toUpperCase();
    const isIdempotent = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    const triedHosts = new Set<string>();

    const forwardAttempt = (
      currentRoute: 'akamai' | 'fastly',
      effectiveHostHeader: string,
      attemptNum: number
    ) => {
      if (!this.running || pRes.destroyed || pRes.writableEnded) {
        return;
      }
      const requireStaticCdn =
        currentRoute === 'akamai' &&
        (effectiveHostHeader.endsWith('.akamai.steamstatic.com') || effectiveHostHeader.endsWith('.akamaihd.net'));
      // Prefer IPv6 Akamai endpoints for steamcommunity.com and all comment/discussion endpoints
      // (bypasses Steam's China IPv4 GeoIP block "讨论区在您的地区不可用" without any third-party relay)
      const preferIpv6 =
        currentRoute === 'akamai' &&
        (effectiveHostHeader === 'steamcommunity.com' ||
          effectiveHostHeader === 'www.steamcommunity.com' ||
          isSteamRegionSensitivePath(pReq.url || ''));
      const endpoint = this.pickEndpoint(currentRoute, {
        requireStaticCdn,
        excludeHosts: triedHosts,
        preferIpv6
      });

      if (!endpoint) {
        // Fallback: if Fastly exhausted and host has Akamai mirror, seamlessly switch to Akamai mirror
        if (currentRoute === 'fastly' && FASTLY_TO_AKAMAI_MIRROR[hostname]) {
          triedHosts.clear();
          forwardAttempt('akamai', FASTLY_TO_AKAMAI_MIRROR[hostname], attemptNum + 1);
          return;
        }
        this.requestsFailed++;
        if (!pRes.headersSent) {
          pRes.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        pRes.end('SteamLocalAccelerator: No healthy upstream endpoint available.');
        return;
      }

      triedHosts.add(endpoint.host);

      const upstreamHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(pReq.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === 'proxy-connection' ||
          lower === 'proxy-authorization' ||
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'te' ||
          lower === 'trailers'
        ) {
          continue;
        }
        upstreamHeaders[k] = v;
      }
      upstreamHeaders.host = effectiveHostHeader;

      const rejectUnauthorized =
        this.testOverrides?.upstreamRejectUnauthorized !== undefined
          ? this.testOverrides.upstreamRejectUnauthorized
          : true;
      const upstreamSni = currentRoute === 'akamai' ? '' : effectiveHostHeader;
      const epFamily: 4 | 6 = endpoint.family || (net.isIP(endpoint.host) === 6 ? 6 : 4);
      const agent =
        currentRoute === 'akamai'
          ? epFamily === 6
            ? this.akamaiIpv6Agent
            : this.akamaiAgent
          : this.fastlyAgent;

      const upReq = https.request(
        {
          host: endpoint.host,
          port: endpoint.port,
          family: epFamily,
          method,
          path: pReq.url || '/',
          headers: upstreamHeaders,
          servername: upstreamSni,
          rejectUnauthorized,
          checkServerIdentity: rejectUnauthorized
            ? (_h, cert) => this.verifyUpstreamIdentity(currentRoute, effectiveHostHeader, cert)
            : () => undefined,
          agent: agent || undefined,
          timeout: this.requestTimeoutMs
        },
        (upRes) => {
          this.activeUpReqs.delete(upReq);
          if (!this.running || pRes.destroyed) {
            upRes.resume();
            return;
          }
          const status = upRes.statusCode || 502;
          const serverHdr = String(upRes.headers['server'] || '').toLowerCase();
          const isAkamaiBlockOrThrottle =
            (status === 403 && serverHdr.includes('akamaighost')) || status === 429;

          if (isAkamaiBlockOrThrottle) {
            this.markEndpointDegraded(endpoint, `HTTP_${status}_${serverHdr || 'throttle'}`);
            if (isIdempotent && attemptNum < 2 && !pRes.headersSent) {
              upRes.resume();
              forwardAttempt(currentRoute, effectiveHostHeader, attemptNum + 1);
              return;
            }
          }

          if (!pRes.headersSent) {
            const respHeaders: http.OutgoingHttpHeaders = { ...upRes.headers };
            delete respHeaders['proxy-connection'];
            delete respHeaders['keep-alive'];
            pRes.writeHead(status, respHeaders);
          }
          upRes.on('error', () => {
            try {
              if (!pRes.destroyed && !pRes.writableEnded) pRes.destroy();
            } catch {}
          });
          upRes.pipe(pRes);
        }
      );

      this.activeUpReqs.add(upReq);
      upReq.once('close', () => {
        this.activeUpReqs.delete(upReq);
      });

      upReq.on('timeout', () => {
        if (!this.running) {
          upReq.destroy();
          return;
        }
        upReq.destroy(new Error(`Upstream timeout (${this.requestTimeoutMs}ms)`));
      });

      upReq.on('error', (err: any) => {
        this.activeUpReqs.delete(upReq);
        if (!this.running || pRes.destroyed || pRes.writableEnded) {
          return;
        }
        const errCode = err?.code || err?.message || String(err);
        this.markEndpointDegraded(endpoint, errCode);

        if (isIdempotent && attemptNum < 2 && !pRes.headersSent) {
          forwardAttempt(currentRoute, effectiveHostHeader, attemptNum + 1);
          return;
        }
        if (currentRoute === 'fastly' && isIdempotent && FASTLY_TO_AKAMAI_MIRROR[hostname] && !pRes.headersSent) {
          triedHosts.clear();
          forwardAttempt('akamai', FASTLY_TO_AKAMAI_MIRROR[hostname], attemptNum + 1);
          return;
        }

        this.requestsFailed++;
        if (!pRes.headersSent) {
          pRes.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        if (!pRes.writableEnded) {
          pRes.end(`SteamLocalAccelerator upstream error: ${errCode}`);
        }
      });

      pRes.once('close', () => {
        if (!pRes.writableEnded) {
          upReq.destroy();
        }
      });

      if (isIdempotent) {
        upReq.end();
      } else {
        pReq.on('error', () => {
          try { upReq.destroy(); } catch {}
        });
        pReq.pipe(upReq);
      }
    };

    if (isIdempotent) {
      pReq.resume();
    }
    forwardAttempt(routeType, hostname, 1);
  }

  private handleMitmUpgrade(pReq: http.IncomingMessage, clientSock: tls.TLSSocket, head: Buffer): void {
    const hostname = String((clientSock as any).__accelTargetHost || pReq.headers.host || 'steamcommunity.com')
      .split(':')[0]
      .toLowerCase();
    const routeType: 'akamai' | 'fastly' =
      (clientSock as any).__accelRouteType === 'fastly' ? 'fastly' : 'akamai';
    const endpoint = this.pickEndpoint(routeType);
    if (!endpoint) {
      clientSock.destroy();
      return;
    }

    const rejectUnauthorized =
      this.testOverrides?.upstreamRejectUnauthorized !== undefined
        ? this.testOverrides.upstreamRejectUnauthorized
        : true;

    const rawSock = net.createConnection({
      host: endpoint.host,
      port: endpoint.port,
      family: endpoint.family || (net.isIP(endpoint.host) === 6 ? 6 : 4)
    });
    const upTls = tls.connect(
      {
        socket: rawSock,
        servername: routeType === 'akamai' ? '' : hostname,
        rejectUnauthorized,
        checkServerIdentity: rejectUnauthorized
          ? (_h, cert) => this.verifyUpstreamIdentity(routeType, hostname, cert)
          : () => undefined,
        timeout: this.requestTimeoutMs
      },
      () => {
        const headerLines: string[] = [`${pReq.method || 'GET'} ${pReq.url || '/'} HTTP/1.1`];
        for (const [k, v] of Object.entries(pReq.headers)) {
          if (k.toLowerCase() === 'proxy-connection') continue;
          if (Array.isArray(v)) {
            for (const item of v) headerLines.push(`${k}: ${item}`);
          } else if (v !== undefined) {
            headerLines.push(`${k}: ${v}`);
          }
        }
        upTls.write(`${headerLines.join('\r\n')}\r\n\r\n`);
        if (head && head.length > 0) upTls.write(head);
        clientSock.pipe(upTls);
        upTls.pipe(clientSock);
      }
    );

    this.trackSocket(upTls);
    upTls.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upTls.destroy());
  }
}

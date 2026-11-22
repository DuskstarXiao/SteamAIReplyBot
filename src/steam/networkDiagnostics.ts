import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { BotConfig } from '../config/schema';

export interface ProbeResult {
  target: string;
  reachable: boolean;
  latencyMs: number;
  statusCode?: number;
  resolvedIp?: string;
  error?: string;
  details?: string;
}

export interface NetworkDiagnosticsReport {
  checkedAt: string;
  steamDirect: ProbeResult;
  steamProxy: ProbeResult | null;
  deepseekDirect: ProbeResult;
  recommendation: string;
}

export class SteamNetworkDiagnostics {
  public static async probeDnsAndTls(hostname: string, pathName: string = '/', timeoutMs: number = 8000): Promise<ProbeResult> {
    const t0 = Date.now();
    let resolvedIp: string | undefined;
    try {
      const addresses = await dns.promises.lookup(hostname);
      resolvedIp = addresses.address;
      const resInfo = await new Promise<{ statusCode: number }>((resolve, reject) => {
        const req = https.request(
          {
            hostname,
            port: 443,
            path: pathName,
            method: 'HEAD',
            timeout: timeoutMs,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0 Safari/537.36'
            }
          },
          (res) => {
            res.resume();
            resolve({ statusCode: res.statusCode || 0 });
          }
        );
        req.on('error', reject);
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`TLS/HTTP timed out after ${timeoutMs}ms`));
        });
        req.end();
      });

      return {
        target: hostname,
        reachable: true,
        latencyMs: Date.now() - t0,
        statusCode: resInfo.statusCode,
        resolvedIp,
        details: `Resolved IP: ${resolvedIp}`
      };
    } catch (e: any) {
      const errCode = e?.code || e?.message || String(e);
      const isLoopbackHijack = resolvedIp === '127.0.0.1' || resolvedIp === '::1';
      return {
        target: hostname,
        reachable: false,
        latencyMs: Date.now() - t0,
        resolvedIp,
        error: errCode,
        details: isLoopbackHijack
          ? `${errCode} (DNS 解析指向 ${resolvedIp}，本机 hosts/Steam++ 正拦截 443 端口)`
          : (e?.message || String(e))
      };
    }
  }

  public static async probeProxyToSteam(proxyUrlStr: string, username?: string, password?: string, timeoutMs: number = 8000): Promise<ProbeResult> {
    const t0 = Date.now();
    const trimmed = (proxyUrlStr || '').trim();
    const normalizedUrl = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    const safeDisplay = normalizedUrl.replace(/\/\/[^@]+@/, '//***@');
    try {
      const u = new URL(normalizedUrl);
      const host = u.hostname;
      const port = parseInt(u.port, 10) || (u.protocol.startsWith('socks') ? 1080 : 7890);

      if (u.protocol.startsWith('socks')) {
        // TCP reachability probe for SOCKS5 port
        await new Promise<void>((resolve, reject) => {
          const sock = net.createConnection({ host, port, timeout: timeoutMs }, () => {
            sock.destroy();
            resolve();
          });
          sock.on('error', reject);
          sock.on('timeout', () => {
            sock.destroy();
            reject(new Error(`SOCKS proxy ${host}:${port} timed out`));
          });
        });
        return {
          target: safeDisplay,
          reachable: true,
          latencyMs: Date.now() - t0,
          details: 'SOCKS proxy port reachable (Playwright Chromium will route Steam via this tunnel)'
        };
      }

      // HTTP CONNECT tunnel probe to steamcommunity.com:443
      const headers: Record<string, string> = { Host: 'steamcommunity.com:443' };
      const authUser = username || u.username;
      const authPass = password || u.password;
      if (authUser) {
        const token = Buffer.from(`${decodeURIComponent(authUser)}:${decodeURIComponent(authPass || '')}`).toString('base64');
        headers['Proxy-Authorization'] = `Basic ${token}`;
      }

      const statusCode = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host,
          port,
          method: 'CONNECT',
          path: 'steamcommunity.com:443',
          headers,
          timeout: timeoutMs
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode || 0);
        });
        req.on('error', reject);
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`HTTP proxy CONNECT timed out after ${timeoutMs}ms`));
        });
        req.end();
      });

      const ok = statusCode >= 200 && statusCode < 300;
      return {
        target: safeDisplay,
        reachable: ok,
        latencyMs: Date.now() - t0,
        statusCode,
        details: ok ? 'HTTP CONNECT tunnel to steamcommunity.com:443 succeeded' : `HTTP proxy returned status ${statusCode}`,
        error: ok ? undefined : `CONNECT_HTTP_${statusCode}`
      };
    } catch (e: any) {
      return {
        target: safeDisplay,
        reachable: false,
        latencyMs: Date.now() - t0,
        error: e?.code || e?.message || String(e),
        details: e?.message || String(e)
      };
    }
  }

  public static async runDiagnostics(
    config: BotConfig,
    override?: {
      PROXY_SERVER?: string;
      PROXY_USERNAME?: string;
      PROXY_PASSWORD?: string;
      DEEPSEEK_BASE_URL?: string;
    }
  ): Promise<NetworkDiagnosticsReport> {
    let deepseekHost = 'api.deepseek.com';
    const baseUrl = override?.DEEPSEEK_BASE_URL ?? config.DEEPSEEK_BASE_URL;
    try {
      if (baseUrl) {
        deepseekHost = new URL(baseUrl).hostname;
      }
    } catch {}

    const effectiveProxyServer = (override?.PROXY_SERVER !== undefined ? override.PROXY_SERVER : config.PROXY_SERVER) || '';
    const effectiveProxyUser = override?.PROXY_USERNAME !== undefined ? override.PROXY_USERNAME : config.PROXY_USERNAME;
    const effectiveProxyPass = override?.PROXY_PASSWORD !== undefined ? override.PROXY_PASSWORD : config.PROXY_PASSWORD;

    const steamDirectPromise = this.probeDnsAndTls('steamcommunity.com', '/');
    const deepseekPromise = this.probeDnsAndTls(deepseekHost, '/');
    const proxyPromise = effectiveProxyServer.trim()
      ? this.probeProxyToSteam(effectiveProxyServer.trim(), effectiveProxyUser, effectiveProxyPass)
      : Promise.resolve(null);

    const [steamDirect, deepseekDirect, steamProxy] = await Promise.all([
      steamDirectPromise,
      deepseekPromise,
      proxyPromise
    ]);

    const isLocalCertHijack =
      steamDirect.resolvedIp === '127.0.0.1' ||
      steamDirect.resolvedIp === '::1' ||
      steamDirect.error === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
      steamDirect.error === 'SELF_SIGNED_CERT_IN_CHAIN' ||
      steamDirect.error === 'DEPTH_ZERO_SELF_SIGNED_CERT';

    let recommendation = '';
    if (steamProxy) {
      if (steamProxy.reachable) {
        recommendation = '独立代理通道探测可用！保存设置后脚本内置浏览器会自动重启并走此代理（仅 Steam 走代理，DeepSeek 与面板直连）。';
      } else {
        recommendation = `配置的代理 (${steamProxy.target}) 当前不可达：${steamProxy.error}。请检查本机轻量代理服务（如 sing-box/mihomo/v2rayN）端口是否正确或已启动。`;
      }
    } else if (steamDirect.reachable) {
      recommendation = `当前服务器直连 steamcommunity.com 畅通 (${steamDirect.latencyMs}ms)，无需 Steam++ 或额外代理。`;
    } else if (isLocalCertHijack) {
      recommendation = `检测到本机 Steam++ (${steamDirect.resolvedIp || '127.0.0.1'}) 正在接管 steamcommunity.com：【情况 A - 继续用 Steam++】上方所有输入框保持留空即可（不用填 PROXY_SERVER），请打开服务器上的 Steam++，确认同时勾选加速「Steam 社区」+「Steam 静态资源/CDN」并点击「安装证书」；【情况 B - 用 Clash/v2rayN/mihomo】请先关闭 Steam++ 的社区反代，再把对应本地端口（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808）填进上方第一格 PROXY_SERVER 并保存。`;
    } else {
      recommendation = `当前服务器直连 steamcommunity.com 受限 (${steamDirect.error || '超时/SNI重置'})。推荐在火山云改用轻量无界面服务（如 sing-box / mihomo / SSH SOCKS5）并在设置中填入 PROXY_SERVER（例如 http://127.0.0.1:7890），彻底告别耗内存的桌面版 Steam++；若需零运维直连，也可直接使用香港/新加坡/日本轻量云。`;
    }

    return {
      checkedAt: new Date().toISOString(),
      steamDirect,
      steamProxy,
      deepseekDirect,
      recommendation
    };
  }
}

import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';
import { BotConfig } from '../config/schema';
import { isUsablePublicIpv6 } from './localAccelerator';
import { buildProxyUrlWithAuth, createProxyAgent } from './steamHttpClient';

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
  steamAccelerator: ProbeResult | null;
  clashSubscription?: ProbeResult | null;
  ipv6Akamai?: ProbeResult | null;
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
    const fullProxyUrl = buildProxyUrlWithAuth({
      proxyServer: proxyUrlStr,
      proxyUsername: username,
      proxyPassword: password
    });
    const safeDisplay = fullProxyUrl.replace(/\/\/[^@]+@/, '//***@');
    try {
      const u = new URL(fullProxyUrl);
      const host = u.hostname;
      const port = parseInt(u.port, 10) || (u.protocol.startsWith('socks') ? 1080 : 7890);

      // For SOCKS5/SOCKS4 proxies, execute an end-to-end TLS HEAD request to steamcommunity.com via SocksProxyAgent
      if (u.protocol.startsWith('socks')) {
        const agent = createProxyAgent(fullProxyUrl);
        if (!agent) {
          return {
            target: safeDisplay,
            reachable: false,
            latencyMs: Date.now() - t0,
            error: 'INVALID_SOCKS_PROXY_URL',
            details: 'SOCKS 代理地址格式无效'
          };
        }
        const resInfo = await new Promise<{ statusCode: number; serverHeader: string }>((resolve, reject) => {
          let settled = false;
          let req: http.ClientRequest | null = null;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { req?.destroy(); } catch {}
            reject(new Error(`SOCKS proxy TLS probe to steamcommunity.com timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          req = https.request(
            {
              hostname: 'steamcommunity.com',
              port: 443,
              path: '/',
              method: 'HEAD',
              agent,
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0 Safari/537.36',
                Connection: 'close'
              }
            },
            (res) => {
              res.resume();
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve({
                statusCode: res.statusCode || 0,
                serverHeader: String(res.headers['server'] || '')
              });
            }
          );
          req.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          });
          req.end();
        });

        const ok = resInfo.statusCode >= 200 && resInfo.statusCode < 400;
        return {
          target: safeDisplay,
          reachable: ok,
          latencyMs: Date.now() - t0,
          statusCode: resInfo.statusCode,
          details: ok
            ? `SOCKS 代理端到端直达 steamcommunity.com 成功 (HTTP ${resInfo.statusCode}, Server: ${resInfo.serverHeader || 'Steam'})`
            : `SOCKS 代理返回异常状态 HTTP ${resInfo.statusCode}`,
          error: ok ? undefined : `SOCKS_HTTP_${resInfo.statusCode}`
        };
      }

      // For HTTP/HTTPS proxies, establish an HTTP CONNECT tunnel to steamcommunity.com:443
      const headers: Record<string, string> = { Host: 'steamcommunity.com:443' };
      const authUser = username || u.username;
      const authPass = password || u.password;
      if (authUser) {
        const token = Buffer.from(`${decodeURIComponent(authUser)}:${decodeURIComponent(authPass || '')}`).toString('base64');
        headers['Proxy-Authorization'] = `Basic ${token}`;
      }

      const statusCode = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let req: http.ClientRequest | null = null;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { req?.destroy(); } catch {}
          reject(new Error(`HTTP proxy CONNECT timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        req = http.request({
          host,
          port,
          method: 'CONNECT',
          path: 'steamcommunity.com:443',
          headers,
          timeout: timeoutMs
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res.statusCode || 0);
        });
        req.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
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

  public static async probeIpv6Akamai(timeoutMs: number = 4500): Promise<ProbeResult> {
    const t0 = Date.now();
    const dohHosts = ['223.5.5.5', '1.12.12.12'];
    let resolvedIpv6: string | null = null;

    for (const dohHost of dohHosts) {
      if (resolvedIpv6) break;
      resolvedIpv6 = await new Promise<string | null>((resolve) => {
        const req = https.request(
          {
            host: dohHost,
            port: 443,
            path: '/resolve?name=steamuserimages-a.akamaihd.net.edgesuite.net&type=AAAA',
            method: 'GET',
            timeout: Math.min(timeoutMs, 3000),
            headers: { Accept: 'application/dns-json' }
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
                const hit = answers.find(
                  (a: any) => a && a.type === 28 && typeof a.data === 'string' && isUsablePublicIpv6(a.data)
                );
                resolve(hit ? String(hit.data).trim() : null);
              } catch {
                resolve(null);
              }
            });
          }
        );
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
        req.end();
      });
    }

    if (!resolvedIpv6) {
      return {
        target: 'Akamai IPv6 (steamcommunity.com)',
        reachable: false,
        latencyMs: Date.now() - t0,
        error: 'DOH_AAAA_EMPTY',
        details: '未能从 DoH 获取 Akamai IPv6 节点地址'
      };
    }

    try {
      const resInfo = await new Promise<{ statusCode: number; serverHeader: string }>((resolve, reject) => {
        const req = https.request(
          {
            host: resolvedIpv6!,
            port: 443,
            family: 6,
            path: '/',
            method: 'HEAD',
            servername: '',
            rejectUnauthorized: true,
            checkServerIdentity: (_h, cert) => {
              for (const cand of ['steamcommunity.com', 'a248.e.akamai.net', 'store.steampowered.com', 'akamaihd.net']) {
                if (!tls.checkServerIdentity(cand, cert)) return undefined;
              }
              return new Error('Akamai IPv6 cert SAN mismatch');
            },
            timeout: timeoutMs,
            headers: {
              Host: 'steamcommunity.com',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0 Safari/537.36',
              Connection: 'close'
            },
            agent: false
          },
          (res) => {
            res.resume();
            resolve({
              statusCode: res.statusCode || 0,
              serverHeader: String(res.headers['server'] || '')
            });
          }
        );
        req.on('error', reject);
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`IPv6 probe timed out after ${timeoutMs}ms`));
        });
        req.end();
      });

      const ok = resInfo.statusCode >= 200 && resInfo.statusCode < 400;
      return {
        target: `Akamai IPv6 (${resolvedIpv6})`,
        reachable: ok,
        latencyMs: Date.now() - t0,
        statusCode: resInfo.statusCode,
        resolvedIp: resolvedIpv6,
        error: ok ? undefined : `HTTP_${resInfo.statusCode}`,
        details: ok
          ? `IPv6 直连 Akamai/Valve (${resolvedIpv6}, Server: ${resInfo.serverHeader || 'nginx'}) 畅通`
          : `IPv6 探测返回 HTTP ${resInfo.statusCode}`
      };
    } catch (e: any) {
      const errCode = e?.code || e?.message || String(e);
      return {
        target: `Akamai IPv6 (${resolvedIpv6})`,
        reachable: false,
        latencyMs: Date.now() - t0,
        resolvedIp: resolvedIpv6,
        error: errCode,
        details: `当前网络不支持公网 IPv6 直连 (${errCode})`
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
      accelerator?: {
        isRunning: () => boolean;
        getStatus?: () => any;
        probeThroughAccelerator: (timeoutMs?: number) => Promise<{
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
        }>;
      } | null;
      clashSubscription?: {
        isRunning: () => boolean;
        getStatus?: () => any;
        probeSteamThroughProxy: (timeoutMs?: number) => Promise<{
          reachable: boolean;
          latencyMs: number;
          statusCode?: number;
          serverHeader?: string;
          effectiveNode: string | null;
          error?: string;
          details: string;
        }>;
      } | null;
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
    const activeClash =
      override?.clashSubscription && override.clashSubscription.isRunning() ? override.clashSubscription : null;
    const activeAccelerator =
      !activeClash && override?.accelerator && override.accelerator.isRunning() ? override.accelerator : null;

    const steamDirectPromise = this.probeDnsAndTls('steamcommunity.com', '/');
    const deepseekPromise = this.probeDnsAndTls(deepseekHost, '/');
    const proxyPromise = !activeClash && !activeAccelerator && effectiveProxyServer.trim()
      ? this.probeProxyToSteam(effectiveProxyServer.trim(), effectiveProxyUser, effectiveProxyPass)
      : Promise.resolve(null);
    const clashRawPromise = activeClash
      ? activeClash.probeSteamThroughProxy(8000)
      : Promise.resolve(null);
    const accelRawPromise = activeAccelerator
      ? activeAccelerator.probeThroughAccelerator(8000)
      : Promise.resolve(null);
    const ipv6DirectProbePromise = activeClash ? Promise.resolve(null) : this.probeIpv6Akamai(4500);

    const [steamDirect, deepseekDirect, steamProxy, clashRaw, accelRaw, ipv6DirectProbe] = await Promise.all([
      steamDirectPromise,
      deepseekPromise,
      proxyPromise,
      clashRawPromise,
      accelRawPromise,
      ipv6DirectProbePromise
    ]);

    const clashSubscription: ProbeResult | null = clashRaw
      ? {
          target: clashRaw.effectiveNode ? `Clash (${clashRaw.effectiveNode})` : 'Clash 订阅加速',
          reachable: clashRaw.reachable,
          latencyMs: clashRaw.latencyMs,
          statusCode: clashRaw.statusCode,
          error: clashRaw.error,
          details: clashRaw.details
        }
      : null;

    const steamAccelerator: ProbeResult | null = accelRaw
      ? {
          target: accelRaw.upstreamIp ? `Built-in Accelerator (${accelRaw.upstreamIp})` : 'Built-in Accelerator',
          reachable: accelRaw.reachable,
          latencyMs: accelRaw.latencyMs,
          statusCode: accelRaw.statusCode,
          resolvedIp: accelRaw.upstreamIp || undefined,
          error: accelRaw.error,
          details: accelRaw.details
        }
      : null;

    const ipv6Akamai: ProbeResult | null = accelRaw && accelRaw.ipv6Reachable
      ? {
          target: accelRaw.ipv6UpstreamIp ? `Akamai IPv6 (${accelRaw.ipv6UpstreamIp})` : 'Akamai IPv6',
          reachable: true,
          latencyMs: accelRaw.ipv6LatencyMs ?? accelRaw.latencyMs,
          statusCode: accelRaw.statusCode,
          resolvedIp: accelRaw.ipv6UpstreamIp || undefined,
          details: `内置加速 IPv6 直连通道畅通 (${accelRaw.ipv6UpstreamIp || 'IPv6'})`
        }
      : ipv6DirectProbe;

    const isLocalCertHijack =
      steamDirect.resolvedIp === '127.0.0.1' ||
      steamDirect.resolvedIp === '::1' ||
      steamDirect.error === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
      steamDirect.error === 'SELF_SIGNED_CERT_IN_CHAIN' ||
      steamDirect.error === 'DEPTH_ZERO_SELF_SIGNED_CERT';

    let recommendation = '';
    if (clashSubscription) {
      if (clashSubscription.reachable) {
        recommendation = `✅ Clash 订阅加速运行畅通（当前节点: ${clashRaw?.effectiveNode || '自动优选'}，${clashSubscription.latencyMs}ms，Server: ${clashRaw?.serverHeader || 'nginx'}）！浏览主页与自动回复留言均走海外节点直达 Steam（无地区限制、无 406 拦截），DeepSeek 保持直连。`;
      } else {
        recommendation = `⚠️ Clash 订阅加速已启动，但当前节点 (${clashRaw?.effectiveNode || '未知'}) 连接 Steam 异常 (${clashSubscription.error || '超时'})。请在上方点击「⚡ 测速优选」或在节点下拉框切换其他海外节点（日本/香港/新加坡/美国）。`;
      }
    } else if (steamAccelerator) {
      if (steamAccelerator.reachable) {
        if (accelRaw && accelRaw.ipv6Reachable) {
          recommendation = `✅ 内置 Steam 轻加速已启用 IPv6 直连通道 (${accelRaw.ipv6UpstreamIp || 'IPv6'}, ${accelRaw.ipv6LatencyMs ?? steamAccelerator.latencyMs}ms)，可零代理绕过大陆 IPv4 留言地域限制与 406 拦截！您现在可以直接关闭桌面版 WattToolkit / Steam++。`;
        } else if (ipv6Akamai && ipv6Akamai.reachable) {
          recommendation = `✅ 本机支持公网 IPv6 (${ipv6Akamai.resolvedIp}, ${ipv6Akamai.latencyMs}ms)！当前内置加速 IPv4 畅通 (${steamAccelerator.latencyMs}ms)，请点击上方「🔄 重新优选节点」激活 IPv6 免代理留言直连通道。`;
        } else {
          recommendation = `⚠️ 内置 Steam 轻加速 IPv4 畅通 (${steamAccelerator.latencyMs}ms)，但当前服务器未检测到可用公网 IPv6 (${ipv6Akamai?.error || '无 IPv6 路由'})，发留言可能提示「讨论区在您的地区不可用」。最简单方案：直接在上方「Clash 订阅一键加速」粘贴机场订阅链接即可完美自动回复！`;
        }
      } else {
        recommendation = `⚠️ 内置 Steam 轻加速已开启，但当前优选节点探测异常 (${steamAccelerator.error || '超时'})。建议直接改用上方「Clash 订阅一键加速」，或点击「重新优选节点」。`;
      }
    } else if (steamProxy) {
      if (steamProxy.reachable) {
        recommendation = '独立代理通道探测可用！保存设置后脚本内置浏览器会自动重启并走此代理（仅 Steam 走代理，DeepSeek 与面板直连）。';
      } else {
        recommendation = `配置的代理 (${steamProxy.target}) 当前不可达：${steamProxy.error}。推荐直接使用上方「Clash 订阅一键加速」，粘贴订阅链接即可无需另开代理软件。`;
      }
    } else if (steamDirect.reachable) {
      recommendation = `当前服务器直连 steamcommunity.com 畅通 (${steamDirect.latencyMs}ms)，无需额外代理。`;
    } else if (isLocalCertHijack) {
      recommendation = `检测到本机 WattToolkit / Steam++ (${steamDirect.resolvedIp || '127.0.0.1'}) 正在接管 steamcommunity.com（可能导致留言 POST 返回 406 失败）。推荐直接在上方「Clash 订阅一键加速」粘贴订阅链接开启加速，并彻底关闭桌面版 WattToolkit！`;
    } else {
      recommendation = `当前服务器直连 steamcommunity.com 受限 (${steamDirect.error || '超时/SNI重置'})。推荐直接在上方「Clash 订阅一键加速」粘贴 Clash 订阅链接一键开启（自动优选海外节点，仅 Steam 走代理、DeepSeek 直连）。`;
    }

    return {
      checkedAt: new Date().toISOString(),
      steamDirect,
      steamProxy,
      steamAccelerator,
      clashSubscription,
      ipv6Akamai,
      deepseekDirect,
      recommendation
    };
  }
}

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { ApiRouter, ApiContext } from './apiRouter';
import { getRuntimeRoot } from '../utils/paths';
import { LogEntry } from '../utils/logger';

export class WebServer {
  private server: http.Server | null = null;
  private apiRouter: ApiRouter;
  private port: number = 3000;
  private host: string = '127.0.0.1';
  private staticDir: string;
  private sseClients: Set<http.ServerResponse> = new Set();
  private logUnsubscribe: (() => void) | null = null;
  private sseHeartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private ctx: ApiContext) {
    this.apiRouter = new ApiRouter(ctx);
    this.staticDir = this.resolveStaticDir();
  }

  private resolveStaticDir(): string {
    const root = getRuntimeRoot();
    const candidates = [
      path.resolve(root, 'dist', 'ui'),
      path.resolve(root, 'src', 'ui'),
      path.resolve(__dirname, '..', 'ui'),
      path.resolve(__dirname, 'ui')
    ];

    for (const dir of candidates) {
      if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'index.html'))) {
        return dir;
      }
    }
    return path.resolve(root, 'src', 'ui');
  }

  public getPort(): number {
    return this.port;
  }

  public getUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  public broadcastEvent(eventName: string, payload: any): void {
    if (this.sseClients.size === 0) return;
    let serialized = '';
    try {
      serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    } catch {
      return;
    }
    for (const client of this.sseClients) {
      try {
        client.write(serialized);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  public async start(preferredPort: number = 3000): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const maxPortAttempts = 20;

      const tryListen = (portToTry: number) => {
        const srv = http.createServer((req, res) => {
          this.handleHttpRequest(req, res).catch((err: any) => {
            try {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ success: false, error: 'Internal server error' }));
              } else if (!res.writableEnded) {
                res.end();
              }
            } catch {}
            this.ctx.logger.warn('WEB_SERVER_UNHANDLED_REQUEST_ERROR', {
              url: req.url,
              error: err?.message || String(err)
            });
          });
        });

        srv.once('error', (err: any) => {
          if (err.code === 'EADDRINUSE') {
            srv.close();
            if (portToTry - preferredPort < maxPortAttempts) {
              tryListen(portToTry + 1);
            } else {
              reject(new Error(`Could not find an open port between ${preferredPort} and ${portToTry}`));
            }
          } else {
            reject(err);
          }
        });

        srv.once('listening', () => {
          this.server = srv;
          const addr = srv.address();
          this.port = addr && typeof addr === 'object' ? addr.port : portToTry;

          if (typeof this.ctx.logger.subscribe === 'function') {
            this.logUnsubscribe = this.ctx.logger.subscribe((entry: LogEntry) => {
              this.broadcastEvent('log', entry);
            });
          }

          this.sseHeartbeatTimer = setInterval(() => {
            if (this.sseClients.size === 0) return;
            for (const client of this.sseClients) {
              try {
                client.write(': ping\n\n');
              } catch {
                this.sseClients.delete(client);
              }
            }
          }, 20000);
          if (typeof this.sseHeartbeatTimer.unref === 'function') {
            this.sseHeartbeatTimer.unref();
          }

          this.ctx.logger.info('WEB_SERVER_STARTED', { host: this.host, port: this.port, url: this.getUrl() });
          resolve(this.port);
        });

        srv.listen(portToTry, this.host);
      };

      tryListen(preferredPort);
    });
  }

  public async stop(): Promise<void> {
    if (this.logUnsubscribe) {
      try { this.logUnsubscribe(); } catch {}
      this.logUnsubscribe = null;
    }
    if (this.sseHeartbeatTimer) {
      clearInterval(this.sseHeartbeatTimer);
      this.sseHeartbeatTimer = null;
    }
    for (const client of this.sseClients) {
      try { client.end(); } catch {}
    }
    this.sseClients.clear();

    return new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(() => {
        try {
          if (typeof (srv as any).closeAllConnections === 'function') {
            (srv as any).closeAllConnections();
          }
        } catch {}
        done();
      }, 2500);
      if (typeof timer.unref === 'function') timer.unref();

      srv.close(done);
      try {
        if (typeof (srv as any).closeIdleConnections === 'function') {
          (srv as any).closeIdleConnections();
        }
        if (typeof (srv as any).closeAllConnections === 'function') {
          (srv as any).closeAllConnections();
        }
      } catch {}
    });
  }

  private isAllowedHostHeader(rawHost: string | undefined): boolean {
    if (!rawHost) return true;
    const h = rawHost.trim().toLowerCase();
    const allowed = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `[::1]:${this.port}`,
      '127.0.0.1',
      'localhost',
      '[::1]'
    ]);
    return allowed.has(h);
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      const validProtocol = u.protocol === 'http:';
      const validHost = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
      const validPort = String(u.port || '80') === String(this.port);
      return validProtocol && validHost && validPort;
    } catch {
      return false;
    }
  }

  private applySecurityHeaders(res: http.ServerResponse, origin?: string): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
    // Strict loopback same-origin CORS only (NEVER wildcard '*')
    if (origin && this.isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase() : '';
    this.applySecurityHeaders(res, originHeader);

    // 1. Block DNS rebinding via strict Host validation
    if (!this.isAllowedHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Forbidden host header' }));
      return;
    }

    // 2. Reject cross-origin browser requests (blocks CSRF / cross-site local API hijacking)
    if (originHeader && !this.isAllowedOrigin(originHeader)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Cross-origin request rejected' }));
      return;
    }
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Cross-site request rejected' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || '/', `http://${this.host}:${this.port}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Malformed request URL' }));
      return;
    }

    // 3. Server-Sent Events live stream (GET /api/events)
    if (parsedUrl.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    // 4. Route API requests
    if (parsedUrl.pathname.startsWith('/api/')) {
      let body: any = undefined;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
        try {
          const maxBytes = parsedUrl.pathname === '/api/clash/import' ? 10 * 1024 * 1024 : 2 * 1024 * 1024;
          body = await this.readRequestBody(req, maxBytes);
        } catch (err: any) {
          const status = err?.message === 'Payload too large' ? 413 : 400;
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: status === 413 ? 'Request payload too large' : 'Invalid JSON request body' }));
          return;
        }
      }

      const { status, data, headers, rawBody } = await this.apiRouter.handleRequest(parsedUrl, req.method || 'GET', body);
      if (rawBody) {
        res.writeHead(status, headers || { 'Content-Type': 'application/octet-stream' });
        res.end(rawBody);
        return;
      }
      res.writeHead(status, headers || { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    // 5. Route Static UI Assets
    this.serveStaticFile(parsedUrl.pathname, res);
  }

  private serveStaticFile(reqPath: string, res: http.ServerResponse): void {
    let decodedPath = reqPath;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const resolvedRoot = path.resolve(this.staticDir);
    let safePath = path.resolve(resolvedRoot, relativePath);
    const rel = path.relative(resolvedRoot, safePath);

    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      safePath = path.join(resolvedRoot, 'index.html');
    }

    if (!fs.existsSync(safePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('UI file not found');
      return;
    }

    const ext = path.extname(safePath).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon'
    };

    const contentType = mimeTypes[ext] || 'application/octet-stream';
    try {
      const content = fs.readFileSync(safePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache'
      });
      res.end(content);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Error reading static file');
    }
  }

  private readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;

      req.on('data', (chunk: Buffer | string) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          aborted = true;
          req.destroy();
          reject(new Error('Payload too large'));
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => {
        if (aborted) return;
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return resolve({});
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(e);
        }
      });

      req.on('error', (err) => {
        if (!aborted) {
          aborted = true;
          reject(err);
        }
      });
    });
  }
}

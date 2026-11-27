// ── wx-bridge 控制台（qq-bridge 同款形态）────────────────────────────────────
// bridge 进程内嵌 http server + 单文件原生页面（public/console.html）：
//   - 仅绑定 127.0.0.1 + Host 校验 + timingSafeEqual token/cookie 鉴权（qq 安全基线）
//   - /api/config GET/POST、/api/status：config.json 原子写 + 内存热更（app-config.mjs）
//   - 端口 3200（WX_CONSOLE_PORT 可覆盖；qq 为 3100，两平台面板互不冲突）
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppConfig, saveAppConfig } from './app-config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_HTML = path.join(ROOT, 'public', 'console.html');
const TOKEN_PATH = path.join(ROOT, 'state', 'console-token');
const COOKIE_MAX_AGE_S = 12 * 3600;

function readOrCreateToken({ logger = () => {} } = {}) {
  try {
    const t = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (t) return t;
  } catch { /* 首次生成 */ }
  const t = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, t, { mode: 0o600 });
  logger(`console token 已生成: ${TOKEN_PATH}`);
  return t;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function startConsoleServer({
  port = 3200,
  driverHealthUrl = 'http://127.0.0.1:8377/health',
  logger = () => {},
} = {}) {
  const token = readOrCreateToken({ logger });

  async function handleApi(req, res, pathname) {
    const json = (code, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    // 鉴权：cookie（登录后）或 x-console-token 头（首次登录）二选一
    const cookies = parseCookies(req.headers.cookie);
    const authed = safeEqual(cookies.wxb_console, token) || safeEqual(req.headers['x-console-token'], token);
    if (!authed) return json(401, { ok: false, reason: 'unauthorized' });

    if (pathname === '/api/login') {
      res.setHeader('Set-Cookie', `wxb_console=${token}; Path=/; HttpOnly; Max-Age=${COOKIE_MAX_AGE_S}; SameSite=Strict`);
      return json(200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/config') {
      return json(200, { ok: true, config: getAppConfig() });
    }
    if (req.method === 'POST' && pathname === '/api/config') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try {
          const patch = JSON.parse(raw || '{}');
          const config = saveAppConfig(patch); // 原子写 + 内存热更（立即生效）
          logger(`console 配置已保存并生效: windowSize=${config.windowSize} `
            + `allowPrivate=${config.allowPrivate.length} allowGroup=${config.allowGroup.length} `
            + `allowAllWhenEmpty=${config.allowAllWhenEmpty} maxTextLength=${config.maxTextLength}`);
          json(200, { ok: true, config });
        } catch (error) {
          json(400, { ok: false, reason: `bad_request: ${error?.message ?? error}` });
        }
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/status') {
      let driver = { ok: false, reason: 'unreachable' };
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const r = await fetch(driverHealthUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (r.ok) driver = await r.json();
      } catch { /* 驱动离线保持默认 */ }
      return json(200, { ok: true, driver, config: getAppConfig(), at: Date.now() });
    }
    return json(404, { ok: false, reason: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    // Host 校验：仅 localhost 访问（qq 同款安全基线）
    const host = String(req.headers.host ?? '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) {
      res.writeHead(403).end('forbidden host');
      return;
    }
    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname).catch((error) => {
        logger(`console api 异常: ${error?.message ?? error}`);
        res.writeHead(500).end('internal error');
      });
      return;
    }
    // 静态页面（单文件 console.html；未登录时页面自身出 token 输入框）
    fs.readFile(CONSOLE_HTML, (err, body) => {
      if (err) { res.writeHead(404).end('console.html missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
      res.end(body);
    });
  });

  server.listen(port, '127.0.0.1', () => {
    logger(`console server on http://127.0.0.1:${port}（token: ${TOKEN_PATH}）`);
  });
  return server;
}

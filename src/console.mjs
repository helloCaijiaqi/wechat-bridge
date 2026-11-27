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
  gatewayClient = null, // 会话列表/立即唤醒/初始提示词经网关代理（测试传 null 降级）
  adapterId = '',
  logger = () => {},
} = {}) {
  const token = readOrCreateToken({ logger });

  /** 立即唤醒：构造 kind=event 合成事件信封直发网关（gateway 据此合成一轮 turn，
   *  语义对齐 qq 控制台「立即唤醒」reason=admin）。sessionKey 格式
   *  wx:<adapterId>:<kind>:<id>（ensureWakeConfig 同款）。 */
  async function manualWake(sessionKey) {
    if (!gatewayClient) return { ok: false, reason: 'gateway client unavailable' };
    const m = /^wx:[^:]+:(private|group):(.+)$/.exec(String(sessionKey ?? ''));
    if (!m) return { ok: false, reason: `bad sessionKey: ${sessionKey}（期望 wx:<adapterId>:<kind>:<id>）` };
    const [, kind, id] = m;
    const nowMs = Date.now();
    const envelope = {
      v: 1,
      platform: 'wx',
      adapterId,
      traceId: `wake-${nowMs}-${Math.random().toString(36).slice(2, 8)}`,
      receivedAt: nowMs,
      kind: 'event',
      wake: { kind: 'user', status: 'arrived' },
      conversation: { kind, id },
      message: {
        id: `console-wake-${nowMs}`,
        sender: { id: '0', name: 'console', roles: ['bot'] },
        text: '(console: manual wake)',
      },
    };
    return gatewayClient.inbound(envelope);
  }

  /** 读取 JSON 请求体（POST /api/wake、/api/initial-prompt 用）。 */
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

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
    if (req.method === 'GET' && pathname === '/api/sessions') {
      // 网关侧权威会话列表（server.mjs 边界注释：控制台没有网关密钥，只能经
      // bridge 的 /api/* 代理进来——qq /api/socialV2/states 同款模式）。
      if (!gatewayClient) return json(200, { ok: false, reason: 'gateway client unavailable' });
      const r = await gatewayClient.stateList();
      const body = r?.body ?? r; // http-client 返回 {ok,status,body} 包装
      return json(200, {
        ok: Boolean(body?.ok),
        sessions: Array.isArray(body?.sessions) ? body.sessions : [],
        error: body?.error?.message ?? r?.error ?? null,
      });
    }
    if (req.method === 'POST' && pathname === '/api/wake') {
      const body = await readBody(req);
      const r = await manualWake(body.sessionKey);
      logger(`console 立即唤醒: ${body.sessionKey} -> ${r?.ok ? `turn=${r.turnId ?? '-'}` : r?.error ?? r?.reason ?? 'unknown'}`);
      return json(200, { ok: Boolean(r?.ok), turnId: r?.turnId ?? null, error: r?.error ?? r?.reason ?? null });
    }
    if (req.method === 'POST' && pathname === '/api/initial-prompt') {
      const body = await readBody(req);
      if (!gatewayClient) return json(200, { ok: false, reason: 'gateway client unavailable' });
      if (!body.sessionKey) return json(400, { ok: false, reason: 'sessionKey required' });
      const text = String(body.initialPrompt ?? '');
      if (text.length > 2000) return json(400, { ok: false, reason: 'initialPrompt 超过 2000 字' });
      const r = await gatewayClient.stateUpdate({
        action: 'set_initial_prompt',
        sessionKey: String(body.sessionKey),
        initialPrompt: text,
        source: 'console',
      });
      const payload = r?.body ?? r; // http-client {ok,status,body} 包装
      return json(200, { ok: Boolean(payload?.ok), error: payload?.error?.message ?? r?.error ?? null });
    }
    if (req.method === 'POST' && pathname === '/api/reset') {
      // 控制台重置单会话（owner 微信发 /reset 的等价物）：清网关镜像；桥侧
      // WAKE_DECLARED/批次缓冲由桥订阅 config 变化之外——这里直接连带清理。
      const body = await readBody(req);
      if (!gatewayClient) return json(200, { ok: false, reason: 'gateway client unavailable' });
      if (!body.sessionKey) return json(400, { ok: false, reason: 'sessionKey required' });
      const r = await gatewayClient.stateUpdate({ action: 'reset', sessionKey: String(body.sessionKey), source: 'console' });
      const payload = r?.body ?? r;
      logger(`console 重置会话: ${body.sessionKey} -> ${payload?.ok ? 'ok' : payload?.error?.message ?? r?.error ?? 'unknown'}`);
      return json(200, { ok: Boolean(payload?.ok), error: payload?.error?.message ?? r?.error ?? null });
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

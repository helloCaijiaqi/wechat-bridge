/**
 * wechat-bridge 主循环（P2）：微信 4.x DB → 驱动 → 网关 → DSH 的 Node 侧胶水。
 *
 * 职责（与 qq-bridge bridge.js 巨石的分工）：
 *   - qq 版主循环深耦 OneBot 事件流/媒体管道/语音（437KB 巨石）；
 *   - 微信线只有一条消息流 + 三动作，本文件保持精简：
 *     1. gateway.json 装载 + gateway-watch 热轮换（凭据换 client.rotate）；
 *     2. 网关客户端（WS auto 双栈：握手/心跳/重连退避/熔断全在 client 内）；
 *     3. /v1/actions HTTP server + WS onAction 双通道动作下行（同一 dispatch）；
 *     4. 驱动 /messages 拉取循环：水位 since → 净化 → client.inbound
 *        （网关按 message.id 幂等，重投安全——计划书 §5 P6 补拉验收）。
 *
 * 运维基线（P0 结论）：A 模式（禁自动锁屏+关显示器）；发送抢前台属预期语义。
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadGatewayConfig, gatewayConfigPath } from './core/gateway-config.mjs';
import { createGatewayWatcher } from './gateway/gateway-watch.mjs';
import { createGatewayClient } from './gateway/gateway-client.mjs';
import { createGatewayActionsHandler } from './gateway/gateway-actions.mjs';
import { loadActionsManifest } from './gateway/actions-manifest.mjs';
import { createWxActionHandlers } from './gateway/action-handlers.mjs';
import { toInboundEnvelope } from './chat/sanitize.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 配置 ────────────────────────────────────────────────────────────────────
const cfg = loadGatewayConfig({ root: ROOT, logger: (l) => console.log(`[config] ${l}`) });
const DRIVER_URL = process.env.WX_DRIVER_URL ?? 'http://127.0.0.1:8377';
const POLL_INTERVAL_MS = Number(process.env.WX_POLL_INTERVAL_MS ?? 2_000);
const POLL_MAX_BACKOFF_MS = Number(process.env.WX_POLL_MAX_BACKOFF_MS ?? 30_000);
const ACTIONS_PORT = Number(process.env.WX_ACTIONS_PORT ?? 7193);
const log = (line) => console.log(`[bridge] ${new Date().toISOString()} ${line}`);

// ── 动作面（清单驱动） ───────────────────────────────────────────────────────
const wxActions = createWxActionHandlers({
  driverUrl: DRIVER_URL,
  driverTimeoutMs: 120_000, // 与节流队列对齐：前面排队的消息各占 >=10s
  logger: log,
});
const { manifest, error: manifestError } = loadActionsManifest({ logger: log });
if (!manifest) log(`actions-manifest 未装载（无清单降级为内置分发）: ${manifestError}`);
const dispatchAction = createGatewayActionsHandler({
  secret: cfg.secret,
  platform: cfg.platform,
  manifest,
  handlers: wxActions.handlers,
  sendText: wxActions.sendText,
  enabledOf: wxActions.enabledOf,
  logger: log,
});

// ── 网关客户端（WS auto 双栈） ───────────────────────────────────────────────
const client = createGatewayClient({
  baseUrl: cfg.url,
  adapterId: cfg.adapterId,
  platform: cfg.platform,
  secret: cfg.secret,
  transport: cfg.transport ?? 'auto',
  onAction: async (envelope, sign) => dispatchAction(envelope, sign),
  logger: log,
});

// gateway.json 热轮换：换凭据不重启（transport 变化除外——client 约定）
createGatewayWatcher({
  root: path.dirname(gatewayConfigPath(ROOT)),
  logger: log,
  onChange: (next) => {
    if (!next) return;
    try {
      client.rotate({
        baseUrl: next.url,
        adapterId: next.adapterId,
        platform: next.platform,
        secret: next.secret,
      });
      log(`gateway.json 热轮换完成: ${next.adapterId} @ ${next.url}`);
    } catch (error) {
      log(`gateway.json 轮换失败（保留旧凭据）: ${error?.message ?? error}`);
    }
  },
});

// ── /v1/actions HTTP server（HTTP 下行通道，与 WS 帧并存） ────────────────────
const actionsServer = http.createServer((req, res) => {
  const json = (code, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  if (req.method === 'GET' && req.url === '/v1/actions/manifest') {
    return json(200, { v: 1, platform: cfg.platform, actions: manifest?.actions ?? [] });
  }
  if (req.method === 'POST' && req.url === '/v1/actions') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try {
        const envelope = JSON.parse(raw || '{}');
        const sign = {
          ts: String(req.headers['x-timestamp'] ?? ''),
          nonce: String(req.headers['x-nonce'] ?? ''),
          signature: String(req.headers['x-signature'] ?? ''),
        };
        Promise.resolve(dispatchAction(envelope, sign))
          .then((receipt) => json(200, receipt))
          .catch((error) => json(200, {
            v: 1, actionId: '', ok: false, at: Date.now(),
            error: { code: 'E_INTERNAL', message: String(error?.message ?? error) },
          }));
      } catch (error) {
        json(400, { ok: false, reason: `bad_json: ${error?.message ?? error}` });
      }
    });
    return;
  }
  json(404, { ok: false, reason: 'not_found' });
});
actionsServer.listen(ACTIONS_PORT, '127.0.0.1', () => log(`actions server on 127.0.0.1:${ACTIONS_PORT}`));

// ── 驱动拉取循环 ─────────────────────────────────────────────────────────────
let watermark = null; // driver 返回的 watermark 令牌（进程内续传；驱动侧另有持久化）
let backoffMs = 0;

async function driverMessages() {
  const url = `${DRIVER_URL}/messages?limit=200${watermark ? `&since=${encodeURIComponent(watermark)}` : ''}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`driver HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function pollOnce() {
  const data = await driverMessages();
  watermark = data.watermark ?? watermark;
  const messages = Array.isArray(data.messages) ? data.messages : [];
  for (const msg of messages) {
    const envelope = toInboundEnvelope(msg, { adapterId: cfg.adapterId });
    const result = await client.inbound(envelope);
    if (result?.ok) {
      log(`inbound ok: ${envelope.kind}:${envelope.conversationId} msg=${envelope.message.id} `
        + `turn=${result.turnId ?? '-'} deduped=${Boolean(result.deduped)}`);
    } else {
      // 网关拒绝/网络失败：不本地重试（网关按 message.id 幂等，下轮 watermark
      // 已推进也不丢——驱动水位外的消息由网关侧 dedup 兜底；连续失败走退避）
      log(`inbound 失败: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
    }
  }
  return messages.length;
}

function backoffDelay() {
  backoffMs = backoffMs === 0 ? 2_000 : Math.min(backoffMs * 2, POLL_MAX_BACKOFF_MS);
  return backoffMs;
}

async function mainLoop() {
  for (;;) {
    try {
      const n = await pollOnce();
      if (backoffMs !== 0) log(`驱动恢复（退避复位）`);
      backoffMs = 0;
      await sleep(n > 0 ? 500 : POLL_INTERVAL_MS);
    } catch (error) {
      const wait = backoffDelay();
      log(`驱动拉取失败（${wait}ms 后重试）: ${error?.message ?? error}`);
      await sleep(wait);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

mainLoop().catch((error) => {
  log(`主循环致命退出: ${error?.stack ?? error}`);
  process.exitCode = 1;
});




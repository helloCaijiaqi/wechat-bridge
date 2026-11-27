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
import { loadAppConfig, getAppConfig, onAppConfigChange, isConversationAllowed } from './app-config.mjs';
import { startConsoleServer } from './console.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 配置 ────────────────────────────────────────────────────────────────────
const cfg = loadGatewayConfig({ root: ROOT, logger: (l) => console.log(`[config] ${l}`) });
const DRIVER_URL = process.env.WX_DRIVER_URL ?? 'http://127.0.0.1:8377';
const POLL_INTERVAL_MS = Number(process.env.WX_POLL_INTERVAL_MS ?? 2_000);
const POLL_MAX_BACKOFF_MS = Number(process.env.WX_POLL_MAX_BACKOFF_MS ?? 30_000);
const ACTIONS_PORT = Number(process.env.WX_ACTIONS_PORT ?? 7193);
const CONSOLE_PORT = Number(process.env.WX_CONSOLE_PORT ?? 3200);
const log = (line) => console.log(`[bridge] ${new Date().toISOString()} ${line}`);

// ── 动作面（清单驱动） ───────────────────────────────────────────────────────
const wxActions = createWxActionHandlers({
  driverUrl: DRIVER_URL,
  driverTimeoutMs: 120_000, // 与节流队列对齐：前面排队的消息各占 >=10s
  logger: log,
});
const { manifest, error: manifestError } = loadActionsManifest({ logger: log });
if (!manifest) log(`actions-manifest 未装载（无清单降级为内置分发）: ${manifestError}`);
const actionsHandler = createGatewayActionsHandler({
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
  // qq 同款：返回对象（handleFrame/handle/execute），WS 帧走 handleFrame（内含验签+幂等）。
  onAction: async (envelope, sign) => actionsHandler.handleFrame({ envelope, sign }),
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
        // gateway 反向签名头（crypto.mjs 契约）：x-timestamp / x-nonce / x-gateway-secret
        // （signature 含 v1= 前缀，verify 原生处理）。qq 同款语义。
        const sign = {
          ts: String(req.headers['x-timestamp'] ?? ''),
          nonce: String(req.headers['x-nonce'] ?? ''),
          signature: String(req.headers['x-gateway-secret'] ?? ''),
        };
        Promise.resolve(actionsHandler.handleFrame({ envelope, sign }))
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

// ── 控制台（qq 同款形态：面板可配窗口/白名单/发送限制，热生效）────────────────
loadAppConfig({ logger: (l) => log(l) });
startConsoleServer({ port: CONSOLE_PORT, logger: log });

// ── 驱动拉取循环 ─────────────────────────────────────────────────────────────
let watermark = null; // driver 返回的 watermark 令牌（进程内续传；驱动侧另有持久化）
let backoffMs = 0;

async function driverMessages() {
  // windowSize 每轮传驱动（面板热调即时生效；0 = 关闭窗口采集）
  const windowSize = getAppConfig().windowSize;
  const url = `${DRIVER_URL}/messages?limit=200&windowSize=${windowSize}${watermark ? `&since=${encodeURIComponent(watermark)}` : ''}`;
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

// ── 会话唤醒策略（wx 平台知识）───────────────────────────────────────────────
// gateway 出厂默认 = 潜水（anyMessage:false）——消息会落盘但不触发 turn。
// 微信语义是「私聊全响应」；群消息只有 @ 我才上行（驱动侧过滤），也等同全响应。
// 故每个新会话首条消息上行前，向网关声明本平台的唤醒策略（幂等：进程内去重，
// 模型侧后续 set_wake 调整以模型为准——bridge 只兜底「新会话没人管」的空白）。
const WAKE_DECLARED = new Set();

function ensureWakeConfig(envelope) {
  const sessionKey = `wx:${cfg.adapterId}:${envelope.conversation.kind}:${envelope.conversation.id}`;
  if (WAKE_DECLARED.has(sessionKey)) return;
  WAKE_DECLARED.add(sessionKey);
  client.stateUpdate({
    action: 'set_wake_config',
    sessionKey,
    wakeConfig: {
      mode: 'diving',
      infinite: true,
      triggers: { anyMessage: true, atMention: true, nameMention: true, question: true, poke: false },
    },
    confirmedBy: 'set_wake_config',
    source: 'adapter',
    reason: 'wx 平台出厂策略：私聊/群@全响应（群消息驱动侧只上行 @我 的）',
  }).then((r) => {
    if (!r?.ok) WAKE_DECLARED.delete(sessionKey);
    log(`wake config ${r?.ok ? '已声明' : `声明失败: ${r?.error ?? 'unknown'}`}: ${sessionKey}`);
  }).catch((error) => {
    WAKE_DECLARED.delete(sessionKey); // 失败允许下轮重试
    log(`wake config 声明异常（下轮重试）: ${error?.message ?? error}`);
  });
}

async function pollOnce() {
  const prevWatermark = watermark;
  const data = await driverMessages();
  const messages = Array.isArray(data.messages) ? data.messages : [];
  let transientFailure = false;
  for (const msg of messages) {
    // 白名单过滤（面板可配，热生效）：名单外的会话视为已消费——正常推进水位，
    // 不上行、不重投。
    const kind = msg?.convKind === 'group' ? 'group' : 'private';
    if (!isConversationAllowed(kind, String(msg?.convId ?? ''))) continue;
    const envelope = toInboundEnvelope(msg, { adapterId: cfg.adapterId });
    ensureWakeConfig(envelope);
    const result = await client.inbound(envelope);
    if (result?.ok) {
      log(`inbound ok: ${envelope.conversation.kind}:${envelope.conversation.id} msg=${envelope.message.id} `
        + `turn=${result.turnId ?? '-'} deduped=${Boolean(result.deduped)}`);
    } else if (String(result?.error ?? '').includes('E_SCHEMA')) {
      // 毒丸消息（契约拒绝，重投也不可能成功）：接受水位推进，绝不无限重投。
      log(`inbound 拒收（毒丸，跳过）: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
    } else {
      // 网关拒绝/网络失败：回滚水位到上一轮 token——下轮重新拉取本批消息，
      // 网关按 message.id 幂等（已成功的 deduped=true），瞬时故障不丢消息。
      transientFailure = true;
      log(`inbound 失败（将重投）: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
    }
  }
  watermark = transientFailure ? prevWatermark : (data.watermark ?? watermark);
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




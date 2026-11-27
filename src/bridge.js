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
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadGatewayConfig, gatewayConfigPath } from './core/gateway-config.mjs';
import { createGatewayWatcher } from './gateway/gateway-watch.mjs';
import { createGatewayClient } from './gateway/gateway-client.mjs';
import { createGatewayActionsHandler } from './gateway/gateway-actions.mjs';
import { loadActionsManifest } from './gateway/actions-manifest.mjs';
import { createWxActionHandlers } from './gateway/action-handlers.mjs';
import { toInboundEnvelope } from './chat/sanitize.js';
import { mergeBatchText as batchMergeText } from './chat/batch.js';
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
const log = (() => {
  // 2026-11-28 双写落盘：Hidden 启动无重定向时 stdout 丢失（实测 poll 静默故障
  // 6 小时无人知晓）——console 之外追加写 state/bridge.log。
  const logPath = path.join(ROOT, 'state', 'bridge.log');
  return (line) => {
    console.log(line);
    try { fs.appendFileSync(logPath, `${line}\n`); } catch { /* 日志失败不影响主链 */ }
  };
})();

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
startConsoleServer({
  port: CONSOLE_PORT,
  logger: log,
  gatewayClient: client,   // 会话列表/立即唤醒/初始提示词 经网关 HMAC 客户端代理
  adapterId: cfg.adapterId,
});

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
    // gateway state off 是配置态而非故障：每条消息重试必然再失败，静默跳过
    // 防刷屏（2026-11-28 实测噪音源；实际 error 文本为「gateway state is off」
    // 不带 E_DISABLED 前缀，按文本匹配）；state 开启后下轮自然声明成功。
    const disabled = String(r?.error ?? '').includes('state is off');
    if (!disabled) log(`wake config ${r?.ok ? '已声明' : `声明失败: ${r?.error ?? 'unknown'}`}: ${sessionKey}`);
  }).catch((error) => {
    WAKE_DECLARED.delete(sessionKey); // 失败允许下轮重试
    if (!String(error?.message ?? '').includes('state is off')) {
      log(`wake config 声明异常（下轮重试）: ${error?.message ?? error}`);
    }
  });
}

// ── 连发批次合并（对齐 qq batchWindowMs=8000 语义）───────────────────────────
// 首条消息入 per-会话缓冲并启动 8s 定时；窗口内后续消息并入同一缓冲；到点合并
// 为一条上行（text 多行拼接、window 取最后一条——驱动窗口快照天然含批次前序）。
// 取舍：缓冲在内存，水位照常推进——8s 窗口内进程崩溃可能丢窗口内消息（概率低，
// qq 同款取舍）；上行失败整批重新入缓冲重试，不丢。
const BATCH_WINDOW_MS = Number(process.env.WX_BATCH_WINDOW_MS ?? 8_000);
const batchBuffers = new Map(); // convKey -> { msgs, timer }

/** 批次文本合并（纯函数实现在 chat/batch.js） */
const mergeBatchText = batchMergeText;

function deliverBatch(msgs) {
  const last = msgs[msgs.length - 1];
  const kind = last?.convKind === 'group' ? 'group' : 'private';
  const convKey = `${kind}:${String(last?.convId ?? '')}`;
  const envelope = toInboundEnvelope(last, { adapterId: cfg.adapterId });
  if (msgs.length > 1) {
    envelope.message.text = mergeBatchText(msgs, kind);
    envelope.message.id = String(last?.id ?? envelope.message.id);
  }
  return deliverEnvelope(envelope, `batch(${msgs.length}条)`).then((result) => {
    // 网关拒绝/网络失败：整批 2s 后重试（网关按 message.id 幂等，不丢消息；
    // 毒丸 E_SCHEMA 除外——重投不可能成功）
    if (result?.ok === false && !String(result?.error ?? '').includes('E_SCHEMA')
        && !batchBuffers.has(convKey)) {
      const buf = { msgs, timer: null };
      buf.timer = setTimeout(() => {
        batchBuffers.delete(convKey);
        deliverBatch(buf.msgs).catch((e) => log(`批次重试异常: ${e?.message ?? e}`));
      }, 2_000);
      buf.timer.unref?.();
      batchBuffers.set(convKey, buf);
      log(`批次整批重新入缓冲（2s 后重试）: ${convKey} (${msgs.length}条)`);
    }
  });
}

async function deliverEnvelope(envelope, tag = '') {
  ensureWakeConfig(envelope);
  const result = await client.inbound(envelope);
  if (result?.ok) {
    // window=N 条：窗口链路观测点——持续为无字段说明驱动侧采集失效
    log(`inbound ok${tag ? `[${tag}]` : ''}: ${envelope.conversation.kind}:${envelope.conversation.id} msg=${envelope.message.id} `
      + `window=${Array.isArray(envelope.window) ? `${envelope.window.length}条` : '无'} `
      + `turn=${result.turnId ?? '-'} deduped=${Boolean(result.deduped)}`);
  } else if (String(result?.error ?? '').includes('E_SCHEMA')) {
    // 毒丸消息（契约拒绝，重投也不可能成功）：接受丢失，绝不无限重投。
    log(`inbound 拒收（毒丸，跳过）: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
  } else {
    log(`inbound 失败: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
  }
  return result;
}

// ── owner 管理命令（对齐 qq ownerQQ 硬执行语义，2026-11-28）──────────────────
// owner 的私聊文本命令不经模型、不上行：/reset 重置网关会话镜像，/status 回运行
// 摘要，/help 列命令。水位照常推进（视为已消费）。命令通道独立于白名单——
// fail-closed 下 owner 仍可自救。
function clearBatchBuffer(convKey) {
  const buf = batchBuffers.get(convKey);
  if (buf?.timer) clearTimeout(buf.timer);
  batchBuffers.delete(convKey);
}

async function handleOwnerCommand(msg) {
  const kind = msg?.convKind === 'group' ? 'group' : 'private';
  const convKey = `${kind}:${String(msg?.convId ?? '')}`;
  const sessionKey = `wx:${cfg.adapterId}:${kind}:${String(msg?.convId ?? '')}`;
  const command = String(msg?.text ?? '').trim();
  const reply = (t) => wxActions.driverSend({ conversationId: String(msg?.convId ?? ''), kind, text: t });
  try {
    if (command === '/reset') {
      const r = await client.stateUpdate({ action: 'reset', sessionKey, source: 'console' });
      // stateUpdate 返回 http-client 包装 {ok,status,body}：业务结果在 body
      const body = r?.body ?? r;
      const ok = Boolean(r?.ok) && body?.ok !== false;
      if (ok) {
        WAKE_DECLARED.delete(sessionKey); // 新会话重新声明唤醒策略
        clearBatchBuffer(convKey);        // 丢弃在途批次（内容属旧会话）
      }
      await reply(ok
        ? `✅ 会话已重置（网关镜像已删除；初始提示词预写保留，下次消息重新注入一次）`
        : `❌ 重置失败: ${body?.error?.message ?? r?.error ?? 'unknown'}`);
      return;
    }
    if (command === '/status') {
      let driver = { ok: false };
      try {
        const res = await fetch(`${DRIVER_URL}/health`);
        if (res.ok) driver = await res.json();
      } catch { /* 驱动离线保持默认 */ }
      const c = getAppConfig();
      const lines = [
        `[wx-bridge 运行状态]`,
        `驱动: ${driver.ok ? `在线 (wxLogin=${driver.wxLogin ? 1 : 0}, uia=${driver.uiaReady ? 1 : 0}, 队列=${driver.sendPending ?? 0}, 运行=${driver.uptimeS ?? 0}s)` : '离线'}`,
        `网关: ${cfg.url} (${client.transport?.mode ?? cfg.transport ?? 'auto'})`,
        `暂停: ${c.paused ? '是（上行已暂停）' : '否'}`,
        `窗口: windowSize=${c.windowSize} 单条≤${c.windowMaxChars} 预算≤${c.windowBudgetChars}`,
        `白名单: 私聊${c.allowPrivate.length} 群${c.allowGroup.length} 空名单放行=${c.allowAllWhenEmpty ? '开' : '关（fail-closed）'}`,
        `发送: 单条≤${c.maxTextLength || '不限'} 字, 批次窗口=${BATCH_WINDOW_MS}ms, 在途批次=${batchBuffers.size}`,
      ];
      await reply(lines.join('\n'));
      return;
    }
    if (command === '/help') {
      await reply('[wx-bridge 管理命令]\n/reset 重置当前会话\n/status 运行状态\n/help 本帮助');
      return;
    }
    await reply(`未知命令（${command.split(/\s+/)[0]}）；支持 /reset /status /help`);
  } catch (error) {
    log(`owner 命令执行失败: ${error?.message ?? error}`);
    try { await reply(`❌ 命令执行异常: ${error?.message ?? error}`); } catch { /* 回信失败仅记日志 */ }
  }
}

async function pollOnce() {
  if (getAppConfig().paused === true) return 0; // 面板暂停：跳过拉取，驱动水位不推进
  const prevWatermark = watermark;
  const data = await driverMessages();
  const messages = Array.isArray(data.messages) ? data.messages : [];
  for (const msg of messages) {
    const kind = msg?.convKind === 'group' ? 'group' : 'private';
    // owner 管理命令（白名单判定之前——命令通道独立于白名单；不上行，水位照常推进）
    const ownerWxid = getAppConfig().ownerWxid;
    if (ownerWxid && kind === 'private'
      && String(msg?.senderId ?? '') === ownerWxid
      && String(msg?.text ?? '').startsWith('/')) {
      handleOwnerCommand(msg).catch((e) => log(`owner 命令异常: ${e?.message ?? e}`));
      continue;
    }
    // 白名单过滤（面板可配，热生效）：名单外的会话视为已消费——正常推进水位，
    // 不上行、不重投。
    if (!isConversationAllowed(kind, String(msg?.convId ?? ''))) continue;
    if (BATCH_WINDOW_MS <= 0) {
      // 批次窗口关闭（面板/env 可设 0）：逐条立即上行
      deliverEnvelope(toInboundEnvelope(msg, { adapterId: cfg.adapterId }))
        .catch((e) => log(`inbound 异常: ${e?.message ?? e}`));
      continue;
    }
    const convKey = `${kind}:${String(msg?.convId ?? '')}`;
    const buf = batchBuffers.get(convKey);
    if (buf) {
      buf.msgs.push(msg); // 窗口内并入，定时器不重置（qq 同款语义）
    } else {
      const b = { msgs: [msg], timer: null };
      b.timer = setTimeout(() => {
        batchBuffers.delete(convKey);
        deliverBatch(b.msgs).catch((e) => log(`批次上行异常: ${e?.message ?? e}`));
      }, BATCH_WINDOW_MS);
      b.timer.unref?.();
      batchBuffers.set(convKey, b);
    }
  }
  watermark = data.watermark ?? watermark;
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




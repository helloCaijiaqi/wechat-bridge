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
import { createWakeEngine, defaultWakeConfig } from './chat/wake.js';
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

// ── 唤醒引擎（socialV2 同构移植，2026-11-29）─────────────────────────────────
// 判定权威在桥接侧（qq 同构）：8 触发器判定 + 限频（延后重试不丢弃）+ 沉睡前
// 观察闸门 + sleepUntil 定时唤醒 + wait 登记，全部在 chat/wake.js。gateway
// mailbox 只镜像配置（控制台观察用），不做判定。判定失败的群消息不上行——
// driver 侧 require_at=off（群消息全上行到桥，桥过滤后投递）。
// 快照来源：driver /recent（与消息上行同源的会话窗口）。
async function driverRecent(convId, limit = 20) {
  const url = `${DRIVER_URL}/recent?conversationId=${encodeURIComponent(convId)}&limit=${limit}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return { messages: [] };
    return await res.json();
  } catch {
    return { messages: [] };
  }
}

const wakeEngine = createWakeEngine({
  config: () => getAppConfig(),
  logger: log,
  isAllowed: (kind, convId) => isConversationAllowed(kind, String(convId ?? '')),
  deliverMessage: async (msg, { wakeReason }) => {
    const result = await performDeliver(msg, `wake(${wakeReason})`);
    return result?.ok === false
      ? { ok: false, error: String(result?.error ?? 'unknown') }
      : { ok: true, turnId: result?.turnId };
  },
  // 合成事件（proactive 定时唤醒 / wait 回推）——qq deliverViaGateway 同款信封：
  // kind=event + wake 标记 + snapshot，prompt 由网关 syntheticEventPrompt 合成。
  deliverEvent: async (convKey, { kind, status, reason }) => {
    const sep = convKey.indexOf(':');
    const convKind = sep > 0 ? convKey.slice(0, sep) : 'private';
    const convId = sep > 0 ? convKey.slice(sep + 1) : convKey;
    const recent = await driverRecent(convId, 20);
    const snapshot = (Array.isArray(recent.messages) ? recent.messages : [])
      .filter((m) => String(m?.text ?? '').trim())
      .slice(-20)
      .map((m) => ({
        at: new Date(Number(m.ts) || Date.now()).toTimeString().slice(0, 5),
        sender: String(m.senderName ?? m.senderId ?? '').slice(0, 64),
        text: String(m.text ?? '').slice(0, 2000),
        ...(m.senderId ? { userId: String(m.senderId) } : {}),
      }));
    const envelope = {
      v: 1,
      platform: cfg.platform,
      adapterId: cfg.adapterId,
      traceId: `wake-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      receivedAt: Date.now(),
      conversation: { kind: convKind, id: String(convId) },
      // 合成消息：唤醒是定时/登记产物，没有单一平台消息 id；网关按此 id 幂等。
      message: {
        id: `${kind === 'wait' ? 'wait' : 'wake'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        sender: { id: '0', name: kind === 'wait' ? 'wait-scheduler' : 'wake-scheduler', roles: ['bot'] },
        text: `（${kind === 'wait' ? '等待回推' : status === 'timeout' ? '等待超时唤醒' : '主动唤醒'}：${reason}，正文由网关按快照合成）`,
      },
      kind: 'event',
      wake: { kind, ...(status ? { status } : {}) },
      ...(snapshot.length ? { snapshot } : {}),
    };
    const result = await client.inbound(envelope);
    if (!result?.ok) return { ok: false, error: String(result?.error ?? 'unknown') };
    log(`已投递网关 turn ${result.turnId ?? '?'} (${convKey}) [${kind}${status ? '/' + status : ''}]`);
    return { ok: true, turnId: result.turnId };
  },
  mirror: (convKey, wakeConfig, { source }) => {
    const sep = convKey.indexOf(':');
    const convKind = sep > 0 ? convKey.slice(0, sep) : 'private';
    const convId = sep > 0 ? convKey.slice(sep + 1) : convKey;
    client.stateUpdate({
      action: 'set_wake_config',
      sessionKey: `wx:${cfg.adapterId}:${convKind}:${convId}`,
      wakeConfig,
      confirmedBy: wakeConfig.confirmedBy,
      source: source ?? 'adapter',
    }).then((r) => {
      if (!r?.ok) log(`wakeConfig 镜像失败: ${convKey} ${r?.error ?? 'unknown'}`);
    }).catch((e) => log(`wakeConfig 镜像异常: ${convKey} ${e?.message ?? e}`));
  },
});

// 引擎实例延迟注入动作面（wxActions 创建早于引擎——client 依赖）
wxActions.setWakeEngine(wakeEngine);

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
// 判定权威已迁桥接侧唤醒引擎（chat/wake.js，qq 同构）——这里只把引擎出厂配置
// 镜像到 gateway mailbox（控制台观察用，gateway 不做判定）。出厂 = qq 同款
// 真潜水：diving + atMention/nameMention/question + probability 掷骰；私聊
// 引擎恒触发（evaluateWakeTrigger private 短路）。
const WAKE_DECLARED = new Set();

function ensureWakeConfig(envelope) {
  const sessionKey = `wx:${cfg.adapterId}:${envelope.conversation.kind}:${envelope.conversation.id}`;
  if (WAKE_DECLARED.has(sessionKey)) return;
  WAKE_DECLARED.add(sessionKey);
  client.stateUpdate({
    action: 'set_wake_config',
    sessionKey,
    wakeConfig: defaultWakeConfig(getAppConfig().wake),
    confirmedBy: 'default',
    source: 'adapter',
    reason: 'wx 平台出厂策略（socialV2 同构）：私聊全响应；群按触发器判定（@/名字/关键词/提问/概率）',
  }).then((r) => {
    if (!r?.ok) WAKE_DECLARED.delete(sessionKey);
    // gateway state off 是配置态而非故障：每条消息重试必然再失败，静默跳过
    // 防刷屏（2026-11-28 实测噪音源）；state 开启后下轮自然声明成功。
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
  // 批次媒体聚合（2026-11-29 图片识图事故修复）：toInboundEnvelope(last) 只带
  // 最后一条的 media——图片消息与后续文字落在 8s batch 窗口内合并时，图片的
  // media 清单被整体丢弃（占位符 id 还在合并文本里），模型照 id 调识图直接
  // 「媒体资产不存在」。改为按 id 去重聚合批次内全部条目的 media 再组装信封。
  const lastMedia = Array.isArray(last?.media) ? last.media : [];
  const seen = new Set(lastMedia.map((m) => m?.id).filter(Boolean));
  const agg = [...lastMedia];
  for (const m of msgs.slice(0, -1)) {
    for (const item of (Array.isArray(m?.media) ? m.media : [])) {
      if (item?.id && typeof item.id === 'string' && !seen.has(item.id)) {
        seen.add(item.id);
        agg.push(item);
      }
    }
  }
  const batchMsg = agg.length > lastMedia.length ? { ...last, media: agg } : last;

  // ── 唤醒判定（socialV2 同构，2026-11-29）──────────────────────────────────
  // 判定发生在批次入口（合并后判定一次：窗口内多条消息不重复掷骰/限频计数）。
  // 代表消息：text=合并文本（keywords/question/nameMention 看全文）、atMe=窗口内
  // 任一 @我（合并后单条 atMe 只代表最后一条）、sender 取最后一条。
  // 判定通过 → 引擎异步回调 performDeliver 真正上行；拒绝 → 丢弃（不上行，
  // 驱动水位照常推进——消息仍在窗口快照里，AI 视野不缺失）。
  const candidate = {
    ...batchMsg,
    text: msgs.length > 1 ? mergeBatchText(msgs, kind) : String(last?.text ?? ''),
    atMe: msgs.some((m) => m?.atMe === true),
  };
  const verdict = wakeEngine.offer(candidate);
  if (!verdict.wake && verdict.reason !== 'wait-arrived') {
    log(`唤醒判定不通过（${verdict.reason ?? '无触发器命中'}），丢弃上行: ${convKey} (${msgs.length}条)`);
    return Promise.resolve({ ok: true, filtered: true });
  }
  // 投递只走引擎一路：判定通过 → 引擎 sendWake（限频记账）→ deliverMessage
  // 回调 → performDeliver。这里绝不能再 performDeliver——否则同一批次双投
  //（2026-11-29 实测：atMention 命中时同一 msg id 两条 inbound）。引擎 promise
  // 即投递结果（含限频延后重试语义）；吞错防 unhandled rejection。
  if (msgs.length > 1) batchMsg.text = candidate.text;
  return (verdict.promise ?? Promise.resolve({ ok: true })).catch(() => ({ ok: true }));
}

/** 真正上行（组信封 + inbound + 日志 + 失败重投）。由唤醒引擎判定通过后回调。 */
function performDeliver(batchMsg, tag = '') {
  const kind = batchMsg?.convKind === 'group' ? 'group' : 'private';
  const convKey = `${kind}:${String(batchMsg?.convId ?? '')}`;
  const envelope = toInboundEnvelope(batchMsg, { adapterId: cfg.adapterId });
  // 合并文本（判定层已写进 batchMsg.text）覆盖信封——toInboundEnvelope 只看
  // 原始单条 text，批次合并文本在这里统一生效。
  if (typeof batchMsg?.text === 'string' && batchMsg.text && batchMsg.text !== envelope.message.text) {
    envelope.message.text = batchMsg.text;
    envelope.message.id = String(batchMsg.id ?? envelope.message.id);
  }
  ensureWakeConfig(envelope);
  return client.inbound(envelope).then((result) => {
    if (result?.ok) {
      // window=N 条：窗口链路观测点——持续为无字段说明驱动侧采集失效
      log(`inbound ok${tag ? `[${tag}]` : ''}: ${kind}:${batchMsg?.convId} msg=${envelope.message.id} `
        + `window=${Array.isArray(envelope.window) ? `${envelope.window.length}条` : '无'} `
        + `turn=${result.turnId ?? '-'} deduped=${Boolean(result.deduped)}`);
    } else if (String(result?.error ?? '').includes('E_SCHEMA')) {
      // 毒丸消息（契约拒绝，重投也不可能成功）：接受丢失，绝不无限重投。
      log(`inbound 拒收（毒丸，跳过）: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
    } else {
      log(`inbound 失败: ${envelope.message.id} ${result?.error ?? 'unknown'}`);
    }
    // 网关拒绝/网络失败：整批 2s 后重试（网关按 message.id 幂等，不丢消息；
    // 毒丸 E_SCHEMA 除外——重投不可能成功）
    if (result?.ok === false && !String(result?.error ?? '').includes('E_SCHEMA')
        && !batchBuffers.has(convKey)) {
      const buf = { msgs: [batchMsg], timer: null };
      buf.timer = setTimeout(() => {
        batchBuffers.delete(convKey);
        performDeliver(batchMsg, tag).catch((e) => log(`批次重试异常: ${e?.message ?? e}`));
      }, 2_000);
      buf.timer.unref?.();
      batchBuffers.set(convKey, buf);
      log(`上行失败整批重新入缓冲（2s 后重试）: ${convKey}`);
    }
    return result;
  });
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
      // 批次窗口关闭（面板/env 可设 0）：逐条立即判定 + 上行（判定入口同批次）
      const verdict = wakeEngine.offer(msg);
      if (!verdict.wake && verdict.reason !== 'wait-arrived') {
        log(`唤醒判定不通过（${verdict.reason ?? '无触发器命中'}），丢弃上行: ${kind}:${msg?.convId}`);
        continue;
      }
      performDeliver(msg, 'direct')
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

// 进程兜底（2026-12-05 审计 P1-1，qq bridge.js:8009-8027 同款移植）：
// 主循环自身有 try/catch 退避（mainLoop 内），但 listener 回调、stdout EPIPE 等
// 主循环外异常此前直接杀进程且无人拉起（start.bat 一次性启动）——现在显式
// 落日志，uncaughtException 退出后由 run-bridge-loop.bat 5s 重启循环拉起。
process.on('unhandledRejection', (error) => {
  log(`未处理 Promise 异常: ${error?.stack ?? error}`);
});
process.on('uncaughtException', (error) => {
  try { log(`致命异常（进程即将退出）: ${error?.stack ?? error}`); } catch {}
  process.exit(1);
});

mainLoop().catch((error) => {
  log(`主循环致命退出: ${error?.stack ?? error}`);
  process.exitCode = 1;
});




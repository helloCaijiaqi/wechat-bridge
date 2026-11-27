/**
 * wx 动作 handlers（清单驱动模式）：全部动作统一落到驱动 POST /send。
 *
 * 职责（与 qq 版 action-handlers 的分工差异）：
 *   - qq 版动作五花八门（戳一拍/置wake/历史/成员…）走 OneBot SDK 多端点；
 *   - 微信驱动（P1）只有一条发送通道（UIA/OCR + DB 回读），所以 send_text /
 *     reply / send_message 三动作同管道，仅在语义层区分（reply 的引用由文本
 *     组织；微信 UIA 不支持真引用）。
 *
 * 端到端节流在驱动层（>=10s/条 错峰，wxsend.SendThrottler）——本层不做频控，
 * 驱动 429（rate_limited）原样翻译成 E_PLATFORM 回执。
 */
import { createHttpClient } from '../shared/http-client.mjs';
import { getAppConfig } from '../app-config.mjs';

export function createWxActionHandlers({
  driverUrl = 'http://127.0.0.1:8377',
  driverTimeoutMs = 120_000, // 三动作共用一条节流队列：排在前面的消息各占 >=10s
  logger = () => {},
} = {}) {
  const http = createHttpClient({ baseUrl: driverUrl.replace(/\/+$/, ''), timeoutMs: driverTimeoutMs });

  /** 驱动发送：convId+convKind+text → {ok, messageId?, error?}。 */
  async function driverSend({ conversationId, kind, text }) {
    const convKind = kind === 'group' ? 'group' : 'private';
    // 发送长度限制（面板 maxTextLength，热生效；0 = 不限）
    const maxLen = getAppConfig().maxTextLength;
    const outbound = maxLen > 0 ? String(text).slice(0, maxLen) : String(text);
    const res = await http.post('/send', { convId: conversationId, convKind, text: outbound });
    if (!res.ok) {
      const reason = res.body?.reason || res.error || `HTTP ${res.status}`;
      return { ok: false, error: { code: res.status === 429 ? 'E_RATE_LIMITED' : 'E_PLATFORM', message: String(reason) } };
    }
    const body = res.body ?? {};
    if (body.ok === false) {
      return { ok: false, error: { code: 'E_PLATFORM', message: String(body.reason || 'send failed') } };
    }
    return { ok: true, detail: body };
  }

  /** 驱动只读查询（AI 读取工具的数据源，语义对齐 qq get_recent/get_unread）：
   *  GET /recent|/unread?user=<convId>&limit=N → {ok, messages:[...]}。
   *  只读不推进水位；驱动不可达返回 E_PLATFORM。 */
  async function driverQuery(pathname, { conversationId, limit }) {
    const n = Math.min(Math.max(1, Math.round(Number(limit) || (pathname === '/unread' ? 50 : 20))), 100);
    const res = await http.get(`${pathname}?user=${encodeURIComponent(String(conversationId))}&limit=${n}`, { timeoutMs: 8000 });
    if (!res.ok) {
      const reason = res.body?.error?.message || res.error || `HTTP ${res.status}`;
      return { ok: false, error: { code: 'E_PLATFORM', message: String(reason) } };
    }
    const body = res.body ?? {};
    if (body.ok === false) {
      return { ok: false, error: { code: 'E_PLATFORM', message: String(body.error?.message || body.reason || 'query failed') } };
    }
    return { ok: true, detail: { count: body.count ?? 0, messages: body.messages ?? [], ...(pathname === '/unread' ? { sinceSeq: body.sinceSeq } : {}) } };
  }

  /** gateway-actions 清单模式的 handlers 注册表（send_text/reply 走内置+sendText 回调，
   *  send_message 在这里给同管道实现；get_recent/get_unread 走驱动只读查询）。 */
  const handlers = {
    send_message: async ({ conversationId, kind, payload }) => {
      const text = typeof payload.text === 'string' ? payload.text : '';
      return driverSend({ conversationId, kind, text });
    },
    get_recent: async ({ conversationId, payload }) => driverQuery('/recent', { conversationId, limit: payload?.limit }),
    get_unread: async ({ conversationId, payload }) => driverQuery('/unread', { conversationId, limit: payload?.limit }),
  };

  /** 内置 send_text/reply 的 sendText 回调（gateway-actions options.sendText）。 */
  async function sendText({ conversationId, kind, text }) {
    return driverSend({ conversationId, kind, text });
  }

  /** manifest 可用性总览（/v1/actions/manifest 的 enabled 现算源）。 */
  function enabledOf(entry) {
    return entry?.wired === true && typeof handlers[entry.type] === 'function'
      ? true
      : entry?.wired === true; // send_text/reply 靠内置+sendText，恒可用
  }

  return { handlers, sendText, enabledOf, driverUrl };
}

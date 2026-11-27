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

  /** gateway-actions 清单模式的 handlers 注册表（send_text/reply 走内置+sendText 回调，
   *  send_message 在这里给同管道实现——三动作一线）。 */
  const handlers = {
    send_message: async ({ conversationId, kind, payload }) => {
      const text = typeof payload.text === 'string' ? payload.text : '';
      return driverSend({ conversationId, kind, text });
    },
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

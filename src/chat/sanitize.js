/**
 * 信封净化（P2）：微信 DB 文本 → 网关入站信封的 text 字段清洗。
 *
 * 口径（计划书 §5 P2 单测要求）：
 *   - 控制字符剥离（保留 \n \t）；零宽字符剥离（U+200B/200C/200D/FEFF 等）；
 *   - 群消息 sender 前缀已在驱动层剥离（wxread._map_message），此处不重复；
 *   - UTF-8 字节上限：信封体 MAX_ENVELOPE_BYTES 内留余量，text 超 20000 字节
 *     按字符边界截断并追加截断标记——绝不静默丢消息。
 */

/** 零宽与不可见格式字符（CJK 兼容区除外） */
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;
/** 控制字符（保留 \n=0x0A \t=0x09；含 DEL 与 C1 区） */
const CONTROL_RE = /[\u0000-\u0008\u000B-\u000C\u000E-\u001F\u007F-\u009F]/g;

const MAX_TEXT_BYTES = 20_000;
const TRUNCATION_MARK = '…[截断]';

export function sanitizeText(input, { maxBytes = MAX_TEXT_BYTES } = {}) {
  let text = String(input ?? '')
    .replace(INVISIBLE_RE, '')
    .replace(CONTROL_RE, '');

  // 字节上限截断：按码点回退到边界，绝不切出半个 UTF-8 序列
  const over = Buffer.byteLength(text, 'utf8') - maxBytes;
  if (over > 0) {
    let cut = text.length;
    while (cut > 0 && Buffer.byteLength(text.slice(0, cut), 'utf8') > maxBytes - Buffer.byteLength(TRUNCATION_MARK, 'utf8')) {
      cut -= 1;
    }
    text = text.slice(0, cut) + TRUNCATION_MARK;
  }
  return text;
}

/**
 * 微信消息（driver /messages 条目）→ 网关入站信封（qq-bridge inbound 同形状，
 * platform 概念映射：roomid@chatroom → kind:'group'，wxid → kind:'private'）。
 * 信封形状以网关 contracts.mjs inboundSchema 为准：message.id 全局稳定（幂等键）。
 */
export function toInboundEnvelope(msg, { adapterId } = {}) {
  const text = sanitizeText(msg?.text);
  return {
    platform: 'wx',
    adapterId,
    kind: msg?.convKind === 'group' ? 'group' : 'private',
    conversationId: String(msg?.convId ?? ''),
    message: {
      id: String(msg?.id ?? ''),
      ts: Number(msg?.ts ?? 0),
      senderId: String(msg?.senderId ?? ''),
      senderName: String(msg?.senderName ?? ''),
      text,
      atMe: Boolean(msg?.atMe),
    },
    raw: msg?.raw && typeof msg.raw === 'object' ? msg.raw : undefined,
  };
}

/**
 * 信封净化（P2）：微信 DB 文本 → 网关入站信封的 text 字段清洗。
 *
 * 口径（计划书 §5 P2 单测要求）：
 *   - 控制字符剥离（保留 \n \t）；零宽字符剥离（U+200B/200C/200D/FEFF 等）；
 *   - 群消息 sender 前缀已在驱动层剥离（wxread._map_message），此处不重复；
 *   - UTF-8 字节上限：信封体 MAX_ENVELOPE_BYTES 内留余量，text 超 20000 字节
 *     按字符边界截断并追加截断标记——绝不静默丢消息。
 */
import { getAppConfig } from '../app-config.mjs';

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
 * 微信消息（driver /messages 条目）→ 网关入站信封。
 * 信封形状以网关 contracts.mjs inboundSchema（strictObject）为准：
 *   { v, platform, adapterId, traceId, receivedAt,
 *     conversation: { kind, id }, message: { id, sender: { id, name, roles }, text } }
 * 概念映射：roomid@chatroom → kind:'group'，wxid → kind:'private'。
 * message.id 全局稳定（网关幂等键）。strictObject 下任何契约外字段都会被拒收
 * （真实踩过：自创形状 missing v → E_SCHEMA 整条丢弃），所以这里不做透传扩展。
 */
let inboundTraceSeq = 0;

export function toInboundEnvelope(msg, { adapterId } = {}) {
  const text = sanitizeText(msg?.text);
  const envelope = {
    v: 1,
    platform: 'wx',
    adapterId,
    traceId: `in-${Date.now().toString(36)}-${++inboundTraceSeq}`,
    receivedAt: Date.now(),
    conversation: {
      kind: msg?.convKind === 'group' ? 'group' : 'private',
      id: String(msg?.convId ?? ''),
    },
    message: {
      id: String(msg?.id ?? ''),
      sender: {
        id: String(msg?.senderId ?? ''),
        name: String(msg?.senderName ?? '').slice(0, 64),
        roles: ['member'],
      },
      text,
    },
  };
  // 媒体管道 v3（2026-11-28 对齐 qq）：driver 已把图片解密落盘 memory 共享目录
  // （ma_ 内容寻址），text 里原位嵌 [图片|ma_xxx] 占位符。信封两处带媒体：
  //   message.media —— 旧格式并存（kind/id/fileRef/size，max 16，strictObject
  //                    契约字段名 size；driver 给的 bytes 映射过来）
  //   顶层 media —— 媒体指导清单（hashId→fileRef，max 64）：网关扫描占位符后
  //                    按此登记记忆层（memory-ingest observeInbound），DSH 经
  //                    memory 识别工具看图。任何一项失败仅丢清单项不丢消息。
  const rawMedia = Array.isArray(msg?.media) ? msg.media : [];
  // kind 透传（2026-11-29 语音解析修复）：driver 侧按消息类型生成 image/voice；
  // 旧版此处写死 'image'——语音被当图片登记，memory 图片解析读 .wav 失败
  // → 「解析失败」。2026-11-29 审计修正：未知 kind **丢弃该项**而非回退 image
  // （回退会让未知二进制被当图片解析，复现同款事故）；sticker 对齐 gateway
  // 契约 MEDIA_KINDS（contracts.mjs:47）。
  const MEDIA_KINDS = ['image', 'voice', 'video', 'file', 'sticker'];
  const valid = rawMedia
    .filter((m) => m && typeof m.id === 'string' && /^ma_[0-9a-f]{12}$/.test(m.id)
      && typeof m.fileRef === 'string' && m.fileRef
      && MEDIA_KINDS.includes(m.kind))
    .slice(0, 16);
  if (valid.length > 0) {
    envelope.message.media = valid.map((m) => ({
      kind: m.kind,
      id: m.id,
      fileRef: String(m.fileRef).slice(0, 1024),
      ...(Number.isFinite(Number(m.bytes)) && Number(m.bytes) > 0 ? { size: Number(m.bytes) } : {}),
    }));
    envelope.media = valid.map((m) => ({
      id: m.id,
      kind: m.kind,
      fileRef: String(m.fileRef).slice(0, 1024),
    }));
  }
  // 会话窗口快照（wx 统一窗口模式）：驱动采集的同会话最近 N 条上下文。
  // 字段形状与 gateway inboundSchema.window 契约逐字段对齐（strictObject）；
  // 旧驱动不给 window 时缺省，新旧任意组合不拒收。
  // 参数对齐 qq（2026-11-28）：条数≤100（wakeMessageLimit 口径）、单条截
  // windowMaxChars（qq 快照 2000）、总预算 windowBudgetChars（qq wakeMaxChars
  // 6000）——从最旧往最新累加超预算即停（老消息优先，buildWakeSnapshotV2 同款）。
  if (Array.isArray(msg?.window) && msg.window.length > 0) {
    const cfg = getAppConfig();
    const mapped = msg.window.slice(0, 100).map((w) => ({
      senderName: String(w?.senderName ?? '').slice(0, 64),
      text: String(w?.text ?? '').slice(0, cfg.windowMaxChars),
      ts: Number(w?.ts ?? 0) || 0,
    }));
    // 总预算裁剪：window 时间正序（旧→新），老消息优先保留
    let used = 0;
    let kept = 0;
    for (const w of mapped) {
      const cost = w.senderName.length + w.text.length + 20;
      if (used + cost > cfg.windowBudgetChars) break;
      used += cost;
      kept += 1;
    }
    if (kept > 0) envelope.window = mapped.slice(0, kept);
  }
  return envelope;
}

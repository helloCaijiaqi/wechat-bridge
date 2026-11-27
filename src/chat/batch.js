/**
 * batch.js — 连发批次合并的纯函数部分（bridge batchWindowMs 语义）。
 * 独立模块便于单测（bridge.js import 即启动主循环，不可被测试加载）。
 */

/**
 * 批次文本合并：群聊或多个发言人时每行带 [senderName] 前缀，私聊同人不带。
 * @param {Array<{senderName?: string, text?: string}>} msgs
 * @param {'group'|'private'} kind
 * @returns {string}
 */
export function mergeBatchText(msgs, kind) {
  const senders = new Set(msgs.map((m) => String(m?.senderName ?? '')));
  const prefix = kind === 'group' || senders.size > 1
    ? (n) => `[${n}] `
    : () => '';
  return msgs.map((m) => `${prefix(String(m?.senderName ?? ''))}${String(m?.text ?? '')}`).join('\n');
}

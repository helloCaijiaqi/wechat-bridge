/**
 * wx 动作 handlers（清单驱动模式）：全部动作统一落到驱动 POST /send。
 *
 * 职责（与 qq 版 action-handlers 的分工差异）：
 *   - qq 版动作五花八门（戳一拍/置wake/历史/成员…）走 OneBot SDK 多端点；
 *   - 微信驱动（P1）只有一条发送通道（UIA/OCR + DB 回读），所以 send_text /
 *     reply / send_message 三动作同管道，仅在语义层区分（reply 的引用由文本
 *     组织；微信 UIA 不支持真引用）。
 *   - send_image（2026-11-28）：桥侧完成三源归一（fileRef 白名单 / url 下载 /
 *     base64 落临时文件）→ 驱动 POST /send-image（只收本地路径）；caption 由
 *     驱动队列错峰后作为独立文本发送（微信无「图+文」原子发送）。
 *
 * 端到端节流在驱动层（>=10s/条 错峰，wxsend.SendThrottler）——本层不做频控，
 * 驱动 429（rate_limited）原样翻译成 E_PLATFORM 回执。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHttpClient } from '../shared/http-client.mjs';
import { getAppConfig } from '../app-config.mjs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 对齐 qq socialV2.media.maxBytes
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

export function createWxActionHandlers({
  driverUrl = 'http://127.0.0.1:8377',
  driverTimeoutMs = 120_000, // 全部发送共用一条节流队列：排在前面的消息各占 >=10s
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

  /** 图片三源归一 → 本地临时文件路径（发送失败/成功后由驱动删除）。 */
  function resolveImageSource({ fileRef, url, base64 }) {
    // 白名单根目录校验（qq sendImageV2 同语义：AI 只能发记忆层持有的媒体）——
    // 绝对路径前后缀比较，拒绝穿越（.. 归一化后必在根内才放行）。
    const rawFile = String(fileRef ?? '').trim();
    if (rawFile) {
      let resolved;
      try { resolved = path.resolve(rawFile); } catch { return { error: 'bad fileRef' }; }
      const roots = getAppConfig().mediaFileRoots ?? [];
      const ok = roots.some((root) => {
        const r = path.resolve(root);
        return resolved === r || resolved.startsWith(r + path.sep);
      });
      if (!ok) return { error: `fileRef 越界（不在白名单媒体目录内）: ${resolved}` };
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return { error: 'fileRef 不存在' };
      if (!IMG_EXT_RE.test(resolved)) return { error: 'fileRef 非图片扩展名（png/jpg/jpeg/gif/webp/bmp）' };
      return { imagePath: resolved, cleanup: false }; // memory 层唯一份，绝不能删
    }
    const rawUrl = String(url ?? '').trim();
    if (rawUrl) {
      if (!/^https:\/\//i.test(rawUrl)) return { error: 'url 仅支持 https' };
      return { needsDownload: rawUrl };
    }
    const rawB64 = String(base64 ?? '').trim();
    if (rawB64) {
      const buf = Buffer.from(rawB64.replace(/^base64:\/\//, ''), 'base64');
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) return { error: `base64 无效或超过 ${MAX_IMAGE_BYTES} 字节` };
      return { buffer: buf };
    }
    return { error: 'fileRef/url/base64 至少提供一项' };
  }

  /** 下载 https 图片（20s 超时）→ Buffer。 */
  async function downloadImage(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return { error: `下载失败: HTTP ${res.status}` };
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) return { error: `下载内容无效或超过 ${MAX_IMAGE_BYTES} 字节` };
      return { buffer: buf };
    } catch (e) {
      return { error: `下载失败: ${e?.message ?? e}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 驱动图片发送：image 本地路径 → POST /send-image。 */
  async function driverSendImage({ conversationId, kind, imagePath }) {
    const convKind = kind === 'group' ? 'group' : 'private';
    const res = await http.post('/send-image', { convId: conversationId, convKind, image: imagePath });
    if (!res.ok) {
      const reason = res.body?.reason || res.error || `HTTP ${res.status}`;
      return { ok: false, error: { code: res.status === 429 ? 'E_RATE_LIMITED' : 'E_PLATFORM', message: String(reason) } };
    }
    const body = res.body ?? {};
    if (body.ok === false) {
      return { ok: false, error: { code: 'E_PLATFORM', message: String(body.reason || 'send_image failed') } };
    }
    return { ok: true, detail: body };
  }

  /** 驱动语音发送：voice 本地路径 → POST /send-voice。wav 是 memory 资产
   *  唯一份（白名单内直引，驱动不删文件）。VB-Cable 未装时驱动显式失败。 */
  async function driverSendVoice({ conversationId, kind, voicePath }) {
    const convKind = kind === 'group' ? 'group' : 'private';
    const res = await http.post('/send-voice', { convId: conversationId, convKind, voice: voicePath });
    if (!res.ok) {
      const reason = res.body?.reason || res.error || `HTTP ${res.status}`;
      return { ok: false, error: { code: res.status === 429 ? 'E_RATE_LIMITED' : 'E_PLATFORM', message: String(reason) } };
    }
    const body = res.body ?? {};
    if (body.ok === false) {
      return { ok: false, error: { code: 'E_PLATFORM', message: String(body.reason || 'send_voice failed') } };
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
    send_image: async ({ conversationId, kind, payload }) => {
      const src = resolveImageSource(payload ?? {});
      let imagePath;
      let tmpPath = null;
      try {
        if (src.error) return { ok: false, error: { code: 'E_BAD_REQUEST', message: src.error } };
        if (src.imagePath) {
          imagePath = src.imagePath;
        } else {
          let buf = src.buffer;
          if (!buf && src.needsDownload) {
            const dl = await downloadImage(src.needsDownload);
            if (dl.error) return { ok: false, error: { code: 'E_BAD_REQUEST', message: dl.error } };
            buf = dl.buffer;
          }
          // base64/url 来源落临时文件（driver 只收本地路径）；成功即被驱动删除
          const head = buf.subarray(0, 4).toString('latin1');
          const ext = head.startsWith('\xff\xd8\xff') ? '.jpg'
            : head.startsWith('\x89PNG') ? '.png'
              : head.startsWith('GIF8') ? '.gif' : '.bin';
          tmpPath = path.join(os.tmpdir(), `wx-send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
          fs.writeFileSync(tmpPath, buf);
          imagePath = tmpPath;
        }
        const r = await driverSendImage({ conversationId, kind, imagePath });
        // caption 独立文本（无原子发送）：图发成功才跟——失败不回滚已发出的图
        if (r.ok && payload?.caption && String(payload.caption).trim()) {
          await driverSend({ conversationId, kind, text: String(payload.caption).trim() });
        }
        return r;
      } finally {
        // 临时文件兜底清理（驱动已删则跳过；失败留待 OS 临时目录自清）
        if (tmpPath) {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* 非致命 */ }
        }
      }
    },
    send_voice: async ({ conversationId, kind, payload }) => {
      // gateway convertSend voice 分支只投本地绝对路径（memory 合成产物）；
      // 白名单校验同 send_image fileRef（AI 只能发记忆层持有的媒体）。
      const raw = String(payload?.voice ?? payload?.fileRef ?? '').trim();
      if (!raw) return { ok: false, error: { code: 'E_BAD_REQUEST', message: 'voice 路径必填' } };
      let resolved;
      try { resolved = path.resolve(raw); } catch { return { ok: false, error: { code: 'E_BAD_REQUEST', message: 'bad voice path' } }; }
      const roots = getAppConfig().mediaFileRoots ?? [];
      const inRoot = roots.some((root) => {
        const r = path.resolve(root);
        return resolved === r || resolved.startsWith(r + path.sep);
      });
      if (!inRoot) return { ok: false, error: { code: 'E_BAD_REQUEST', message: `voice 越界（不在白名单媒体目录内）: ${resolved}` } };
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return { ok: false, error: { code: 'E_BAD_REQUEST', message: 'voice 文件不存在' } };
      if (!/\.wav$/i.test(resolved)) return { ok: false, error: { code: 'E_BAD_REQUEST', message: 'voice 仅支持 wav（memory 语音合成产物）' } };
      return driverSendVoice({ conversationId, kind, voicePath: resolved });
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

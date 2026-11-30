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
import { getAppConfig, isConversationAllowed } from '../app-config.mjs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 对齐 qq socialV2.media.maxBytes
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

export function createWxActionHandlers({
  driverUrl = 'http://127.0.0.1:8377',
  driverTimeoutMs = 120_000, // 全部发送共用一条节流队列：排在前面的消息各占 >=10s
  logger = () => {},
} = {}) {
  // 唤醒引擎（2026-11-29 socialV2 同构）：set_wake/wait 动作本体在 chat/wake.js。
  // bridge.js 的引擎实例依赖 client 等后置装配，经 setWakeEngine 延迟注入；
  // 未注入期间两动作 handler 存在但返回 E_UNAVAILABLE，enabledOf 也判缺席
  //（「宁可缺工具，不暴露半套目录」）。
  let wakeEngine = null;
  const http = createHttpClient({ baseUrl: driverUrl.replace(/\/+$/, ''), timeoutMs: driverTimeoutMs });

  /**
   * 发送侧白名单二闸（2026-11-29 对齐 qq 桥接白名单语义）：入站闸（bridge poll
   * 352 行 isConversationAllowed）只拦「消息进来」，这里拦「消息出去」——AI 对
   * 任意 conversationId 的发送动作都必须目标会话在 allow/deny 名单内（deny 优先，
   * 空 allow 按 allowAllWhenEmpty）。qq 同款口径：「目标必须在白名单内，否则拒绝」。
   * GATEWAY_CONVERSATIONS 路由闸已退役，桥接闸是唯一白名单事实源。
   */
  function assertSendAllowed(kind, conversationId) {
    const convKind = kind === 'group' ? 'group' : 'private';
    if (isConversationAllowed(convKind, String(conversationId ?? ''))) return null;
    return {
      ok: false,
      error: {
        code: 'E_FORBIDDEN',
        // 2026-11-30 文案补引导：模型会拿群名当 convId 硬拼（"group:机器人测试"）——
        // 提示它 convId 必须来自 list_contacts 返回值。
        message: `目标会话不在白名单内：${convKind}:${conversationId}`
          + '（conversationId 必须是 chat_wx_list_contacts 返回的会话 id——群 id 形如 xxx@chatroom、私聊是 wxid，不是显示名）',
      },
    };
  }

  /**
   * 跨会话传话的发起者校验（2026-11-30，owner 私聊闸）：用户语义——跨会话
   * 发送/目标列表是 owner（管理员）的最高权限工具，且**只在 owner 的私聊里
   * 响应**，群里一律不做。owner 取 config.ownerWxid，未配置回退私聊白名单
   * 第一个。私聊会话 id 就是发起者本人——精确比对，无近似（2026-11-29 的
   * 「最近发言者」近似校验随之退役）。
   * @param {string} fromKey 发起会话 key（`private:wxid` / `group:xxx@chatroom`）
   * @returns {Promise<{ok: null | {ok:false,error:object}}>}
   */
  async function assertCrossFromOwner(fromKey) {
    const cfg = getAppConfig();
    // 用 || 而非 ??：app-config normalize 把未配置的 ownerWxid 归一成 ''（空串
    // 不触发 ?? 回退），导致 allowPrivate[0] 回退永不生效（2026-11-30 实测翻车）。
    const owner = String(cfg.ownerWxid || (Array.isArray(cfg.allowPrivate) ? cfg.allowPrivate[0] : '') || '').trim();
    const deny = (msg) => ({
      ok: false,
      error: { code: 'E_FORBIDDEN', message: msg },
    });
    if (!owner) return deny('未配置 ownerWxid，跨会话传话不可用');
    return String(fromKey ?? '').trim() === `private:${owner}`
      ? null
      : deny('跨会话传话只在管理员（owner）的私聊里可用');
  }

  /**
   * 显示名兜底解析（2026-11-30）：模型反复拿群名/昵称当 conversationId 硬拼
   * （"group:机器人测试群"）——网关 wx 侧已放行（KEY_SHAPE 形状置 null），教学
   * 与解析都在桥侧完成：id 不符合平台形状时调 driver /contacts 检索（双向
   * 包含匹配），唯一命中替换为真实 convId；多命中报候选列表；零命中/解析失败
   * 原样放行（交回白名单闸给引导性报错）。白名单闸仍是最终裁决。
   */
  async function resolveConvId(kind, conversationId) {
    const id = String(conversationId ?? '').trim();
    const shaped = kind === 'group'
      ? id.endsWith('@chatroom')
      : /^[A-Za-z0-9_@.\-]+$/.test(id);
    if (!id || shaped) return { id };
    try {
      const res = await http.get(`/contacts?q=${encodeURIComponent(id)}`, { timeoutMs: 15000 });
      const body = res.body ?? {};
      if (!res.ok || body.ok === false) return { id };
      const items = (body.items ?? []).filter((it) => (it.kind === 'group' ? 'group' : 'private') === kind);
      if (items.length === 1) {
        logger(`显示名兜底解析: "${id}" -> ${items[0].convId}`);
        return { id: String(items[0].convId), resolved: true };
      }
      if (items.length > 1) {
        return {
          error: {
            code: 'E_SCHEMA',
            message: `目标「${id}」匹配到 ${items.length} 个会话，请用完整会话 id 指定：`
              + items.slice(0, 5).map((it) => `${it.displayName}（${it.convId}）`).join('、'),
          },
        };
      }
    } catch {
      // driver 不可达：不拦发送，交回白名单闸（真实 convId 仍能正常走通）。
    }
    return { id };
  }

  /** 驱动发送：convId+convKind+text → {ok, messageId?, error?}。 */
  async function driverSend({ conversationId, kind, text }) {
    const rid = await resolveConvId(kind === 'group' ? 'group' : 'private', conversationId);
    if (rid.error) return { ok: false, error: rid.error };
    conversationId = rid.id;
    const blocked = assertSendAllowed(kind, conversationId);
    if (blocked) {
      logger(`发送被白名单二闸拦截: ${kind}:${conversationId}`);
      return blocked;
    }
    const convKind = kind === 'group' ? 'group' : 'private';
    // 发送长度限制（面板 maxTextLength，热生效；0 = 不限）
    const maxLen = getAppConfig().maxTextLength;
    const outbound = maxLen > 0 ? String(text).slice(0, maxLen) : String(text);
    const res = await http.post('/send', { convId: conversationId, convKind, text: outbound });
    if (!res.ok) {
      const reason = res.body?.reason || res.error || `HTTP ${res.status}`;
      // 发送队列满（429/rate_limited）：可重试语义——retryAfterMs（队列清空
      // 预估）转秒写进 message，AI 据此稍后重试一次而非直接放弃（2026-11-29）。
      const retryMs = Number(res.body?.retryAfterMs);
      const retryHint = res.status === 429 && Number.isFinite(retryMs) && retryMs > 0
        ? `${String(reason)}；发送队列满，约 ${Math.ceil(retryMs / 1000)} 秒后可重试一次`
        : String(reason);
      return { ok: false, error: { code: res.status === 429 ? 'E_RATE_LIMITED' : 'E_PLATFORM', message: retryHint } };
    }
    const body = res.body ?? {};
    if (body.ok === false) {
      return { ok: false, error: { code: 'E_PLATFORM', message: String(body.reason || 'send failed') } };
    }
    return { ok: true, ...(body.messageId ? { messageId: String(body.messageId) } : {}), data: body };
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
    const rid = await resolveConvId(kind === 'group' ? 'group' : 'private', conversationId);
    if (rid.error) return { ok: false, error: rid.error };
    conversationId = rid.id;
    const blocked = assertSendAllowed(kind, conversationId);
    if (blocked) return blocked;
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
    return { ok: true, ...(body.messageId ? { messageId: String(body.messageId) } : {}), data: body };
  }

  /** 驱动语音发送：voice 本地路径 → POST /send-voice。wav 是 memory 资产
   *  唯一份（白名单内直引，驱动不删文件）。VB-Cable 未装时驱动显式失败。 */
  async function driverSendVoice({ conversationId, kind, voicePath }) {
    const rid = await resolveConvId(kind === 'group' ? 'group' : 'private', conversationId);
    if (rid.error) return { ok: false, error: rid.error };
    conversationId = rid.id;
    const blocked = assertSendAllowed(kind, conversationId);
    if (blocked) return blocked;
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
    // 数据键协议纪律（2026-11-30）：业务数据必须装 `data`——回执组装（gateway-actions）
    // 只搬 result.data，自造键（曾用 `detail`）会被静默丢弃，AI 拿到的 toolResult.data
    // 恒为 null。messageId 提顶层供 platformMessageId 生成。
    return { ok: true, ...(body.messageId ? { messageId: String(body.messageId) } : {}), data: body };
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
    return { ok: true, data: { count: body.count ?? 0, messages: body.messages ?? [], ...(pathname === '/unread' ? { sinceSeq: body.sinceSeq } : {}) } };
  }

  /** bot 自身 wxid（mine 过滤用；driver /health 现拉，缓存 5 分钟）。 */
  let botWxidCache = { value: '', at: 0 };
  async function botWxid() {
    if (botWxidCache.value && Date.now() - botWxidCache.at < 300_000) return botWxidCache.value;
    try {
      const res = await http.get('/health', { timeoutMs: 6000 });
      const id = String(res.body?.botWxid ?? '');
      if (id) botWxidCache = { value: id, at: Date.now() };
      return id;
    } catch {
      return botWxidCache.value;
    }
  }

  /** gateway-actions 清单模式的 handlers 注册表（send_text/reply 走内置+sendText 回调，
   *  send_message 在这里给同管道实现；get_recent/get_unread 走驱动只读查询）。 */
  const handlers = {
    send_message: async ({ conversationId, kind, payload }) => {
      // 跨会话传话 owner 闸：payload.fromKey 是发起会话（网关跨会话 key 投递
      // 时附带）——发起者必须是 owner。会话内普通发送无 fromKey，不受影响。
      if (payload.fromKey) {
        const deny = await assertCrossFromOwner(payload.fromKey);
        if (deny) {
          logger(`跨会话发送被 owner 闸拦截: ${payload.fromKey} → ${kind}:${conversationId}`);
          return deny;
        }
      }
      const text = typeof payload.text === 'string' ? payload.text : '';
      return driverSend({ conversationId, kind, text });
    },
    get_recent: async ({ conversationId, payload }) => {
      // mine=true = 只看自己的发言（get_my_recent 并入：限频丢弃后确认是否已回话、
      // 接续自己先前话题）。实现：深拉 2 倍再过滤（bot wxid 来自 driver /health）。
      const limit = Math.min(Math.max(1, Math.round(Number(payload?.limit) || 20)), 100);
      if (payload?.mine === true) {
        const deep = await driverQuery('/recent', { conversationId, limit: Math.min(100, limit * 3) });
        if (!deep.ok) return deep;
        const me = await botWxid();
        const mine = deep.data.messages.filter((m) => String(m?.senderId ?? '') === me).slice(-limit);
        return { ok: true, data: { count: mine.length, messages: mine, mine: true } };
      }
      return driverQuery('/recent', { conversationId, limit });
    },
    get_unread: async ({ conversationId, payload }) => driverQuery('/unread', { conversationId, limit: payload?.limit }),
    // 跨会话目标解析（2026-11-29 对齐 qq list_groups/list_friends 语义）：driver
    // /contacts 检索（群名/昵称→convId）+ 桥侧白名单标记。发送场景 AI 必须持有
    // convId 才能拼 key——与 /members 的名单裁剪口径不同，这里返回会话标识。
    list_contacts: async ({ payload }) => {
      const q = String(payload?.q ?? '').trim();
      // owner 闸（2026-11-29）：目标列表与发送同权限——只有 owner 能解析
      // 跨会话目标。payload.fromKey 由网关跨会话/list 类动作注入发起会话。
      if (payload.fromKey) {
        const deny = await assertCrossFromOwner(payload.fromKey);
        if (deny) return deny;
      }
      try {
        const res = await http.get(`/contacts?q=${encodeURIComponent(q)}`, { timeoutMs: 15000 });
        const body = res.body ?? {};
        if (!res.ok || body.ok === false) {
          return { ok: false, error: { code: 'E_PLATFORM', message: String(body.error?.message || `HTTP ${res.status}`) } };
        }
        const items = (body.items ?? []).map((it) => ({
          kind: it.kind === 'group' ? 'group' : 'private',
          convId: String(it.convId ?? ''),
          displayName: String(it.displayName ?? ''),
          allowed: isConversationAllowed(it.kind === 'group' ? 'group' : 'private', String(it.convId ?? '')),
          key: `${it.kind === 'group' ? 'group' : 'private'}:${it.convId}`,
        }));
        return { ok: true, data: { q, count: items.length, items } };
      } catch (error) {
        return { ok: false, error: { code: 'E_PLATFORM', message: String(error?.message ?? error) } };
      }
    },
    // 群成员列表（2026-11-29 对齐 qq get_group_members）：driver /members 只读，
    // wxid 已在 driver 侧裁剪（displayName/isOwner/isBot）。
    // 错误码纪律（2026-11-30）：参数类失败一律 E_SCHEMA——错误码会原样进
    // toolResult 回传 DSH，其枚举（见 agent-gateway contracts.mjs ERROR_CODES）
    // 里没有 E_BAD_REQUEST，自造码会导致 toolResult 校验 400、模型拿到误导性
    // 的 E_DSH_DOWN（11-25 media-send 同款教训）。
    get_group_members: async ({ conversationId }) => {
      const convId = String(conversationId ?? '');
      if (!convId.endsWith('@chatroom')) {
        return { ok: false, error: { code: 'E_SCHEMA', message: '仅群聊支持成员列表（convId 需为 xxx@chatroom）' } };
      }
      try {
        const res = await http.get(`/members?user=${encodeURIComponent(convId)}`, { timeoutMs: 15000 });
        const body = res.body ?? {};
        if (!res.ok || body.ok === false) {
          return { ok: false, error: { code: 'E_PLATFORM', message: String(body.error?.message || body.reason || `HTTP ${res.status}`) } };
        }
        return { ok: true, data: { count: body.count ?? 0, members: body.members ?? [] } };
      } catch (error) {
        return { ok: false, error: { code: 'E_PLATFORM', message: String(error?.message ?? error) } };
      }
    },
    // 唤醒状态查询（2026-11-29 socialV2 同构，对齐 qq social_state）：AI 自主管理
    // 醒睡的配套——当前模式/触发器/限频余量/下一次唤醒/观察进度，set_wake 前查。
    social_state: async ({ conversationId, kind }) => {
      if (!wakeEngine) {
        return { ok: false, error: { code: 'E_UNAVAILABLE', message: '唤醒引擎未装配' } };
      }
      const convKey = `${kind === 'group' ? 'group' : 'private'}:${String(conversationId ?? '')}`;
      const snap = wakeEngine.snapshot(convKey);
      if (!snap.exists) {
        // 会话尚无唤醒记录（首条消息前查询）——返回出厂语义而不是报错
        return { ok: true, data: { exists: false, hint: '该会话还没有唤醒记录；首条消息上行时会以出厂策略（潜水+@/名字/提问触发）初始化。' } };
      }
      const nowMs = Date.now();
      const wc = snap.wakeConfig ?? {};
      return {
        ok: true,
        data: {
          exists: true,
          mode: wc.mode,
          infinite: wc.infinite,
          sleepUntil: wc.sleepUntil,
          triggers: wc.triggers,
          wakeCount: wc.wakeCount ?? 0,
          wakesLastHour: snap.wakeTimesRecent ?? 0,
          lastIncomingAt: snap.lastIncomingAt,
          minutesSinceLastIncoming: snap.lastIncomingAt ? Math.round((nowMs - snap.lastIncomingAt) / 60000) : null,
          preSleepWaitObserved: Boolean(snap.preSleepWaitSatisfiedAt || snap.preSleepWaitObservedAt),
          pendingWaits: snap.waitRegs ?? [],
          hint: 'diving+infinite=常驻潜水（按触发器唤醒）；active=全响应。set_wake 修改前可先看这里确认当前状态。',
        },
      };
    },
    send_image: async ({ conversationId, kind, payload }) => {
      const src = resolveImageSource(payload ?? {});
      let imagePath;
      let tmpPath = null;
      try {
        if (src.error) return { ok: false, error: { code: 'E_SCHEMA', message: src.error } };
        if (src.imagePath) {
          imagePath = src.imagePath;
        } else {
          let buf = src.buffer;
          if (!buf && src.needsDownload) {
            const dl = await downloadImage(src.needsDownload);
            if (dl.error) return { ok: false, error: { code: 'E_SCHEMA', message: dl.error } };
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
      if (!raw) return { ok: false, error: { code: 'E_SCHEMA', message: 'voice 路径必填' } };
      let resolved;
      try { resolved = path.resolve(raw); } catch { return { ok: false, error: { code: 'E_SCHEMA', message: 'bad voice path' } }; }
      const roots = getAppConfig().mediaFileRoots ?? [];
      const inRoot = roots.some((root) => {
        const r = path.resolve(root);
        return resolved === r || resolved.startsWith(r + path.sep);
      });
      if (!inRoot) return { ok: false, error: { code: 'E_SCHEMA', message: `voice 越界（不在白名单媒体目录内）: ${resolved}` } };
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return { ok: false, error: { code: 'E_SCHEMA', message: 'voice 文件不存在' } };
      if (!/\.wav$/i.test(resolved)) return { ok: false, error: { code: 'E_SCHEMA', message: 'voice 仅支持 wav（memory 语音合成产物）' } };
      return driverSendVoice({ conversationId, kind, voicePath: resolved });
    },
    // ── 唤醒控制（socialV2 同构，2026-11-29）────────────────────────────────
    // 本体在 chat/wake.js（判定权威在桥接侧，qq 同构）。set_wake 由 AI 自主
    // 潜水/唤醒/调触发器（sensitive：GATEWAY_TOOL_SENSITIVE=on 放行）；wait
    // 是沉睡前观察窗口（新消息回推 / 超时通知 + 观察标记）。
    set_wake: async ({ conversationId, kind, payload }) => {
      if (!wakeEngine) return { ok: false, error: { code: 'E_UNAVAILABLE', message: '唤醒引擎未装配' } };
      const convKey = `${kind === 'group' ? 'group' : 'private'}:${String(conversationId ?? '')}`;
      return wakeEngine.setWake(convKey, payload?.config ?? {}, { source: 'model' });
    },
    wait: async ({ conversationId, kind, payload }) => {
      if (!wakeEngine) return { ok: false, error: { code: 'E_UNAVAILABLE', message: '唤醒引擎未装配' } };
      const convKey = `${kind === 'group' ? 'group' : 'private'}:${String(conversationId ?? '')}`;
      return wakeEngine.registerWait(convKey, {
        timeoutMs: Number(payload?.timeoutMs) || 300_000,
        purpose: payload?.purpose === 'reply' ? 'reply' : 'messages',
      });
    },
  };

  /** 唤醒引擎延迟注入（bridge.js 创建实例后调用；dispose 场景传 null 摘除）。 */
  function setWakeEngine(engine) {
    wakeEngine = engine;
  }

  /** 内置 send_text/reply 的 sendText 回调（gateway-actions options.sendText）。
   *  跨会话 key 投递（2026-11-29 owner 闸）：payload.fromKey 在此校验——内置
   *  send_text/reply 分发不经过 handlers.send_message。 */
  async function sendText({ conversationId, kind, text, payload }) {
    if (payload?.fromKey) {
      const deny = await assertCrossFromOwner(payload.fromKey);
      if (deny) return deny;
    }
    return driverSend({ conversationId, kind, text });
  }

  /** manifest 可用性总览（/v1/actions/manifest 的 enabled 现算源）。 */
  function enabledOf(entry) {
    if (entry?.wired !== true) return false;
    if (typeof handlers[entry.type] === 'function') return true;
    // send_text/reply：内置分发（options.sendText 回调），恒可用。
    // 其余动作必须有 handler——set_wake/wait 依赖唤醒引擎注入，
    // 未注入 = 清单 enabled 缺席（「宁可缺工具，不暴露半套目录」）。
    if (entry.type === 'send_text' || entry.type === 'reply') return true;
    if (entry.type === 'set_wake' || entry.type === 'wait') return wakeEngine != null;
    return false;
  }

  return { handlers, sendText, enabledOf, driverUrl, setWakeEngine };
}

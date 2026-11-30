/**
 * wx 唤醒引擎（socialV2 同构移植，2026-11-29）。
 *
 * 移植自 qq-bridge（bridge.js）的三个核心件，判定权威在桥接侧（qq 同构——
 * gateway mailbox 只是配置镜像，不做判定）：
 *   1. evaluateWakeTriggerV2（bridge.js:6855）→ evaluateWakeTrigger：
 *      8 触发器固定优先级 anyMessage → atMention → nameMention → keywords
 *      （短英文词边界）→ question → speakerIds → probability 掷骰；
 *   2. sendWakePromptV2（bridge.js:7076）→ 限频（1/分、12/时，超限**延后重试
 *      不丢弃**，每次最多等 60s）+ 唤醒记账（投递失败回滚 wakeTimes）；
 *   3. preSleepWaitBlockedV2（bridge.js:5573）→ 沉睡前观察闸门：显式结束语
 *      豁免 / 已安静满窗放行 / 已观察放行，防 AI 聊两句就潜水。
 *
 * wx 架构适配（与 qq 的已知差异，如实标注）：
 *   - busy 防重入不做：qq 的 isConversationBusyV2 依赖本地串行投递队列；wx 的
 *     turn 由 gateway inbound 直接触发，gateway prompt-queue 已保证每会话串行
 *     （排队中任务被后到替换=天然合批），桥接侧不再重复暂存。
 *   - poke 触发不适用（微信无戳一戳协议动作，配置保留但恒 false）。
 *   - nameMention 匹配的 bot 名来自 config.wake.botNames（微信协议拿不到
 *     self_id 对应的昵称列表，@场景由 driver 的 atMe 字段覆盖）。
 *
 * 状态全部内存态（进程重启 = 回到出厂全响应/潜水配置 + 重新声明），与 qq 的
 * saveSocialV2State 落盘语义不同——wx 无 socialV2.json，重启后模型可重新
 * set_wake（配置即真相，gateway 镜像仍可用于控制台观察）。
 */

/** 与 mailbox.defaultWakeConfig / qq defaultWakeConfigV2 同形的出厂配置。 */
export function defaultWakeConfig(wakeCfg = {}) {
  const recommendedKeywords = Array.isArray(wakeCfg.recommendedKeywords)
    ? wakeCfg.recommendedKeywords.map(String)
    : [];
  return {
    mode: 'diving',
    infinite: true,
    sleepUntil: null,
    batchWindowMs: 8000,
    triggers: {
      atMention: wakeCfg.recommendedAtMention !== false,
      nameMention: wakeCfg.recommendedNameMention !== false,
      speakerIds: [],
      keywords: recommendedKeywords,
      question: wakeCfg.recommendedQuestion !== false,
      poke: false, // 微信无戳一戳
      anyMessage: false,
      probability: Math.min(1, Math.max(0, Number(wakeCfg.recommendedProbability) || 0.05)),
    },
    lastWakeAt: 0,
    wakeCount: 0,
    noActionCount: 0,
    confirmedAt: 0,
    confirmedBy: 'default',
  };
}

/** 短英文/数字关键词词边界匹配（qq bridge.js:6875 同款，防 ADS/BDSM 误触发）。 */
function keywordHit(keywords, lower) {
  for (const kw of keywords) {
    const kwStr = String(kw ?? '').toLowerCase();
    if (!kwStr) continue;
    if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
      if (new RegExp(`\\b${kwStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) return `keyword:${kw}`;
    } else if (lower.includes(kwStr)) {
      return `keyword:${kw}`;
    }
  }
  return null;
}

/** question 判定（qq isDirectedAtAi 同款正则族；词表可经 config 扩展）。 */
export function isDirectedAtAi(text, aiMentionWords = []) {
  const lower = String(text ?? '').toLowerCase();
  const words = aiMentionWords.length
    ? aiMentionWords
    : ['deepseek', 'claude', 'chatgpt', 'gpt', '小鲸鱼', '鲸鱼', 'd指导', 'd老师', 'd师傅', '深度求索', 'ai', '人工智障', '机器人', '模型', '大肥鱼', '肥鱼bot'];
  const aiMention = words.some((w) => {
    const s = String(w).toLowerCase();
    return /^[a-z0-9]{1,4}$/.test(s) ? new RegExp(`\\b${s}\\b`, 'i').test(lower) : lower.includes(s);
  });
  const challenge = /强|弱|行不行|能不能|会不会|是不是|水平|垃圾|废物|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
  const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
  if (aiMention && (question || challenge)) return true;
  if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
  if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
  if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
  if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
  return false;
}

/**
 * 触发判定（qq evaluateWakeTriggerV2 同构：固定优先级，返回触发原因字符串或 null）。
 * @param {object} p
 * @param {object} p.wakeConfig - 引擎持有的会话唤醒配置。
 * @param {string} p.kind - 'group' | 'private'（私聊恒触发）。
 * @param {object} p.msg - driver 产物：{ text, atMe, senderId, senderName }。
 * @param {string[]} p.botNames - nameMention 匹配名（config.wake.botNames）。
 * @param {string[]} [p.aiMentionWords] - question 判定的 AI 指称词表。
 */
export function evaluateWakeTrigger({ wakeConfig, kind, msg, botNames = [], aiMentionWords = [] }) {
  if (kind === 'private') return 'private';
  const tr = wakeConfig?.triggers ?? {};
  if (tr.anyMessage) return 'anyMessage';
  if (tr.atMention && msg?.atMe === true) return 'atMention';
  if (tr.nameMention && Array.isArray(botNames) && botNames.length) {
    // 只匹配当前消息自己的文字（与 qq 同理：引用旧消息提到名字不算）。
    const lower = String(msg?.text ?? '').toLowerCase();
    for (const name of botNames) {
      const n = String(name ?? '').toLowerCase();
      if (!n) continue;
      if (lower.includes('@' + n) || lower.includes(n)) return 'nameMention';
    }
  }
  if (Array.isArray(tr.keywords) && tr.keywords.length) {
    const hit = keywordHit(tr.keywords, String(msg?.text ?? '').toLowerCase());
    if (hit) return hit;
  }
  if (tr.question && isDirectedAtAi(msg?.text, aiMentionWords)) return 'question';
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
    const senderId = String(msg?.senderId ?? '');
    if (senderId && tr.speakerIds.some((id) => String(id) === senderId)) {
      return `speaker:${msg?.senderName || senderId}`;
    }
  }
  if (Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
  return null;
}

/** 无限期潜水必须至少有一个可触发条件（qq bridge.js:3048 防永眠）。 */
export function hasAnyTrigger(wakeConfig) {
  const tr = wakeConfig?.triggers ?? {};
  return Boolean(
    tr.atMention || tr.nameMention || tr.poke || tr.question || tr.anyMessage
    || (Array.isArray(tr.keywords) && tr.keywords.length > 0)
    || (Number(tr.probability) > 0)
    || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0),
  );
}

/** diving 且非 anyMessage = 沉睡/潜水（qq isSleepingConfigV2 同款口径）。 */
export function isSleepingConfig(wakeConfig) {
  if (!wakeConfig) return false;
  if (wakeConfig.mode === 'active' || wakeConfig.triggers?.anyMessage) return false;
  return true;
}

/** 显式结束语豁免（qq EXPLICIT_END_RE 同款）：对方说了晚安/拜拜，可直接沉睡。 */
const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

/** 归一化 set_wake 入参（qq set_wake_config 归一化段同构）。 */
export function normalizeWakeInput(input, current = {}) {
  const next = {
    ...defaultWakeConfig(),
    ...current,
    ...(input && typeof input === 'object' ? input : {}),
    triggers: { ...(current.triggers ?? defaultWakeConfig().triggers) },
  };
  const trIn = input?.triggers && typeof input.triggers === 'object' ? input.triggers : {};
  for (const key of ['atMention', 'nameMention', 'question', 'poke', 'anyMessage']) {
    if (key in trIn) next.triggers[key] = trIn[key] === true;
  }
  if ('speakerIds' in trIn) {
    next.triggers.speakerIds = Array.isArray(trIn.speakerIds)
      ? [...new Set(trIn.speakerIds.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 50)
      : [];
  }
  if ('keywords' in trIn) {
    next.triggers.keywords = Array.isArray(trIn.keywords)
      ? [...new Set(trIn.keywords.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 100)
      : [];
  }
  if (trIn.probability !== undefined) {
    next.triggers.probability = Math.min(1, Math.max(0, Number(trIn.probability) || 0));
  }
  if (typeof next.infinite !== 'boolean') next.infinite = true;
  if (next.sleepUntil != null && !Number.isFinite(Date.parse(next.sleepUntil))) next.sleepUntil = null;
  // 私聊不适用指定成员触发（qq 同款）
  return next;
}

/**
 * 唤醒引擎工厂。
 * @param {object} deps
 * @param {object} deps.config - { wake: { maxWakePerMinute, maxWakePerHour, preSleepWaitEnabled,
 *   preSleepWaitMs, botNames, aiMentionWords, recommendedKeywords, ... } }。
 * @param {Function} deps.deliverMessage - (msg, { wakeReason }) => Promise<{ok, error?}>：
 *   真实消息触发的上行（bridge deliverEnvelope）。
 * @param {Function} deps.deliverEvent - (sessionKey, { kind, status, reason }) => Promise<{ok, error?}>：
 *   合成事件上行（proactive/wait，gateway syntheticEventPrompt 渲染）。
 * @param {Function} deps.mirror - (sessionKey, wakeConfig, { source }) => void：gateway mailbox 镜像。
 * @param {Function} deps.isAllowed - (convKind, convId) => boolean：会话白名单（闸在判定前）。
 * @param {Function} [deps.logger]
 */
export function createWakeEngine({
  config = {},
  deliverMessage,
  deliverEvent,
  mirror = () => {},
  isAllowed = () => true,
  logger = () => {},
  now = Date.now,
} = {}) {
  // config 支持对象或函数（bridge 传 () => getAppConfig()——面板改 wake 段热生效）
  const resolveCfg = typeof config === 'function' ? config : () => config;
  const wakeOf = () => resolveCfg()?.wake ?? {};
  const maxPerMinute = () => Number(wakeOf().maxWakePerMinute) || 0;
  const maxPerHour = () => Number(wakeOf().maxWakePerHour) || 0;
  const preSleepWaitEnabled = () => wakeOf().preSleepWaitEnabled !== false;
  const preSleepWaitMs = () => Math.max(0, Number(wakeOf().preSleepWaitMs) || 300_000);
  const botNames = () => (Array.isArray(wakeOf().botNames) ? wakeOf().botNames.map(String) : []);
  const aiMentionWords = () => (Array.isArray(wakeOf().aiMentionWords) ? wakeOf().aiMentionWords.map(String) : []);

  const sessions = new Map(); // convKey -> st

  function sessionOf(convKey) {
    let st = sessions.get(convKey);
    if (!st) {
      st = {
        convKey,
        wakeConfig: defaultWakeConfig(wakeOf()),
        wakeTimes: [],
        // 沉睡前观察三字段（语义同 qq：真实唤醒/新消息会重置）
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastIncomingAt: 0,
        lastRecentEnd: '',   // 最近一条对方消息（显式结束语判定用）
        sleepTimer: null,
        rateLimitRetryTimer: null,
        waitRegs: [],        // { id, timer, purpose, timeoutMs, registeredAt }
      };
      sessions.set(convKey, st);
    }
    return st;
  }

  function saveMirror(st, source) {
    st.wakeConfig.confirmedAt = now();
    st.wakeConfig.confirmedBy = source ?? 'set_wake_config';
    mirror(st.convKey, st.wakeConfig, { source: source ?? 'adapter' });
  }

  /** 沉睡前观察闸门（qq preSleepWaitBlockedV2 同构）。返回 null=放行，否则拒绝原因对象。 */
  function preSleepWaitBlocked(st) {
    if (!preSleepWaitEnabled()) return null;
    if (st.lastRecentEnd && EXPLICIT_END_RE.test(st.lastRecentEnd)) return null;
    const waitMs = preSleepWaitMs();
    const nowMs = now();
    // 已经连续安静满观察窗口：可以直接设置潜水
    if (st.lastIncomingAt && nowMs - st.lastIncomingAt >= waitMs) return null;
    // 已经完整等过观察窗口且之后没有新消息：放行
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return null;
    // 已经做过一次观察（可能等到了新消息并已回推给 AI），之后没有更新消息：放行
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return null;
    const remaining = Math.max(0, waitMs - (st.lastIncomingAt ? nowMs - st.lastIncomingAt : 0));
    return {
      code: 'E_PRE_SLEEP_WAIT',
      message: `还不能立刻设置潜水/下一次唤醒：还需等待约 ${Math.ceil(remaining / 60000)} 分钟无新消息，`
        + `或调用 chat_wx_wait(timeoutMs=${waitMs}) 完成一次沉睡前观察。等待期间有人发新消息会回推给你；`
        + '看过后判断不需要参与就可以直接设置并沉睡。',
      preSleepWaitMs: waitMs,
      preSleepWaitRemainingMs: remaining,
    };
  }

  function clearSleepTimer(st) {
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
  }

  /** sleepUntil 定时唤醒（到点主动唤醒，wake.kind='proactive'）。 */
  function setupSleepTimer(st) {
    clearSleepTimer(st);
    const wc = st.wakeConfig;
    if (wc.infinite || !wc.sleepUntil) return;
    const at = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(at)) return;
    const delay = Math.max(0, at - now());
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWake(st, 'sleepTimer', { kind: 'proactive' }).catch((e) => logger(`定时唤醒异常 ${st.convKey}: ${e?.message ?? e}`));
    }, delay);
    st.sleepTimer.unref?.();
  }

  /** 限频检查：返回 null 或 { waitMs }（qq bridge.js:7103-7135 同款）。 */
  function rateLimited(st) {
    const nowMs = now();
    const perMin = maxPerMinute();
    const perHour = maxPerHour();
    const recentMinute = st.wakeTimes.filter((t) => nowMs - t < 60_000).length;
    const recentHour = st.wakeTimes.filter((t) => nowMs - t < 3_600_000).length;
    if ((perMin > 0 && recentMinute >= perMin) || (perHour > 0 && recentHour >= perHour)) {
      let retryAfterMs = 0;
      if (perMin > 0 && recentMinute >= perMin) {
        const times = st.wakeTimes.filter((t) => nowMs - t < 60_000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60_000 - (nowMs - times[0]) + 500);
      }
      if (perHour > 0 && recentHour >= perHour) {
        const times = st.wakeTimes.filter((t) => nowMs - t < 3_600_000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3_600_000 - (nowMs - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不睡满一小时，避免错过中途窗口
      return { waitMs: Math.min(60_000, Math.max(1000, Math.round(retryAfterMs) || 5000)) };
    }
    return null;
  }

  /**
   * 唤醒投递（qq sendWakePromptV2 同构）：限频延后重试、记账、投递、失败回滚。
   * kind: 'user'=真实消息（deliverMessage）| 'proactive'/'wait'=合成事件（deliverEvent）。
   */
  async function sendWake(st, reason, { kind = 'user', status, waitReg = null, msg = null } = {}) {
    // convKey 形如 'group:<id>' / 'private:<id>'
    const sep = st.convKey.indexOf(':');
    const convKind = sep > 0 ? st.convKey.slice(0, sep) : 'private';
    const convId = sep > 0 ? st.convKey.slice(sep + 1) : st.convKey;
    if (!isAllowed(convKind, convId)) {
      logger(`跳过唤醒 ${st.convKey}（${reason}）：会话已不在白名单内`);
      return { ok: false, error: { code: 'E_FORBIDDEN', message: '会话不在白名单内' } };
    }
    // 限频：超限**延后重试不丢弃**（定时唤醒被丢弃会让会话停在静默态）
    const limited = rateLimited(st);
    if (limited) {
      if (!st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息类原因重试前再确认：等待窗口里消息可能已被处理（定时器类不检查）
          if (kind === 'user' && !msg) {
            logger(`限频重试跳过 ${st.convKey}（${reason}）`);
            return;
          }
          void sendWake(st, reason, { kind, status, waitReg, msg }).catch((e) => logger(`限频重试唤醒异常 ${st.convKey}: ${e?.message ?? e}`));
        }, limited.waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      logger(`唤醒频率超限，${Math.round(limited.waitMs / 1000)}s 后重试 ${st.convKey}（${reason}）`);
      return { ok: false, error: { code: 'E_RATE_LIMITED', message: `唤醒频率超限，${Math.round(limited.waitMs / 1000)}s 后重试` } };
    }

    // 真实唤醒才重置观察窗口（qq：skipped/busy 候选保留观察进度）。
    // wait 回推（新消息）与超时唤醒（status=timeout）除外：前者新消息已重置，
    // 后者的超时本身就是一次完成的观察（标记保留——AI 收到超时事件后可直接
    // set_wake 潜水，不必再等一轮窗口）。
    if (kind === 'user' || (kind === 'proactive' && !status)) {
      st.preSleepWaitSatisfiedAt = 0;
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
    }

    const wakeTime = now();
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 清理有限潜水定时器与 sleepUntil（避免状态残留/重复唤醒），投递失败回滚
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    clearSleepTimer(st);
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = wakeTime;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    logger(`唤醒 ${st.convKey}（${reason}）`);
    const rollback = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        setupSleepTimer(st);
      }
    };
    try {
      let result;
      if (kind === 'user') {
        result = await deliverMessage(msg, { wakeReason: reason });
      } else {
        result = await deliverEvent(st.convKey, { kind, status, reason, waitReg });
      }
      if (result && result.ok === false) {
        rollback();
        logger(`唤醒投递被拒 ${st.convKey}: ${result?.error ?? '未知错误'}`);
        return result;
      }
      // wait 唤醒成功 = 登记消费完毕
      if (waitReg) unregisterWait(st, waitReg.id);
      return { ok: true, ...result };
    } catch (error) {
      rollback();
      logger(`唤醒投递失败 ${st.convKey}: ${error?.message ?? error}`);
      return { ok: false, error: { code: 'E_DELIVER', message: String(error?.message ?? error) } };
    }
  }

  function unregisterWait(st, id) {
    const idx = st.waitRegs.findIndex((r) => r.id === id);
    if (idx >= 0) {
      const reg = st.waitRegs[idx];
      if (reg.timer) clearTimeout(reg.timer);
      st.waitRegs.splice(idx, 1);
    }
  }

  /** 每条 driver 上行消息（已过白名单）进入引擎。返回 { wake, reason } 供日志。 */
  function offer(msg) {
    const convKey = `${msg.convKind === 'group' ? 'group' : 'private'}:${msg.convId}`;
    const st = sessionOf(convKey);
    st.lastIncomingAt = now();
    // 新消息使观察窗口作废（qq：新消息重置 preSleepWait）
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    // 私聊记录最后一条对方消息（显式结束语判定用，qq hasExplicitEndV2 同款）
    if (msg.convKind !== 'group') st.lastRecentEnd = String(msg.text ?? '');

    // 先消费 wait 登记：等待期间任何新消息 → wait 唤醒（gateway wake.kind='wait'）
    const reg = st.waitRegs[0];
    if (reg) {
      const promise = sendWake(st, `wait:${reg.purpose}`, { kind: 'wait', status: 'arrived', waitReg: reg, msg });
      promise.catch(() => {});
      return { wake: false, reason: 'wait-arrived', consumed: true, promise };
    }

    const reason = evaluateWakeTrigger({
      wakeConfig: st.wakeConfig,
      kind: msg.convKind === 'group' ? 'group' : 'private',
      msg,
      botNames: botNames(),
      aiMentionWords: aiMentionWords(),
      // 媒体消息兜底（2026-11-29 占位符断供修复）：图/语音消息 text 只有占位符、
      // 无 @/关键词/问句特征——潜水判定下被过滤丢弃，媒体资产永远进不了记忆层
      //（实测：群里图片从未登记，AI 被问到图时无资产可识图，发图检索也 E_NOT_FOUND）。
      // 媒体恒上行（reason='media'）：登记 + AI 可看图；限频照走防图刷屏。
      // 与媒体规范「先听完」自洽——图片+后续文字经 batch 窗口合并一条 turn。
    }) ?? ((Array.isArray(msg?.media) && msg.media.length) ? 'media' : null);
    if (!reason) {
      return { wake: false, reason: null };
    }
    const promise = sendWake(st, reason, { kind: 'user', msg });
    promise.catch(() => {});
    return { wake: true, reason, promise };
  }

  /** set_wake 动作本体（防永眠 + 沉睡闸门 + 定时器 + 镜像）。 */
  function setWake(convKey, input, { source = 'model' } = {}) {
    const st = sessionOf(convKey);
    const next = normalizeWakeInput(input, st.wakeConfig);
    if (next.mode !== 'active' && next.mode !== 'diving') {
      return { ok: false, error: { code: 'E_SCHEMA', message: 'mode 必须是 diving|active' } };
    }
    // 防永眠：无限期潜水必须至少有一个可触发条件（qq bridge.js:3048）
    if (next.infinite && next.mode === 'diving' && !hasAnyTrigger(next)) {
      return {
        ok: false,
        error: {
          code: 'E_WAKE_NO_TRIGGER',
          message: '无限期潜水必须至少保留一个唤醒条件（@/名字/关键词/提问/anyMessage/概率>0/指定成员），否则 AI 可能永眠',
        },
      };
    }
    // 沉睡前强制观察窗口（qq bridge.js:3057）
    if (isSleepingConfig(next)) {
      const blocked = preSleepWaitBlocked(st);
      if (blocked) return { ok: false, error: blocked };
    }
    st.wakeConfig = next;
    st.wakeConfig.noActionCount = 0;
    // 已成功设置下一次唤醒：本轮观察标记作废（下次想再睡需重新观察，qq 同款）
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveMirror(st, source === 'console' ? 'console' : 'set_wake_config');
    setupSleepTimer(st);
    logger(`更新唤醒配置 ${convKey}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
    return { ok: true, wakeConfig: st.wakeConfig };
  }

  /** wait 动作本体：登记观察窗口。新消息 → wait 唤醒；到点 → proactive timeout。 */
  function registerWait(convKey, { timeoutMs = 300_000, purpose = 'messages' } = {}) {
    const st = sessionOf(convKey);
    const bounded = Math.min(600_000, Math.max(50, Number(timeoutMs) || 300_000));
    const reg = {
      id: `wait_${now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      purpose,
      timeoutMs: bounded,
      registeredAt: now(),
      timer: null,
    };
    st.preSleepWaitObservedAt = 0; // 观察进行中
    reg.timer = setTimeout(() => {
      // 到点没人说话：观察完成（satisfied）+ 超时唤醒（wake.status='timeout'）
      st.preSleepWaitSatisfiedAt = now();
      const idx = st.waitRegs.findIndex((r) => r.id === reg.id);
      if (idx >= 0) st.waitRegs.splice(idx, 1);
      // promise 挂在 reg 上（测试/观测可 await；内部吞错防 unhandled rejection）
      reg.wakePromise = sendWake(st, 'wait-timeout', { kind: 'proactive', status: 'timeout', waitReg: reg });
      reg.wakePromise.catch((e) => logger(`wait 超时唤醒异常 ${convKey}: ${e?.message ?? e}`));
    }, bounded);
    reg.timer.unref?.();
    st.waitRegs.push(reg);
    logger(`登记等待 ${convKey}: purpose=${purpose} timeoutMs=${bounded}`);
    return {
      ok: true,
      waitId: reg.id,
      purpose,
      timeoutMs: bounded,
      registeredAt: reg.registeredAt,
      expiresAt: reg.registeredAt + bounded,
      hint: `已登记等待（上限 ${Math.round(bounded / 1000)}s）。等待期间的新消息会以唤醒事件回推（无需轮询）；到点无人说话会以超时唤醒通知你。本次等待完成 = 一次沉睡前观察，之后可直接 chat_wx_set_wake 设置潜水。`,
    };
  }

  /** 控制台/调试快照。 */
  function snapshot(convKey) {
    const st = sessions.get(convKey);
    if (!st) return { exists: false };
    return {
      exists: true,
      convKey,
      wakeConfig: st.wakeConfig,
      lastIncomingAt: st.lastIncomingAt,
      wakeTimesRecent: st.wakeTimes.filter((t) => now() - t < 3_600_000).length,
      preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt,
      preSleepWaitObservedAt: st.preSleepWaitObservedAt,
      waitRegs: st.waitRegs.map((r) => ({ id: r.id, purpose: r.purpose, expiresAt: r.registeredAt + r.timeoutMs })),
    };
  }

  function dispose() {
    for (const st of sessions.values()) {
      clearSleepTimer(st);
      if (st.rateLimitRetryTimer) clearTimeout(st.rateLimitRetryTimer);
      for (const reg of st.waitRegs) if (reg.timer) clearTimeout(reg.timer);
    }
    sessions.clear();
  }

  return {
    offer,
    setWake,
    registerWait,
    snapshot,
    sessionOf,
    dispose,
    // 测试钩子
    _sessions: sessions,
    _preSleepWaitBlocked: preSleepWaitBlocked,
  };
}

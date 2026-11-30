// ── 运行态配置（控制面板可编辑，独立于 gateway.json 凭据）────────────────────
// 持久化 config.json（原子写），内存对象热更新——面板保存后立即生效，无需重启。
// 形状对齐 qq-bridge console 的 config 管理（atomicWriteJson + 内存 cfg 同步）。
// 2026-11-28 参数对齐 qq 权威值（socialV2 唤醒快照三参数 + send.maxMessageChars）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 路径可覆盖（测试指向临时目录，避免污染仓库根的运行态配置）
const CONFIG_PATH = process.env.WX_APP_CONFIG_PATH
  ? path.resolve(process.env.WX_APP_CONFIG_PATH)
  : path.join(ROOT, 'config.json');

export const APP_CONFIG_DEFAULTS = {
  // 窗口快照条数：对齐 qq wakeMessageLimit=12（每条上行附带的同会话上下文条数，
  // 0 = 关闭；clamp [0,100] 同 qq [1,100] 上限口径）
  windowSize: 12,
  // 窗口单条截断字数：对齐 qq 快照条目 text ≤2000（compactModelMessage）
  windowMaxChars: 2000,
  // 窗口总预算（字符）：对齐 qq wakeMaxChars=6000——从最旧往最新累加，超预算即停
  //（老消息优先，qq buildWakeSnapshotV2 同款算法）；clamp [500,20000] 同 qq
  windowBudgetChars: 6000,
  // 白名单：空表 + allowAllWhenEmpty=true = 全放行；非空 = 仅名单内。
  // 默认 false（2026-11-28 对齐 qq）：空名单 = 全拒（fail-closed），需显式加白。
  allowPrivate: [],
  allowGroup: [],
  denyPrivate: [],
  denyGroup: [],
  allowAllWhenEmpty: false,
  // 发送限制：单条文本最大字数（超长截断；0 = 不限）。对齐 qq maxMessageChars=500
  maxTextLength: 500,
  // 管理员 wxid（owner）：/reset /status 等桥接管理命令仅对该 wxid 的私聊生效
  //（qq ownerQQ 同语义：桥接硬执行，不经过模型）。空 = 命令通道关闭。
  ownerWxid: '',
  // 暂停上行（qq socialV2.paused 同语义）：暂停后 pollOnce 直接跳过——驱动侧
  // 水位不推进，消息保留在 DB，恢复后一并上行。下行动作与控制台不受影响。
  paused: false,
  // 发送图片白名单根目录（qq socialV2.media.fileRoots 同语义）：send_image 的
  // fileRef 必须落在这些根之内（对齐 memory-mcp mediaDir——AI 只能发记忆层
  // 持有的媒体）。绝对路径比较。
  mediaFileRoots: ['c:/memory-mcp/state/data/media'],
  // 唤醒引擎（2026-11-29 socialV2 同构移植，判定权威在桥接侧——qq 同构）：
  // 限频（超限延后重试不丢弃）、沉睡前观察闸门、nameMention/question 词表。
  // 出厂触发器（diving + atMention/nameMention/question + probability 0.05）
  // 见 chat/wake.js defaultWakeConfig——对齐 qq defaultWakeConfigV2。
  wake: {
    maxWakePerMinute: 1,
    maxWakePerHour: 12,
    preSleepWaitEnabled: true,
    preSleepWaitMs: 300000,
    // nameMention 匹配名（@场景由 driver atMe 覆盖；这里管「文本提到名字没@」）。
    // 出厂非空（2026-11-29 别名唤醒修复）：qq 的 nameMention 用协议侧 selfNickname
    // 运行时自动生效——群里叫「小鲸鱼」就醒；微信协议拿不到昵称列表，出厂为空
    // 数组导致 nameMention 恒不命中（实测「大肥鱼」叫不醒）。按当前 bot 昵称
    // 出厂，config.json wake.botNames 可覆盖。
    botNames: ['DS_肥鱼bot', '肥鱼bot', '大肥鱼', '肥鱼'],
    // question 判定的 AI 指称词表（空 = wake.js 内置默认，含小鲸鱼/DeepSeek 等）
    aiMentionWords: [],
    // keywords 触发词表（出厂值随 defaultWakeConfig 进引擎；set_wake 可改）
    recommendedKeywords: [],
    recommendedProbability: 0.05,
  },
};

let current = null;
const listeners = new Set();

/** id 列表归一化（qq normalizeIdList 同款：字符串化、去空）。 */
function idList(raw) {
  return Array.isArray(raw) ? raw.map((s) => String(s).trim()).filter(Boolean) : [];
}

function normalize(raw) {
  const cfg = { ...APP_CONFIG_DEFAULTS };
  if (raw && typeof raw === 'object') {
    const ws = Math.round(Number(raw.windowSize));
    cfg.windowSize = Number.isFinite(ws) ? Math.max(0, Math.min(ws, 100)) : 0;
    const wmc = Math.round(Number(raw.windowMaxChars));
    cfg.windowMaxChars = Number.isFinite(wmc)
      ? Math.max(100, Math.min(wmc, 8000)) : APP_CONFIG_DEFAULTS.windowMaxChars;
    const wbc = Math.round(Number(raw.windowBudgetChars));
    cfg.windowBudgetChars = Number.isFinite(wbc)
      ? Math.max(500, Math.min(wbc, 20000)) : APP_CONFIG_DEFAULTS.windowBudgetChars;
    cfg.allowPrivate = idList(raw.allowPrivate);
    cfg.allowGroup = idList(raw.allowGroup);
    cfg.denyPrivate = idList(raw.denyPrivate);
    cfg.denyGroup = idList(raw.denyGroup);
    cfg.allowAllWhenEmpty = raw.allowAllWhenEmpty === true;
    cfg.maxTextLength = Math.max(0, Number(raw.maxTextLength) || 0);
    cfg.ownerWxid = String(raw.ownerWxid ?? '').trim();
    cfg.paused = raw.paused === true;
    cfg.mediaFileRoots = idList(raw.mediaFileRoots).map((s) => {
      try { return path.resolve(s); } catch { return s; }
    });
    if (cfg.mediaFileRoots.length === 0) cfg.mediaFileRoots = ['c:/memory-mcp/state/data/media'];
    // wake 段（部分覆盖：未配字段用默认值）
    const rawWake = raw.wake && typeof raw.wake === 'object' ? raw.wake : {};
    cfg.wake = { ...APP_CONFIG_DEFAULTS.wake };
    const num = (v, min, max, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    cfg.wake.maxWakePerMinute = num(rawWake.maxWakePerMinute, 0, 60, 1);
    cfg.wake.maxWakePerHour = num(rawWake.maxWakePerHour, 0, 200, 12);
    cfg.wake.preSleepWaitEnabled = rawWake.preSleepWaitEnabled !== false;
    cfg.wake.preSleepWaitMs = num(rawWake.preSleepWaitMs, 0, 3600000, 300000);
    cfg.wake.botNames = idList(rawWake.botNames);
    cfg.wake.aiMentionWords = idList(rawWake.aiMentionWords);
    cfg.wake.recommendedKeywords = idList(rawWake.recommendedKeywords);
    cfg.wake.recommendedProbability = num(rawWake.recommendedProbability, 0, 1, 0.05);
  }
  return cfg;
}

let watcher = null;
let reloadTimer = null;

/** 外部文件变更热加载（2026-11-28）：watch config.json 所在目录并过滤文件名——
 *  文件不存在时 fs.watch(文件) 会 ENOENT。防抖 300ms（编辑器/原子写会连发多次
 *  change）；重读后与内存一致则跳过通知（面板保存路径 saveAppConfig 已同步内存
 *  并通知过，避免双通知）。watch 失败不致命：退化为「改文件需重启」。 */
export function loadAppConfig({ logger = () => {} } = {}) {
  try {
    current = normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
    logger(`app config 已加载: ${CONFIG_PATH}`);
  } catch {
    current = { ...APP_CONFIG_DEFAULTS };
    logger(`app config 缺省（无 ${CONFIG_PATH} 或解析失败），使用默认值`);
  }
  if (!watcher) {
    try {
      const dir = path.dirname(CONFIG_PATH);
      const base = path.basename(CONFIG_PATH);
      watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        if (filename && filename !== base) return;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          let next;
          try {
            next = normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
          } catch {
            return; // 文件暂不可读（半写状态/被删）——等下一次 change 或面板保存
          }
          if (JSON.stringify(next) === JSON.stringify(getAppConfig())) return;
          const prevAllowed = current;
          current = next;
          logger(`app config 外部变更已热加载: ${CONFIG_PATH}`);
          for (const fn of listeners) {
            try { fn(next, prevAllowed); } catch { /* 订阅者异常不阻断 */ }
          }
        }, 300);
      });
      watcher.on('error', () => { /* 目录 watcher 异常（如目录被删）——静默降级 */ });
    } catch (e) {
      logger(`app config watcher 启动失败（外部改文件需重启生效）: ${e?.message ?? e}`);
    }
  }
  return current;
}

/** 内存态读取（未加载时惰性缺省——测试与 console 启动前均安全）。 */
export function getAppConfig() {
  if (!current) current = { ...APP_CONFIG_DEFAULTS };
  return current;
}

/** 面板保存：归一化 → 原子写 config.json → 同步内存 → 通知订阅者（热生效）。 */
export function saveAppConfig(patch) {
  const next = normalize({ ...getAppConfig(), ...(patch ?? {}) });
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  current = next;
  for (const fn of listeners) {
    try { fn(next); } catch { /* 订阅者异常不阻断保存 */ }
  }
  return next;
}

export function onAppConfigChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 白名单判定：kind='private'|'group'。对齐 qq allowed()：先 deny 后 allow；
 * deny 命中直接拒绝；空 allow 名单按 allowAllWhenEmpty 语义。
 */
export function isConversationAllowed(kind, convId) {
  const cfg = getAppConfig();
  const id = String(convId);
  const deny = kind === 'group' ? cfg.denyGroup : cfg.denyPrivate;
  if (deny.includes(id)) return false;
  const allow = kind === 'group' ? cfg.allowGroup : cfg.allowPrivate;
  if (allow.length === 0) return cfg.allowAllWhenEmpty === true;
  return allow.includes(id);
}

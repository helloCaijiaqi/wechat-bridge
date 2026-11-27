// ── 运行态配置（控制面板可编辑，独立于 gateway.json 凭据）────────────────────
// 持久化 config.json（原子写），内存对象热更新——面板保存后立即生效，无需重启。
// 形状对齐 qq-bridge console 的 config 管理（atomicWriteJson + 内存 cfg 同步）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 路径可覆盖（测试指向临时目录，避免污染仓库根的运行态配置）
const CONFIG_PATH = process.env.WX_APP_CONFIG_PATH
  ? path.resolve(process.env.WX_APP_CONFIG_PATH)
  : path.join(ROOT, 'config.json');

export const APP_CONFIG_DEFAULTS = {
  // 窗口快照条数（每条上行消息附带的同会话上下文条数，0 = 关闭；驱动侧封顶 10）
  windowSize: 10,
  // 白名单：空表 + allowAllWhenEmpty=true = 全放行（现状语义）；非空 = 仅名单内
  allowPrivate: [],
  allowGroup: [],
  allowAllWhenEmpty: true,
  // 发送限制：单条文本最大字数（超长截断；0 = 不限）
  maxTextLength: 4000,
};

let current = null;
const listeners = new Set();

function normalize(raw) {
  const cfg = { ...APP_CONFIG_DEFAULTS };
  if (raw && typeof raw === 'object') {
    cfg.windowSize = Math.max(0, Math.min(Number(raw.windowSize) || 0, 10));
    cfg.allowPrivate = Array.isArray(raw.allowPrivate)
      ? raw.allowPrivate.map((s) => String(s).trim()).filter(Boolean) : [];
    cfg.allowGroup = Array.isArray(raw.allowGroup)
      ? raw.allowGroup.map((s) => String(s).trim()).filter(Boolean) : [];
    cfg.allowAllWhenEmpty = raw.allowAllWhenEmpty !== false;
    cfg.maxTextLength = Math.max(0, Number(raw.maxTextLength) || 0);
  }
  return cfg;
}

export function loadAppConfig({ logger = () => {} } = {}) {
  try {
    current = normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
    logger(`app config 已加载: ${CONFIG_PATH}`);
  } catch {
    current = { ...APP_CONFIG_DEFAULTS };
    logger(`app config 缺省（无 ${CONFIG_PATH} 或解析失败），使用默认值`);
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

/** 白名单判定：kind='private'|'group'。空名单按 allowAllWhenEmpty 语义。 */
export function isConversationAllowed(kind, convId) {
  const cfg = getAppConfig();
  const list = kind === 'group' ? cfg.allowGroup : cfg.allowPrivate;
  if (list.length === 0) return cfg.allowAllWhenEmpty === true;
  return list.includes(String(convId));
}

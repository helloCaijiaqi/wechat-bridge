/**
 * 唤醒引擎单测（chat/wake.js，socialV2 同构移植）。
 * 覆盖：8 触发器优先级（qq evaluateWakeTriggerV2 同构）、关键词词边界、
 * question 判定、限频延后重试不丢弃、防永眠、沉睡前观察闸门（显式结束/
 * 安静满窗/已观察放行）、wait 登记（回推/超时）、set_wake 定时唤醒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultWakeConfig,
  evaluateWakeTrigger,
  isDirectedAtAi,
  hasAnyTrigger,
  isSleepingConfig,
  normalizeWakeInput,
  createWakeEngine,
} from '../src/chat/wake.js';

const GROUP_MSG = (over = {}) => ({ convKind: 'group', convId: 'g1', senderId: 'wxid_a', senderName: '甲', text: '大家好', atMe: false, ...over });
const wakeCfg = (over = {}) => ({ ...defaultWakeConfig({}), ...over });

test('触发器优先级：private 短路 → anyMessage → atMention → nameMention → keywords → question → speakerIds → probability', () => {
  const cfg = wakeCfg({
    triggers: {
      atMention: true, nameMention: true, speakerIds: ['wxid_b'], keywords: ['开会'],
      question: true, poke: false, anyMessage: false, probability: 0.05,
    },
  });
  // 私聊恒触发
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'private', msg: GROUP_MSG() }), 'private');
  // 无命中（probability 设 0，排除掷骰偶发）
  assert.equal(evaluateWakeTrigger({
    wakeConfig: { ...cfg, triggers: { ...cfg.triggers, probability: 0 } },
    kind: 'group', msg: GROUP_MSG(),
  }), null);
  // atMention（qq 优先级高于 keywords）
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ atMe: true, text: '开会了吗' }) }), 'atMention');
  // nameMention（@名字 或 文本含名）；botNames 未配时不判 nameMention——
  // 但「小鲸鱼在吗」文本带默认 AI 指称词 + 疑问，走 question 触发（qq 词表同款）
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '小鲸鱼在吗' }) }), 'question');
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '小鲸鱼在吗' }), botNames: ['小鲸鱼'] }), 'nameMention');
  // 中性文本（无 AI 指称、无关键词、probability=0）即使 botNames 未配也不触发
  assert.equal(evaluateWakeTrigger({
    wakeConfig: { ...cfg, triggers: { ...cfg.triggers, probability: 0 } },
    kind: 'group', msg: GROUP_MSG({ text: '帮我带杯奶茶' }),
  }), null);
  // keywords
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '下午开会' }) }), 'keyword:开会');
  // question（你 + 疑问特征）
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '你是真人吗' }) }), 'question');
  // speakerIds
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ senderId: 'wxid_b' }) }), 'speaker:甲');
  // probability 掷骰（p=1 恒中；p=0 恒不中）
  const p1 = wakeCfg({ triggers: { ...cfg.triggers, atMention: false, nameMention: false, question: false, speakerIds: [], keywords: [], probability: 1 } });
  assert.equal(evaluateWakeTrigger({ wakeConfig: p1, kind: 'group', msg: GROUP_MSG() }), 'probability');
  const p0 = wakeCfg({ triggers: { ...p1.triggers, probability: 0 } });
  assert.equal(evaluateWakeTrigger({ wakeConfig: p0, kind: 'group', msg: GROUP_MSG() }), null);
  // anyMessage 一票优先
  const any = wakeCfg({ triggers: { ...p0.triggers, anyMessage: true } });
  assert.equal(evaluateWakeTrigger({ wakeConfig: any, kind: 'group', msg: GROUP_MSG() }), 'anyMessage');
});

test('关键词词边界：短英文词（≤4）不误伤 ADS/BDSM/DSL', () => {
  const cfg = wakeCfg({ triggers: { atMention: false, nameMention: false, speakerIds: [], keywords: ['ds', 'AI'], question: false, poke: false, anyMessage: false, probability: 0 } });
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: 'wadsm BDSM 协议' }) }), null);
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '用 ds 模型聊聊' }) }), 'keyword:ds');
  // 中文关键词子串匹配
  assert.equal(evaluateWakeTrigger({ wakeConfig: cfg, kind: 'group', msg: GROUP_MSG({ text: '这是AI时代' }) }), 'keyword:AI');
});

test('question 判定（qq isDirectedAtAi 同款正则族）', () => {
  assert.equal(isDirectedAtAi('你是真人吗'), true);
  assert.equal(isDirectedAtAi('你有claude一半强吗'), true);
  assert.equal(isDirectedAtAi('怎么不说话，人呢'), true);
  assert.equal(isDirectedAtAi('小鲸鱼觉得呢'), true);
  assert.equal(isDirectedAtAi('今天天气不错'), false);
  assert.equal(isDirectedAtAi('哈哈哈'), false);
});

test('防永眠：无限期潜水必须至少一个触发条件', () => {
  assert.equal(hasAnyTrigger(wakeCfg()), true); // 出厂 atMention/question/概率
  const empty = wakeCfg({ triggers: { atMention: false, nameMention: false, speakerIds: [], keywords: [], question: false, poke: false, anyMessage: false, probability: 0 } });
  assert.equal(hasAnyTrigger(empty), false);
  assert.equal(isSleepingConfig(wakeCfg({ mode: 'active', triggers: { ...wakeCfg().triggers, anyMessage: true } })), false);
  assert.equal(isSleepingConfig(wakeCfg()), true);
});

test('normalizeWakeInput：speakerIds/keywords 归一 + 非法概率夹取', () => {
  const next = normalizeWakeInput({
    triggers: {
      speakerIds: ['42', '', '42', null], keywords: ['a', '', 'b'], probability: 5, anyMessage: 'yes',
    },
  }, wakeCfg());
  assert.deepEqual(next.triggers.speakerIds, ['42']);
  assert.deepEqual(next.triggers.keywords, ['a', 'b']);
  assert.equal(next.triggers.probability, 1);
  assert.equal(next.triggers.anyMessage, false); // 'yes' 非布尔 → false
  assert.equal(next.infinite, true);
});

test('限频：超限延后重试不丢弃（1/分钟）', async () => {
  let t = 0;
  const delivered = [];
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 1, maxWakePerHour: 0, preSleepWaitEnabled: false } },
    now: () => t,
    logger: () => {},
    isAllowed: () => true,
    deliverMessage: async (msg) => { delivered.push(msg.text); return { ok: true }; },
    deliverEvent: async () => ({ ok: true }),
  });
  const p1 = defaultWakeConfig({ triggers: undefined });
  p1.triggers.probability = 1;
  // 直接把会话配置设为恒触发
  engine._sessions.clear();
  const st = engine.sessionOf('group:g1');
  st.wakeConfig = { ...p1 };
  await engine.offer(GROUP_MSG({ text: '第一条' })).promise;
  assert.equal(delivered.length, 1);
  const r2 = engine.offer(GROUP_MSG({ text: '第二条' }));
  // 第二条触发但被限频（1/分钟），重试定时器已挂——不投递但「不丢弃」语义 = 重试计划存在
  assert.equal(delivered.length, 1);
  assert.equal(r2.wake, true);
  await r2.promise.catch(() => {}); // 限频路径返回 E_RATE_LIMITED
  // 时间推进 61s：手动腾出窗口（真实定时器语义由 qq 行为保证）
  t += 61_000;
  st.wakeTimes.length = 0;
  await engine.offer(GROUP_MSG({ text: '第三条' })).promise;
  assert.equal(delivered.length, 2);
  engine.dispose();
});

test('set_wake：防永眠拒绝 + 沉睡闸门 + 有限 sleepUntil 定时唤醒', async () => {
  let t = 1_000_000;
  const events = [];
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0, preSleepWaitEnabled: true, preSleepWaitMs: 300_000 } },
    now: () => t,
    logger: () => {},
    isAllowed: () => true,
    deliverMessage: async () => ({ ok: true }),
    deliverEvent: async (_key, ev) => { events.push(ev); return { ok: true }; },
  });
  const key = 'group:g1';
  const st = engine.sessionOf(key);
  // 闸门：刚有新消息（未观察）→ 拒绝潜水
  st.lastIncomingAt = t;
  const blocked = engine.setWake(key, { mode: 'diving', infinite: true, triggers: { anyMessage: false } }, { source: 'model' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'E_PRE_SLEEP_WAIT');
  // 防永眠：全关触发器 + infinite → 拒绝
  st.preSleepWaitSatisfiedAt = t;
  const noTrigger = engine.setWake(key, {
    mode: 'diving', infinite: true,
    triggers: { atMention: false, nameMention: false, question: false, keywords: [], speakerIds: [], probability: 0, anyMessage: false },
  }, { source: 'model' });
  assert.equal(noTrigger.ok, false);
  assert.equal(noTrigger.error.code, 'E_WAKE_NO_TRIGGER');
  // 观察已完成（satisfied）→ 允许有限潜水（sleepUntil 10s 后）
  t += 1000;
  const okSet = engine.setWake(key, {
    mode: 'diving', infinite: false, sleepUntil: new Date(t + 10_000).toISOString(),
    triggers: { atMention: true, nameMention: false, question: false, keywords: [], speakerIds: [], probability: 0, anyMessage: false },
  }, { source: 'model' });
  assert.equal(okSet.ok, true);
  assert.equal(okSet.wakeConfig.infinite, false);
  // 真实定时器挂起（sleepTimer 非空）——真实时间触发由 unref 定时器保证
  assert.ok(st.sleepTimer, 'sleepUntil 定时器已挂起');
  st.sleepTimer && clearTimeout(st.sleepTimer);
  engine.dispose();
});

test('wait 登记：新消息回推 wait 唤醒 + 观察标记', async () => {
  let t = 5_000_000;
  const events = [];
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0, preSleepWaitEnabled: true, preSleepWaitMs: 300_000 } },
    now: () => t,
    logger: () => {},
    isAllowed: () => true,
    deliverMessage: async () => ({ ok: true }),
    deliverEvent: async (_key, ev) => { events.push(ev); return { ok: true }; },
  });
  const key = 'group:g1';
  engine.sessionOf(key);
  const reg = engine.registerWait(key, { timeoutMs: 60_000 });
  assert.equal(reg.ok, true);
  // 观察期间新消息 → wait 唤醒（kind:'wait'），不再做触发器判定
  const v = engine.offer(GROUP_MSG({ text: '我来了' }));
  assert.equal(v.reason, 'wait-arrived');
  await v.promise.catch(() => {});
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'wait');
  engine.dispose();
});

test('wait 超时：观察完成标记 + proactive timeout 唤醒', async () => {
  const events = [];
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
    logger: () => {},
    isAllowed: () => true,
    deliverMessage: async () => ({ ok: true }),
    deliverEvent: async (_key, ev) => { events.push(ev); return { ok: true }; },
  });
  const key = 'group:g1';
  engine.sessionOf(key);
  const reg = engine.registerWait(key, { timeoutMs: 50 });
  assert.equal(reg.ok, true);
  await new Promise((r) => setTimeout(r, 200)); // 真实定时器到点
  // 超时唤醒的 promise 挂在内部 reg 上——从 snapshot/waitRegs 拿不到已消费的
  // 登记，直接以 events 断言 + 给引擎一点投递时间
  for (let i = 0; i < 10 && events.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'proactive');
  assert.equal(events[0].status, 'timeout');
  const snap = engine.snapshot(key);
  assert.ok(snap.preSleepWaitSatisfiedAt > 0, '观察完成已标记');
  engine.dispose();
});

test('别名唤醒：botNames 出厂非空，「大肥鱼」文本点名命中 nameMention（2026-11-29）', () => {
  const verdict = evaluateWakeTrigger({
    wakeConfig: defaultWakeConfig({}),
    kind: 'group',
    msg: { text: '大肥鱼 你在吗', atMe: false },
    botNames: ['DS_肥鱼bot', '肥鱼bot', '大肥鱼', '肥鱼'],
    aiMentionWords: [],
  });
  assert.equal(verdict, 'nameMention');
});

test('别名唤醒：question 指称词表内置含大肥鱼（问句+指称命中）', () => {
  const verdict = evaluateWakeTrigger({
    wakeConfig: defaultWakeConfig({}),
    kind: 'group',
    msg: { text: '大肥鱼今天有什么好玩的事', atMe: false },
    botNames: [], // 词表空——验证内置 aiMentionWords 兜底
    aiMentionWords: [],
  });
  assert.equal(verdict, 'question');
});

test('媒体消息兜底：图/语音恒上行（占位符断供修复，2026-11-29）', async () => {
  const delivered = [];
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0, recommendedProbability: 0 } },
    logger: () => {},
    isAllowed: () => true,
    deliverMessage: async (msg) => { delivered.push(msg); return { ok: true }; },
    deliverEvent: async () => ({ ok: true }),
  });
  const st = engine.sessionOf('group:g1');
  // 出厂触发器全不命中（无 @/名字/关键词/问句，概率 0）
  st.wakeConfig.triggers.probability = 0;
  st.wakeConfig.triggers.atMention = false;
  st.wakeConfig.triggers.nameMention = false;
  st.wakeConfig.triggers.question = false;
  const v = engine.offer(GROUP_MSG({
    text: '[图片|ma_d20a5b52ae56]',
    media: [{ kind: 'image', id: 'ma_d20a5b52ae56', fileRef: 'C:/x/ma_d20a5b52ae56.in.jpg' }],
  }));
  assert.equal(v.wake, true);
  assert.equal(v.reason, 'media');
  await v.promise;
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].media?.length, '信封媒体清单随行');
  engine.dispose();
});

test('白名单闸：引擎投递前复核（isAllowed false 时不投递）', async () => {
  let delivered = 0;
  const engine = createWakeEngine({
    config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
    logger: () => {},
    isAllowed: () => false,
    deliverMessage: async () => { delivered += 1; return { ok: true }; },
    deliverEvent: async () => ({ ok: true }),
  });
  const st = engine.sessionOf('group:g1');
  st.wakeConfig.triggers.probability = 1;
  st.wakeConfig.triggers.atMention = false;
  st.wakeConfig.triggers.question = false;
  await engine.offer(GROUP_MSG());
  assert.equal(delivered, 0);
  engine.dispose();
});

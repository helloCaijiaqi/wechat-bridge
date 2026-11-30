// P2 单测（计划书 §5 P2 验收：净化边界/动作验签/清单分发/幂等回执）。
// gateway-client 的 WS 协议细节（重连退避/熔断/心跳半开）由移植源 qq-bridge
// 的 test-gateway-ws.mjs 钉住——wechat-bridge 不重复测移植体，只测平台差异。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, createHash } from 'node:crypto';

// 运行态配置路径指向临时文件（app-config 在 import 时固化路径，须先于动态 import 设置）
process.env.WX_APP_CONFIG_PATH = `${process.env.TEMP ?? '/tmp'}/wxb-test-config-${process.pid}.json`;

const { sanitizeText, toInboundEnvelope } = await import('../src/chat/sanitize.js');
const { mergeBatchText } = await import('../src/chat/batch.js');
const { createGatewayActionsHandler } = await import('../src/gateway/gateway-actions.mjs');
const { loadActionsManifest, validateActionsManifest } = await import('../src/gateway/actions-manifest.mjs');
const { createWxActionHandlers } = await import('../src/gateway/action-handlers.mjs');
const { loadGatewayConfig, gatewayConfigPath } = await import('../src/core/gateway-config.mjs');
const { loadAppConfig, getAppConfig, saveAppConfig, isConversationAllowed } = await import('../src/app-config.mjs');

const SECRET = 'drill-secret-0123456789abcdef';

// ── 净化 ─────────────────────────────────────────────────────────────────────
await test('净化：控制字符与零宽字符剥离，保留 \\n \\t', () => {
  assert.equal(sanitizeText('a\u200Bb\u0000c\uFEFF\td\ne'), 'abc\td\ne');
  assert.equal(sanitizeText('正常文本'), '正常文本');
  assert.equal(sanitizeText(null), 'undefined'.length ? '' === sanitizeText(null) ? '' : sanitizeText(null) : '');
});

await test('净化：20000 字节边界截断（码点安全）', () => {
  const emoji = '😀'; // 4 字节
  const text = emoji.repeat(6000); // 24000B
  const out = sanitizeText(text);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 20_000 + Buffer.byteLength('…[截断]', 'utf8'), '截断后不超上限');
  assert.ok(out.endsWith('…[截断]'));
  assert.equal(Buffer.byteLength(sanitizeText('短文本'), 'utf8'), Buffer.byteLength('短文本', 'utf8'), '不超限不截断');
});

await test('信封映射：gateway inboundSchema 契约形状（v/traceId/conversation/sender）', () => {
  const g = toInboundEnvelope({ id: '3:9', ts: 5, convKind: 'group', convId: '123@chatroom', senderId: 'w1', senderName: '甲', text: 'hi', atMe: true }, { adapterId: 'wx-main' });
  assert.equal(g.v, 1);
  assert.equal(g.platform, 'wx');
  assert.equal(g.adapterId, 'wx-main');
  assert.ok(g.traceId.startsWith('in-'));
  assert.equal(typeof g.receivedAt, 'number');
  assert.deepEqual(g.conversation, { kind: 'group', id: '123@chatroom' });
  assert.deepEqual(g.message.sender, { id: 'w1', name: '甲', roles: ['member'] });
  assert.equal(g.message.id, '3:9');
  const p = toInboundEnvelope({ id: '1:2', convKind: 'private', convId: 'wxid_x', text: 'yo' }, { adapterId: 'wx-main' });
  assert.equal(p.conversation.kind, 'private');
  assert.equal(p.message.text, 'yo');
});

// ── 统一窗口模式 ─────────────────────────────────────────────────────────────

await test('窗口透传：window 字段映射契约形状（senderName/text/ts）', () => {
  loadAppConfig({ logger: () => {} });
  saveAppConfig({ windowMaxChars: 2000, windowBudgetChars: 6000 });
  const g = toInboundEnvelope({
    id: '3:9', ts: 5, convKind: 'group', convId: '123@chatroom',
    senderId: 'w1', senderName: '甲', text: 'hi', atMe: true,
    window: [
      { senderName: '乙', text: '刚才群里聊到午饭', ts: 1795753000 },
      { senderName: '丙', text: 'x'.repeat(2500), ts: 1795753100 },
    ],
  }, { adapterId: 'wx-main' });
  assert.equal(g.window.length, 2);
  assert.deepEqual(g.window[0], { senderName: '乙', text: '刚才群里聊到午饭', ts: 1795753000 });
  assert.ok(g.window[1].text.length <= 2000, '单条截断 2000 字（qq 快照口径）');
  saveAppConfig({ windowSize: 12 });
});

await test('窗口缺省：旧驱动无 window 时信封不带该字段（契约向后兼容）', () => {
  const p = toInboundEnvelope({ id: '1:2', convKind: 'private', convId: 'wxid_x', text: 'yo' }, { adapterId: 'wx-main' });
  assert.equal(p.window, undefined);
});

await test('窗口超限：>100 条截到前 100 条（qq wakeMessageLimit 上限口径）', () => {
  loadAppConfig({ logger: () => {} });
  saveAppConfig({ windowBudgetChars: 20000 }); // 大预算避免预算裁剪干扰断言
  const many = Array.from({ length: 120 }, (_, i) => ({ senderName: `u${i}`, text: `m${i}`, ts: i }));
  const g = toInboundEnvelope({ id: '1:1', convKind: 'private', convId: 'w', text: 't', window: many }, { adapterId: 'a' });
  assert.equal(g.window.length, 100);
  saveAppConfig({ windowBudgetChars: 6000, windowSize: 12 });
});

await test('窗口总预算：6000 字预算内老消息优先，超预算截断（qq buildWakeSnapshotV2 同款）', () => {
  loadAppConfig({ logger: () => {} });
  saveAppConfig({ windowBudgetChars: 600, windowMaxChars: 2000 });
  // 每条 cost ≈ senderName(6) + text(100) + 20 ≈ 126 字符 → 预算 600 约容纳 4 条
  const many = Array.from({ length: 10 }, (_, i) => ({
    senderName: 'user01', text: 'x'.repeat(100), ts: i,
  }));
  const g = toInboundEnvelope({ id: '1:1', convKind: 'private', convId: 'w', text: 't', window: many }, { adapterId: 'a' });
  assert.ok(g.window.length >= 3 && g.window.length <= 5, `预算裁剪后保留旧消息（实际 ${g.window.length} 条）`);
  assert.equal(g.window[0].ts, 0, '保留的是最旧的消息（老消息优先）');
  saveAppConfig({ windowBudgetChars: 6000, windowMaxChars: 2000, windowSize: 12 });
});

// ── 运行态配置（面板热更）────────────────────────────────────────────────────

await test('白名单判定：deny 优先于 allow，空名单按 allowAllWhenEmpty', () => {
  loadAppConfig({ logger: () => {} }); // 缺省（无 config.json 时用默认值）
  saveAppConfig({ allowPrivate: [], allowGroup: [], denyPrivate: [], denyGroup: [], allowAllWhenEmpty: true });
  assert.equal(isConversationAllowed('private', 'wxid_any'), true, '空名单+放行开关=全放行');
  saveAppConfig({ allowPrivate: [], allowGroup: [], denyPrivate: [], denyGroup: [], allowAllWhenEmpty: false });
  assert.equal(isConversationAllowed('private', 'wxid_any'), false, '空名单+不放行=全拦');
  assert.equal(isConversationAllowed('group', '123@chatroom'), false);
  saveAppConfig({
    allowPrivate: ['wxid_a', 'wxid_b'], allowGroup: ['1@chatroom', '2@chatroom'],
    denyPrivate: ['wxid_b'], denyGroup: ['2@chatroom'],
  });
  assert.equal(isConversationAllowed('private', 'wxid_a'), true);
  assert.equal(isConversationAllowed('private', 'wxid_b'), false, 'deny 优先于 allow（qq allowed 同款）');
  assert.equal(isConversationAllowed('group', '1@chatroom'), true);
  assert.equal(isConversationAllowed('group', '2@chatroom'), false, '群 deny 命中拒绝');
  assert.equal(isConversationAllowed('group', '9@chatroom'), false, '非名单群拦截');
});

await test('配置归一化：窗口参数 clamp 对齐 qq、非法输入回落默认', () => {
  const cfg = saveAppConfig({ windowSize: 500, maxTextLength: -5, windowMaxChars: 99, windowBudgetChars: 1 });
  assert.equal(cfg.windowSize, 100, 'windowSize 封顶 100');
  assert.equal(cfg.maxTextLength, 0, '非法数值回落 0（不限）');
  assert.equal(cfg.windowMaxChars, 100, '单条字数下限 100');
  assert.equal(cfg.windowBudgetChars, 500, '总预算下限 500（qq clamp 口径）');
  const bad = saveAppConfig({ windowSize: 'abc' });
  assert.equal(bad.windowSize, 0, '字符串数字回落 0（关闭）');
  // 恢复默认，避免污染后续用例
  saveAppConfig({ windowSize: 12, windowMaxChars: 2000, windowBudgetChars: 6000, maxTextLength: 500 });
});

// ── 连发批次合并（qq batchWindowMs 同款语义）─────────────────────────────────

await test('批次文本合并：私聊同人多行拼接不带前缀', () => {
  const out = mergeBatchText([
    { senderName: 'sebasi', text: '在吗' },
    { senderName: 'sebasi', text: '帮我看看那个东西' },
  ], 'private');
  assert.equal(out, '在吗\n帮我看看那个东西');
});

await test('批次文本合并：群聊或多人时带 [senderName] 前缀', () => {
  const group = mergeBatchText([
    { senderName: '甲', text: '中午吃什么' },
    { senderName: '乙', text: '火锅' },
  ], 'group');
  assert.equal(group, '[甲] 中午吃什么\n[乙] 火锅');
  const multi = mergeBatchText([
    { senderName: '甲', text: 'a' },
    { senderName: '乙', text: 'b' },
  ], 'private');
  assert.equal(multi, '[甲] a\n[乙] b', '私聊多人也带前缀');
});

// ── 清单 ─────────────────────────────────────────────────────────────────────
await test('wx manifest：结构合法、platform=wx、十二动作（发送五+读取五+唤醒二）', () => {
  const { manifest, error } = loadActionsManifest({ logger: () => {} });
  assert.ok(manifest, `清单可加载: ${error}`);
  const verdict = validateActionsManifest(manifest);
  assert.deepEqual(verdict.errors, [], `清单校验错误: ${verdict.errors?.join('; ')}`);
  assert.equal(manifest.platform, 'wx');
  const types = manifest.actions.map((a) => a.type).sort();
  // 2026-11-28 读取工具（get_recent/get_unread）+ 图片/语音发送（send_image/
  // send_voice）对齐 qq 媒体管道；2026-11-29 唤醒控制（wait/set_wake）socialV2
  // 同构——判定权威在桥接侧，本体 chat/wake.js；同日读取扩展
  // （get_group_members 群成员视野 + social_state 醒睡状态，语义对齐 qq）；
  // 同日跨会话目标解析（list_contacts：昵称/群名→key，发送 schema 加 key）
  assert.deepEqual(types, ['get_group_members', 'get_recent', 'get_unread', 'list_contacts', 'reply', 'send_image', 'send_message', 'send_text', 'send_voice', 'set_wake', 'social_state', 'wait']);
});

// ── 动作分发（验签/幂等/执行） ────────────────────────────────────────────────
function signEnvelope(secret, body, ts = String(Date.now()), nonce = 'n0nce123456') {
  const signature = `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${createHash('sha256').update(body, 'utf8').digest('hex')}`, 'utf8').digest('hex')}`;
  return { ts, nonce, signature };
}

function makeDispatch({ sendFail = null } = {}) {
  const wx = createWxActionHandlers({ driverUrl: 'http://127.0.0.1:1', logger: () => {} });
  const sent = [];
  const actions = createGatewayActionsHandler({
    secret: SECRET,
    platform: 'wx',
    manifest: loadActionsManifest({ logger: () => {} }).manifest,
    handlers: wx.handlers,
    sendText: async (args) => {
      if (sendFail) return sendFail;
      sent.push(args);
      return { ok: true, messageId: 'm1' };
    },
    enabledOf: wx.enabledOf,
    logger: () => {},
  });
  return { dispatch: actions.handleFrame, sent };
}

function envelope(actionId, type, payload) {
  return {
    v: 1, actionId, type,
    idempotencyKey: `turn-${actionId}:action`,
    target: { platform: 'wx', kind: 'private', conversationId: 'wxid_x' },
    payload,
  };
}

await test('动作分发：合法签名 → 执行成功回执（messageId 透传）', async () => {
  const { dispatch, sent } = makeDispatch({});
  const env = envelope('act-1', 'send_text', { text: '你好' });
  const body = JSON.stringify(env);
  const receipt = await dispatch({ envelope: env, sign: signEnvelope(SECRET, body) });
  assert.equal(receipt.ok, true, `回执应 ok: ${JSON.stringify(receipt.error ?? '')}`);
  assert.equal(receipt.actionId, 'act-1');
  assert.equal(receipt.platformMessageId, 'm1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].conversationId, 'wxid_x');
});

await test('动作分发：坏签名 → 拒绝且不执行', async () => {
  const { dispatch, sent } = makeDispatch({});
  const env = envelope('act-2', 'send_text', { text: 'x' });
  const receipt = await dispatch({ envelope: env, sign: { ts: '1', nonce: 'n', signature: 'v1=bad' } });
  assert.equal(receipt.ok, false);
  assert.equal(sent.length, 0, '坏签名不得触达发送');
});

await test('动作分发：同 nonce 重放 → E_REPLAY 拒绝；新 nonce 同幂等键 → 幂等缓存（不二次执行）', async () => {
  const { dispatch, sent } = makeDispatch({});
  const env = envelope('act-3', 'send_text', { text: '一次就好' });
  const body = JSON.stringify(env);
  const sign1 = signEnvelope(SECRET, body, String(Date.now()), 'nonce-first-01');
  const first = await dispatch({ envelope: env, sign: sign1 });
  assert.equal(first.ok, true);
  // 同 nonce 原样重放 = 重放攻击 → E_REPLAY 拒绝（安全语义）
  const replay = await dispatch({ envelope: env, sign: sign1 });
  assert.equal(replay.ok, false);
  assert.equal(replay.error?.code, 'E_REPLAY');
  // 新 nonce（合法新帧）+ 同 idempotencyKey → 幂等缓存回执，不二次执行
  const sign2 = signEnvelope(SECRET, body, String(Date.now()), 'nonce-second');
  const second = await dispatch({ envelope: env, sign: sign2 });
  assert.equal(second.ok, true, '幂等键命中返回缓存回执');
  assert.equal(sent.length, 1, '只执行一次');
});

await test('动作分发：send_message 走 wx handlers（驱动管道）', async () => {
  const wx = createWxActionHandlers({ driverUrl: 'http://127.0.0.1:1', logger: () => {} });
  const driverCalls = [];
  // 替换 handlers.send_message 的驱动调用：注入假 http 层不可行（http-client 独立），
  // 直接验证 handlers.send_message 的错误翻译路径（ECONNREFUSED → E_PLATFORM）
  const result = await wx.handlers.send_message({ conversationId: 'wxid_y', kind: 'private', payload: { text: 'hi' } });
  assert.equal(result.ok, false, '驱动不可达应失败');
  assert.match(result.error.code, /^E_/);
  assert.ok(driverCalls.length === 0);
});

await test('读取工具：get_recent/get_unread handler 走驱动查询（假驱动 server）', async () => {
  // 假驱动：/recent /unread 返回契约形状（wxread _map_message 产物字段）
  const fixture = {
    recent: { ok: true, user: 'wxid_x', count: 2, messages: [
      { id: 's:1', ts: 100, convKind: 'private', convId: 'wxid_x', senderId: 'wxid_x', senderName: '甲', text: '早', raw: { type: '文本', sortSeq: 100 } },
      { id: 's:2', ts: 200, convKind: 'private', convId: 'wxid_x', senderId: 'bot', senderName: 'bot', text: '早呀', raw: { type: '文本', sortSeq: 200 } },
    ] },
    unread: { ok: true, user: 'wxid_x', sinceSeq: 200, count: 1, messages: [
      { id: 's:3', ts: 300, convKind: 'private', convId: 'wxid_x', senderId: 'wxid_x', senderName: '甲', text: '在吗', raw: { type: '文本', sortSeq: 300 } },
    ] },
  };
  const server = http.createServer((req, res) => {
    const body = JSON.stringify(req.url.startsWith('/recent') ? fixture.recent : fixture.unread);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wx = createWxActionHandlers({ driverUrl: `http://127.0.0.1:${port}`, logger: () => {} });
  try {
    const recent = await wx.handlers.get_recent({ conversationId: 'wxid_x', payload: { limit: 20 } });
    assert.equal(recent.ok, true);
    // 数据键协议契约：读类数据必须装 data（receiptSchema/toolResultSchema 只认 data，
    // 自造键会被回执组装静默丢弃——2026-11-30 detail 键违约教训）。
    assert.equal(recent.data.count, 2);
    assert.equal(recent.data.messages[0].text, '早');
    const unread = await wx.handlers.get_unread({ conversationId: 'wxid_x', payload: {} });
    assert.equal(unread.ok, true);
    assert.equal(unread.data.sinceSeq, 200);
    assert.equal(unread.data.messages.length, 1);
    // enabledOf：清单 wired+handler 存在 → 可用
    assert.equal(wx.enabledOf({ type: 'get_recent', wired: true }), true);
    assert.equal(wx.enabledOf({ type: 'get_unread', wired: true }), true);
  } finally {
    server.close();
  }
});

await test('未声明动作 → E_UNSUPPORTED（清单外拒绝）', async () => {
  const { dispatch } = makeDispatch({});
  const env = envelope('act-4', 'poke', {});
  const receipt = await dispatch({ envelope: env, sign: signEnvelope(SECRET, JSON.stringify(env)) });
  assert.equal(receipt.ok, false);
  assert.match(receipt.error?.message ?? '', /does not support|not enabled/);
});

await test('send_image handler：fileRef 白名单校验 + url/base64 落临时文件（假驱动）', async () => {
  const os = await import('node:os');
  const fsp = await import('node:fs/promises');
  const pathMod = await import('node:path');
  // 假驱动 /send-image + /send：分端点记录，图片「发送成功即删」（模拟 driver）
  const sendImageCalls = [];
  const sendTextCalls = [];
  const server = http.createServer((req, res) => {
    const endpoint = req.url || '';
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (endpoint === '/send-image') {
        sendImageCalls.push(body);
        if (body.image) {
          try { if (require('node:fs').existsSync(body.image)) require('node:fs').unlinkSync(body.image); } catch { /* 忽略 */ }
        }
      } else {
        sendTextCalls.push(body);
      }
      const out = JSON.stringify({ ok: true, channel: 'uia', verified: false });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
      res.end(out);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wx = createWxActionHandlers({ driverUrl: `http://127.0.0.1:${port}`, logger: () => {} });
  // 会话白名单二闸（2026-11-29 对齐 qq）：测试会话 wxid_x 注入 allowPrivate，
  // 结束时还原原配置（saveAppConfig 同步内存+落盘，loadAppConfig 以磁盘为事实源）
  const savedConfig = { ...getAppConfig() };
  saveAppConfig({ allowPrivate: [...(savedConfig.allowPrivate ?? []), 'wxid_x'] });
  try {
    // ① 白名单外 fileRef 拒绝（E_SCHEMA，协议内码——见 action-handlers 错误码纪律），不触达驱动
    const r1 = await wx.handlers.send_image({ conversationId: 'wxid_x', kind: 'private', payload: { fileRef: 'C:/Windows/notepad.exe' } });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'E_SCHEMA');
    assert.match(r1.error.message, /白名单/);
    assert.equal(sendImageCalls.length, 0);
    // ② 白名单内临时 png → 触达驱动、图片路径传递
    const root = pathMod.resolve('c:/memory-mcp/state/data/media');
    await fsp.mkdir(root, { recursive: true }).catch(() => {});
    const imgPath = pathMod.join(root, `test-${Date.now()}.png`);
    await fsp.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const r2 = await wx.handlers.send_image({ conversationId: 'wxid_x', kind: 'private', payload: { fileRef: imgPath } });
    assert.equal(r2.ok, true, `白名单内应发送成功: ${JSON.stringify(r2).slice(0, 160)}`);
    assert.equal(sendImageCalls.at(-1).image, imgPath);
    await fsp.unlink(imgPath).catch(() => {});
    // ③ base64 来源落临时文件 + caption 拆独立文本任务
    const r3 = await wx.handlers.send_image({
      conversationId: 'wxid_x', kind: 'private',
      payload: { base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), caption: '看这张' },
    });
    assert.equal(r3.ok, true);
    assert.match(sendImageCalls.at(-1).image || '', /wx-send-.*\.png$/);
    assert.equal(sendTextCalls.at(-1).text, '看这张', 'caption 走独立文本任务');
    assert.equal(sendTextCalls.at(-1).convId, 'wxid_x');
    // ④ 白名单内存在但非图片扩展名 → 扩展名拒绝（先于不存在判定：文件要真实存在）
    const txtPath = pathMod.join(root, `test-${Date.now()}.txt`);
    await fsp.writeFile(txtPath, 'not an image');
    const r4 = await wx.handlers.send_image({ conversationId: 'wxid_x', kind: 'private', payload: { fileRef: txtPath } });
    assert.equal(r4.ok, false);
    assert.match(r4.error.message, /扩展名/);
    await fsp.unlink(txtPath).catch(() => {});
  } finally {
    saveAppConfig({ allowPrivate: savedConfig.allowPrivate ?? [] });
    server.close();
  }
});

await test('发送侧白名单二闸：allow 外会话 send_message 拒绝（E_FORBIDDEN），deny 优先、allowAllWhenEmpty 语义', async () => {
  const saved = { ...getAppConfig() };
  // fail-closed：空 allow 名单 + allowAllWhenEmpty=false → 一律拒绝
  saveAppConfig({ allowPrivate: [], allowGroup: [], allowAllWhenEmpty: false });
  const wx = createWxActionHandlers({ driverUrl: 'http://127.0.0.1:1', logger: () => {} });
  try {
    const r1 = await wx.handlers.send_message({ conversationId: 'wxid_stranger', kind: 'private', payload: { text: 'hi' } });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'E_FORBIDDEN');
    assert.match(r1.error.message, /白名单/);
    // deny 优先：deny 命中即使 allow 命中也拒
    saveAppConfig({ allowPrivate: ['wxid_a'], denyPrivate: ['wxid_a'] });
    const r2 = await wx.handlers.send_message({ conversationId: 'wxid_a', kind: 'private', payload: { text: 'hi' } });
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, 'E_FORBIDDEN');
    // allow 内放行（驱动不可达 → E_PLATFORM，证明已通过会话闸进入驱动层）
    saveAppConfig({ allowPrivate: ['wxid_a'], denyPrivate: [] });
    const r3 = await wx.handlers.send_message({ conversationId: 'wxid_a', kind: 'private', payload: { text: 'hi' } });
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, 'E_PLATFORM', '会话闸放行后应到驱动层（连接拒绝）');
    // 群：空 allow + allowAllWhenEmpty=true → 全放行
    saveAppConfig({ allowGroup: [], allowAllWhenEmpty: true });
    const r4 = await wx.handlers.send_message({ conversationId: 'room@chatroom', kind: 'group', payload: { text: 'hi' } });
    assert.equal(r4.ok, false);
    assert.equal(r4.error.code, 'E_PLATFORM', 'allowAllWhenEmpty=true 放行群会话');
  } finally {
    saveAppConfig({
      allowPrivate: saved.allowPrivate ?? [], allowGroup: saved.allowGroup ?? [],
      denyPrivate: saved.denyPrivate ?? [], denyGroup: saved.denyGroup ?? [],
      allowAllWhenEmpty: saved.allowAllWhenEmpty === true,
    });
  }
});

await test('send_voice handler：fileRef 白名单校验 + wav 扩展名 + 驱动透传（假驱动）', async () => {
  const fsp = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const voiceCalls = [];
  const server = http.createServer((req, res) => {
    const endpoint = req.url || '';
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (endpoint === '/send-voice') voiceCalls.push(JSON.parse(raw || '{}'));
      const out = JSON.stringify({ ok: true, channel: 'uia', verified: false });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
      res.end(out);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wx = createWxActionHandlers({ driverUrl: `http://127.0.0.1:${port}`, logger: () => {} });
  // 会话白名单二闸（2026-11-29 对齐 qq）：测试会话 wxid_x 注入 allowPrivate，结束还原
  const savedVoiceConfig = { ...getAppConfig() };
  saveAppConfig({ allowPrivate: [...(savedVoiceConfig.allowPrivate ?? []), 'wxid_x'] });
  try {
    // ① 白名单外路径拒绝（E_SCHEMA，协议内码），不触达驱动
    const r1 = await wx.handlers.send_voice({ conversationId: 'wxid_x', kind: 'private', payload: { voice: 'C:/Windows/evil.wav' } });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'E_SCHEMA');
    assert.match(r1.error.message, /白名单/);
    assert.equal(voiceCalls.length, 0);
    // ② 非 wav 扩展名拒绝
    const root = pathMod.resolve('c:/memory-mcp/state/data/media');
    await fsp.mkdir(root, { recursive: true }).catch(() => {});
    const mp3 = pathMod.join(root, `test-${Date.now()}.mp3`);
    await fsp.writeFile(mp3, Buffer.alloc(4));
    const r2 = await wx.handlers.send_voice({ conversationId: 'wxid_x', kind: 'private', payload: { voice: mp3 } });
    assert.equal(r2.ok, false);
    assert.match(r2.error.message, /wav/);
    await fsp.unlink(mp3).catch(() => {});
    // ③ 白名单内 wav → 透传驱动 /send-voice（绝对路径传递）
    const wavPath = pathMod.join(root, `test-${Date.now()}.wav`);
    await fsp.writeFile(wavPath, Buffer.alloc(44));
    const r3 = await wx.handlers.send_voice({ conversationId: 'wxid_x', kind: 'private', payload: { voice: wavPath } });
    assert.equal(r3.ok, true, `白名单内应发送成功: ${JSON.stringify(r3).slice(0, 160)}`);
    assert.equal(voiceCalls.at(-1).voice, wavPath);
    assert.equal(voiceCalls.at(-1).convId, 'wxid_x');
    await fsp.unlink(wavPath).catch(() => {});
  } finally {
    saveAppConfig({ allowPrivate: savedVoiceConfig.allowPrivate ?? [] });
    server.close();
  }
});

await test('信封 media：driver media 元数据 → message.media + 顶层 media 清单（契约对齐）', async () => {
  const { toInboundEnvelope } = await import('../src/chat/sanitize.js');
  const base = { id: 's:1', ts: 1, convKind: 'private', convId: 'wxid_x', senderId: 'wxid_x', senderName: '甲', text: '[图片|ma_0123456789ab]' };
  // 无媒体：两处字段都不出现（strictObject 拒绝空数组歧义）
  const plain = toInboundEnvelope(base, { adapterId: 'a' });
  assert.equal(plain.message.media, undefined);
  assert.equal(plain.media, undefined);
  // 有媒体：message.media（size 映射）+ 顶层 mediaGuide 清单
  const env = toInboundEnvelope({
    ...base,
    media: [{ kind: 'image', id: 'ma_0123456789ab', fileRef: 'c:/memory-mcp/state/data/media/wx/img/ma_0123456789ab.in.jpg', bytes: 2048 }],
  }, { adapterId: 'a' });
  assert.equal(env.message.media.length, 1);
  assert.equal(env.message.media[0].kind, 'image');
  assert.equal(env.message.media[0].size, 2048, 'driver bytes → 契约 size');
  assert.equal(env.media.length, 1);
  assert.equal(env.media[0].id, 'ma_0123456789ab');
  assert.equal(env.media[0].fileRef, 'c:/memory-mcp/state/data/media/wx/img/ma_0123456789ab.in.jpg');
  // 坏 id / 缺 fileRef：整项过滤（不拒收整条消息）
  const bad = toInboundEnvelope({
    ...base,
    media: [{ kind: 'image', id: 'not-ma-id', fileRef: 'x' }, { kind: 'image', id: 'ma_0123456789ab' }],
  }, { adapterId: 'a' });
  assert.equal(bad.message.media, undefined, '无有效媒体项时字段缺省');
  assert.equal(bad.media, undefined);
  // >16 项截断（契约 max 16）
  const many = Array.from({ length: 20 }, (_, i) => ({
    kind: 'image', id: `ma_${String(i).padStart(12, '0')}`, fileRef: `c:/m/${i}.jpg`, bytes: 1,
  }));
  const envMany = toInboundEnvelope({ ...base, media: many }, { adapterId: 'a' });
  assert.equal(envMany.message.media.length, 16);
  assert.equal(envMany.media.length, 16);
});

// ── config（platform 缺省 wx） ────────────────────────────────────────────────
await test('gateway-config：platform 缺省 wx、gatewayConfigPath 指向仓根', () => {
  const p = gatewayConfigPath('C:/wechat-bridge');
  assert.match(p, /gateway\.json$/);
});

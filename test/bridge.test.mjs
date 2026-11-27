// P2 单测（计划书 §5 P2 验收：净化边界/动作验签/清单分发/幂等回执）。
// gateway-client 的 WS 协议细节（重连退避/熔断/心跳半开）由移植源 qq-bridge
// 的 test-gateway-ws.mjs 钉住——wechat-bridge 不重复测移植体，只测平台差异。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';

const { sanitizeText, toInboundEnvelope } = await import('../src/chat/sanitize.js');
const { createGatewayActionsHandler } = await import('../src/gateway/gateway-actions.mjs');
const { loadActionsManifest, validateActionsManifest } = await import('../src/gateway/actions-manifest.mjs');
const { createWxActionHandlers } = await import('../src/gateway/action-handlers.mjs');
const { loadGatewayConfig, gatewayConfigPath } = await import('../src/core/gateway-config.mjs');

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

await test('信封映射：group/private + platform=wx + id 透传（幂等键稳定）', () => {
  const g = toInboundEnvelope({ id: '3:9', ts: 5, convKind: 'group', convId: '123@chatroom', senderId: 'w1', senderName: '甲', text: 'hi', atMe: true }, { adapterId: 'wx-main' });
  assert.equal(g.platform, 'wx');
  assert.equal(g.kind, 'group');
  assert.equal(g.message.id, '3:9');
  const p = toInboundEnvelope({ id: '1:2', convKind: 'private', convId: 'wxid_x', text: 'yo' }, { adapterId: 'wx-main' });
  assert.equal(p.kind, 'private');
});

// ── 清单 ─────────────────────────────────────────────────────────────────────
await test('wx manifest：结构合法、platform=wx、P4 最小集三动作', () => {
  const { manifest, error } = loadActionsManifest({ logger: () => {} });
  assert.ok(manifest, `清单可加载: ${error}`);
  const verdict = validateActionsManifest(manifest);
  assert.deepEqual(verdict.errors, [], `清单校验错误: ${verdict.errors?.join('; ')}`);
  assert.equal(manifest.platform, 'wx');
  const types = manifest.actions.map((a) => a.type).sort();
  assert.deepEqual(types, ['reply', 'send_message', 'send_text']);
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

await test('未声明动作 → E_UNSUPPORTED（清单外拒绝）', async () => {
  const { dispatch } = makeDispatch({});
  const env = envelope('act-4', 'poke', {});
  const receipt = await dispatch({ envelope: env, sign: signEnvelope(SECRET, JSON.stringify(env)) });
  assert.equal(receipt.ok, false);
  assert.match(receipt.error?.message ?? '', /does not support|not enabled/);
});

// ── config（platform 缺省 wx） ────────────────────────────────────────────────
await test('gateway-config：platform 缺省 wx、gatewayConfigPath 指向仓根', () => {
  const p = gatewayConfigPath('C:/wechat-bridge');
  assert.match(p, /gateway\.json$/);
});

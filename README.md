# wechat-bridge — 微信个人号接入 DSH（混合架构）

> 方案文档：`c:/agent-gateway/docs/plans/wechat-dsh-bridge-plan.md`（评审修订版 v2）
> 路线：微信 4.x 自动化（wechatauto-replica 1.3.0.1，实测微信 4.2.0.x）
> 形态：Python 薄驱动进程（本机回环仅 2 个接口）+ Node bridge 主仓（对标 qq-bridge 的 gateway 契约）

## 分层（与 qq-bridge monorepo 同构）

```
微信 4.x 客户端
  ↑↓ DB 解密读 / 零焦点窗口写
driver/（Python 薄驱动：GET /messages?since= + POST /send，仅回环）
  ↑
src/（Node bridge：HMAC WS 握手 + 信封净化 + 动作幂等 + busy 租约）
  ↑
agent-gateway（wx 平台已预留）→ mcp-bus → DSH
```

## 目录

- `spike/` — **P0 可行性 spike**（当前阶段）：门槛一读 DB / 门槛二发文件传输助手 / 锁屏加测；`RUNBOOK.md` 含止损判定
- `driver/` — P1：Python 薄驱动进程（server.py / wxread.py / wxsend.py）
- `src/` — P2：Node bridge 主仓
- `dsh/wx/agent-presets/wx-chat/` — P5：DSH 预设
- `state/` `test/` `scripts/` `docs/`

## 安全纪律（硬性）

1. **只用小号 + 测试群**——个人号自动化违反微信用户协议，存在封号风险；不群发、不营销、不加人
2. **发送限频 ≥10s/条**；群聊 @ 唤醒 + 群白名单 + 冷却限频（cooldownSec 30-60 / maxRepliesPerHour 20-30）
3. **仅回环**：driver 接口只监听 127.0.1；secret 类文件 0600
4. **日志脱敏**：消息正文不落 bridge 日志（只有 traceId/长度/通道）
5. **运行时不手动操作微信窗口**（发送通道依赖窗口状态；锁屏语义见 RUNBOOK）
6. **止损门槛**：P0 任一门槛真机不可行 → 停止 UI 路线，回退评估企业微信 API

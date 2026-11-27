# P0 可行性 Spike 实测手册

> 依据：`c:/agent-gateway/docs/plans/wechat-dsh-bridge-plan.md` P0 定义
> 驱动库：wechatauto-replica **1.3.0.1**（import 名 `wechatauto`）· Python 3.14.3 · 目标微信 **4.2.0.x**
> 纪律：全程只发**文件传输助手**（无第三方风险面）；小号；不碰 qq-bridge/gateway 任何文件

## 0. Python 环境

```cmd
set PY=C:\Users\user\.workbuddy\binaries\python\versions\3.14.3\python.exe
%PY% --version
```

（工具池无 3.12，取 3.14.3；库声明 3.9+，全部依赖已装成——若运行遇编译依赖问题回报调整）

## 1. 前置检查清单

- [ ] 微信已升级 **4.2.0.x** 并登录**小号**
- [ ] 微信窗口未最小化到不响应状态（首次发送前让窗口在前台响应一次——UIA gate 初始化）
- [ ] 记录微信版本号：微信「设置 → 关于微信」，填入下方记录模板
- [ ] 已给**文件传输助手**发过至少一条消息（有 DB 数据可回读）

## 2. 门槛一：DB 解密读（收消息通道）

```cmd
cd c:\wechat-bridge\spike
%PY% spike_read.py            # 自动选第一个群；或 %PY% spike_read.py --who 群名
```

**通过标准**：`SUMMARY` 行 `"ok": true` + `"group_message_read": true` + 消息内容可读
**记录**：`init_seconds`（密钥提取+解密耗时——P1 轮询周期设计依据）

## 3. 门槛二：发送通道（发文件传输助手 + 回读）

```cmd
%PY% spike_send.py
```

**通过标准**：`"ok": true`（verify=True 已 DB 回读确认）
**重点观察**：`"stole_foreground"` —— `true`=发送需激活微信窗口（抢前台）；`false`=零焦点
**记录**：`seconds`（时延）、抢前台结论、失败时 WxResponse 中的原因码

## 4. 加测：真锁屏发送

```cmd
%PY% spike_lockscreen.py --wait 30
```

**操作**：回车后 30 秒内按 **Win+L** 锁屏，等脚本在锁屏下跑完，解锁看结果。
**判定**：`"ok": true` → 真锁屏可发（零焦点/后台通道存活）；失败记录原因码。

## 5. 实测记录（2026-11-23，微信 4.2.0.53 / 库 1.3.0.1 / Python 3.14.3，小号 DS_肥鱼bot）

| 项 | 结果 | 数据 |
|---|---|---|
门槛一（读） | ✅ **通过** | 私聊读通（filehelper 回读内容/时间戳一致）；初始化首跑 10.4s（含密钥提取），二次 0.7s（密钥缓存）——**P1 轮询周期设计依据：读的开销可忽略** |
门槛二（发） | ✅ **通过** | 首次 27.1s（UIA gate 激活+坐标校准），二次 **6.3s**；`verify=True` DB 回读确认；**抢前台=是**（发送需激活微信窗口） |
锁屏加测 | ❌ **失败（原因码明确）** | `RuntimeError: 屏幕截图失败：screen grab failed`（secure desktop 下 OCR 不可用）+ UIA gate 校准失联（绑 PID，锁屏下无法重新激活）+ 键盘降级无效——**真锁屏不可发，与架构预判一致** |

**P0 结论：收发两通道可行性成立（私聊口径），P1 按「发送抢前台 + A 模式运维基线」设计。**
运维基线：**A 模式**——系统设置「接通电源时永不自动锁屏/永不睡眠」+ 关显示器（观感等效锁屏）。
待补验：群消息读取（小号建测试群后跑 `spike_read.py --who 群名`；私聊已通，群消息同 DB 路径仅多 sender 前缀，风险极低）。

## 5.1 记录模板（留存格式，后续版本升级复测时填写）

```
日期：            微信版本：4.2.0.__
门槛一（读）：     ok=__  init_seconds=__  群消息可读=__  备注：
门槛二（发）：     ok=__  seconds=__  抢前台=__  通道/原因码：
锁屏加测：        ok=__  原因码：             备注：
```

## 6. 止损判定

| 结果 | 决策 |
|---|---|
门槛一失败（解密读不可行） | **UI 路线核心价值失守 → 止损**，回退评估企业微信 API |
门槛一通过、门槛二失败（原因码明确） | 收-only 模式评估（读进 DSH、发人工）或直接企微路线 |
门槛二通过但**抢前台** | 接受「发送瞬间抢前台」语义 → **A 模式（禁自动锁屏+关显示器）为运维基线**，P1 驱动加发送队列错峰 |
门槛二通过且锁屏可发 | 最佳情况：真锁屏全可用，运维约束消除 |
任一通道因 UI 布局原因码失败 | 先查库 issue/更新（作者周日维护）；确认无适配再按上表止损 |

## 7. 已知机制备忘（来自库源码核实）

- 发送主通道 = **激活窗口 + 坐标 + OCR + 剪贴板粘贴**（`WeChatGUI.send_msg`）；`verify=True` 自动 DB 读回（sender_id=2）
- 微信升级/重登后 DB 密钥变化——库自动重扫（`WeChatDB()` 初始化时）
- UIA accessibility gate 被微信重启清零——库按原因码自愈，但首次发送前需窗口前台响应一次
- 收消息 = 磁盘 DB 解密读，**与桌面/锁屏状态无关**（收永远可用）

## 10. 统一窗口模式与控制台（2026-11-27）

### 窗口快照（私聊+群聊统一）

- 每条上行消息附带同会话最近 N 条上下文（envelope.window，gateway 契约 strictObject；
  先升级 gateway 再升级 bridge/driver，新旧任意组合不拒收）
- N 由 bridge 每轮 poll 经 /messages?windowSize=N 传驱动（0 = 关闭）；驱动侧封顶 10
- gateway 在 prompt 注入「会话最近上下文」块（fallbackPrompt，protocol 令牌仍强制殿后）

### 控制台

- http://127.0.0.1:3200（WX_CONSOLE_PORT 可覆盖）；token 见 state/console-token
- 设置项：windowSize / 私聊白名单 / 群白名单 / 空名单放行 / 单条最大字数
- 保存即生效（config.json 原子写 + 内存热更），无需重启

### 白名单语义

- 名单非空：仅名单内会话上行（群在驱动侧还有 @机器人 预过滤叠加）
- 名单为空：llowAllWhenEmpty=true 全放行（现状默认）；false 全拦

### 运营注意

- UIA 发送通道要求微信主窗口可见（A 模式：禁自动锁屏+关显示器保持）；
  wxLogin:true 但 uiaReady:false = 窗口不可见，发送将报
  未找到微信主窗口（消息上行/记忆不受影响）
- 群发送回读校验暂未启用（wechatauto 群口径未实测）；驱动对群发送返回
  erifySkipped: "group" 标注，发送链不受阻

## 11. wx↔qq 两桥功能核对表（2026-11-28 对齐后）

| 功能 | qq 权威值/机制 | wx 实现 | 状态 |
|---|---|---|---|
| 窗口条数 | 唤醒快照 12 条（clamp [1,100]） | windowSize 默认 12，clamp [0,100] | ✅ 对齐 |
| 单条截断 | 快照条目 2000 字 | windowMaxChars=2000（驱动+信封双层） | ✅ 对齐 |
| 总预算 | wakeMaxChars=6000，老消息优先累加超停 | windowBudgetChars=6000 同款算法 | ✅ 对齐 |
| 快照呈现 | HH:MM 本地钟（跨天 MM-DD）+ago 分档+now | gateway 注入同款格式（修复 UTC 偏差） | ✅ 对齐 |
| 合并窗口 | batchWindowMs=8000，定时器不重置 | bridge 侧 8s 缓冲合并（qq scheduleWakeV2 同款） | ✅ 对齐 |
| 合并生效面 | 会话级 confirmedBy 一票否决（qq 已修：面板保存全量补写） | bridge 侧缓冲天然全量生效 | ✅ |
| 回环防护 | self_id 硬过滤 | senderId==bot_username 过滤 | ✅ 对齐 |
| 事件去重 | 10min/5000 条 + gateway 幂等 | gateway message.id 幂等 + deduped 观测 | ✅ 等价 |
| 发送限频 | 8/分、60/时、单条 500 字、burst 8 条 | 驱动 throttler + maxTextLength=500 | ✅ 对齐 |
| 白名单 | allow/deny 两层（deny 优先）；allowAllWhenEmpty 默认 false | allowPrivate/Group+denyPrivate/Group；allowAllWhenEmpty 默认 true | ⚠️ 默认值差异（wx 单用户私用保守 true，README 标注） |
| 死参数清理 | noActionLimit/maxWakeConfigReminders/contextWindow/recommendedHint 控件已删 | wx 面板参数均有消费 | ✅ |
| 表情包 | sticker 2026-11-28 全量退役（认知走 memory-mcp） | 从未实现（无遗留） | ✅ |
| qq 独有不做 | 语音库/proactive/wait 沉睡/管理命令 /reset /new /status | 架构不同，明确不做 | 📌 口径 |

排障口径：window=无 → 看 driver.log「窗口采集」行（window_size 与采集条数）；
消息不合并 → bridge.log 是否 batch(N条)，qq 侧看面板合并窗口是否已同步到会话。

## 12. wx↔qq 复刻完整度收尾（2026-11-28 第二轮）

| 项 | 状态 | 说明 |
|---|---|---|
| 窗口契约上限 | ✅ 修复 P0 | gateway contracts window 上限 200字/10条 → 8000字/100条（与桥 clamp 对齐）；旧上限会把 12条×2000字 上行整条 E_SCHEMA 拒收且桥按毒丸丢消息 |
| allowAllWhenEmpty | ✅ 对齐 qq | 默认 false（fail-closed）：空名单全拒，面板勾选才放行 |
| 读取工具 | ✅ 新增 | chat_wx_get_recent / chat_wx_get_unread（驱动 /recent /unread 只读端点 → 桥清单+handlers → gateway passthrough 五动作装配） |
| owner 管理命令 | ✅ 新增 | ownerWxid 配置；/reset（清网关镜像+丢在途批次+重声明唤醒）/status（驱动/网关/窗口/白名单/批次摘要）/help；命令通道独立于白名单，不上行，水位照常推进 |
| 控制台会话管理 | ✅ 新增 | /api/sessions（网关镜像列表）/api/wake（合成 kind=event 立即唤醒）/api/reset；面板会话表格（未读/唤醒模式/预写状态 + 唤醒/预写/重置按钮） |
| bootstrap 初始提示词 | ✅ 新增 | mailbox per-session 预写（≤2000 字），网关首轮 turn 注入一次，prompt 送达才落标记；reset 保留预写（qq initial-prompts 同语义） |
| GATEWAY_STATE | ✅ 开启 | gateway 进程 env GATEWAY_STATE=on 重启（此前一直 off，qq 桥镜像上报被降噪吞掉；wx 管理面依赖 mailbox 必须开） |
| driver 环境重建 | ✅ | 原 Python 3.14 临时 venv 已不在；Python310 + wechatauto-replica==1.3.0.1 重建，/health 新增 botWxid 字段 |
| 仍不做（平台/架构限制） | 📌 | AI 自管唤醒体系（wait/set_wake/proactive/mark_read/social_state）、真引用/@/poke/语音库、图片发送（UIA 剪贴板方案待验证） |

实测待办：微信 PC 客户端开窗（当前 uiaReady=false）后发消息验证——窗口注入（12条×2000字不再被拒）、/status 命令、面板会话表格出现记录、get_recent 工具调用。

## 13. 图片能力全链路（2026-11-28 第三轮，对齐 qq 媒体管道）

| 链路 | 状态 | 说明 |
|---|---|---|
| 接收图片（识别） | ✅ 真机待确认 | wxread `_extract_image`：WeChatDB 图片行 → MediaDownloader.download_image(tier=best，只读本机) 解密 → `media/wx/img/ma_<id>.in.<ext>` 内容寻址落盘（qq mediaIdFromHash 同规则）→ text 嵌 `[图片\|ma_xxx]` 占位符（与 memory-mcp MEDIA_PLACEHOLDER_RE 同源）→ 信封 message.media + 顶层 mediaGuide 清单 → 网关 memory-ingest 登记记忆层 → DSH 经 chat_media_describe 看图。失败一律降级 `[图片]` 文本 |
| 发送图片 | ✅ 真机闭环 | chat_image_send → gateway media-send convertSend（wx 分支，与 qq 共用 image 转换）→ 桥 send_image（fileRef 白名单 mediaFileRoots / https url / base64 三源归一 + caption 独立文本）→ driver /send-image → **CF_DIB 位图剪贴板**（`_BitmapPasteChat` 覆写 copy_files_to_clipboard——库默认 CF_HDROP 实测发成文件卡片，位图才是图片气泡）→ 真机闭环验证（type=图片 → 解密 → ma_ 落盘） |
| 装配 | ✅ | wx 六动作（发送四+读取两）→ 6 tools；gateway contracts media 契约通用无需改动 |
| 预设 | ✅ | wx-chat agent.cordis.yml：占位符口径（chat_media_describe 看图）+ chat_image_send 协议 |
| 已知限制 | 📌 | 图片解密依赖密钥缓存（首图可能触发内存扫描秒级）；本机无 .dat 档（对方发图未点开）时收不到原图（tier=best 降缩略图）；GIF 动图发送取首帧（位图无动图语义）；图片 DB 回读校验未启用（sender_id=2 文本口径，待验） |

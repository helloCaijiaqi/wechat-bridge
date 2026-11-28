# 语音链路收尾脚本（2026-11-28）：清理 spike 临时文件 + 重启三进程 + 两仓提交
# 一次性脚本，执行后可删除。

# 1) 清理 spike 临时产物
Remove-Item C:\wechat-bridge\spike\probe-voice-button.py -Force -ErrorAction SilentlyContinue
Remove-Item C:\wechat-bridge\spike\wx-voice-*.png -Force -ErrorAction SilentlyContinue
Remove-Item C:\wechat-bridge\spike\wx-voice-tone.wav -Force -ErrorAction SilentlyContinue
Remove-Item C:\wechat-bridge\spike\.voice-stage -Recurse -Force -ErrorAction SilentlyContinue
Write-Output '[1] spike 临时文件已清理'

# 2) 重启三进程（gateway 7190 / driver 8377 / bridge 3200）
$ports = @(7190, 8377, 3200)
foreach ($p in $ports) {
  $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }
}
Start-Sleep 4

Start-Process 'C:\Users\user\AppData\Local\Programs\Python\Python310\python.exe' `
  -ArgumentList 'server.py' -WorkingDirectory C:\wechat-bridge\driver -WindowStyle Hidden `
  -RedirectStandardOutput C:\wechat-bridge\state\driver-run.out -RedirectStandardError C:\wechat-bridge\state\driver-err.out
Start-Process 'C:\DeepSeekHarness\node\node.exe' `
  -ArgumentList 'src/bridge.js' -WorkingDirectory C:\wechat-bridge -WindowStyle Hidden `
  -RedirectStandardOutput C:\wechat-bridge\state\bridge-run.out -RedirectStandardError C:\wechat-bridge\state\bridge-err.out
Start-Process 'C:\DeepSeekHarness\node\node.exe' `
  -ArgumentList 'src/server.mjs' -WorkingDirectory C:\agent-gateway -WindowStyle Hidden `
  -RedirectStandardOutput C:\agent-gateway\gateway-run.log -RedirectStandardError C:\agent-gateway\gateway-err.log
Start-Sleep 12

foreach ($p in $ports) {
  $ok = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  Write-Output ("[2] 端口 {0}: {1}" -f $p, $(if ($ok) { 'online' } else { 'DOWN' }))
}

# 3) 两仓提交
Set-Location C:\wechat-bridge
git add -A
git -c user.name='helloCaijiaqi' -c user.email='helloCaijiaqi@users.noreply.github.com' commit -m @'
feat(voice): 语音能力全链路（接收 ASR 对齐 qq + 发送 VB-Cable 注入语音气泡）

接收链（AI 听语音）：
- driver wxread _extract_voice：MediaDownloader.download_voice(to_wav=True)
  （SILK 明文流无需解密，silkdec.exe 包内自带转 24kHz WAV）→ ma_ 内容寻址
  落盘 media/wx/audio/[语音|ma_xxx] 占位符 + media 清单；未播放/VoiceInfo
  缺失/解码失败降级 [语音] 文本占位
- memory 侧零改动兼容：media-analyzer loadAudio 实际支持绝对路径白名单内
  直读（旧注释残留误导）；后台 ASR 登记即解析与 qq 全同构，DSH 经
  chat_media_get 读转写文本

发送链（AI 发语音，spike 六轮真机定案）：
- 关键发现：PC 微信语音气泡通道存在——UIA「发语音 (按住右 Alt)」按钮
  鼠标长按→松手浮层→点发送→DB 落 type=语音；键盘右 Alt 注入无效，
  外放拾音被 AEC 裁剪不可用
- wxsend _quick_send_voice_one：VB-Cable 切默认录音设备（PolicyConfig
  COM）→ 长按按钮同步播放 wav（sounddevice 指定 CABLE Input）→ 浮层点
  发送 → finally 恢复原设备；未装 VB-Cable 显式 vb_cable_missing
- server.py POST /send-voice（只收本地路径，memory 资产唯一份不删）
- 桥 send_voice handler：fileRef 白名单 mediaFileRoots + 仅 wav 校验
- gateway wx send-voice passthrough 桩（七动作 1:1，convertSend voice
  分支平台无关零改动）

其它：
- wx-chat 预设：接收自动转写口径 + chat_voice_send 协议；RUNBOOK §14
- 依赖：Python310 +sounddevice 0.5.6；测试 bridge 22/22（新增 send_voice
  handler 用例）；>55s wav 拒绝（60s 上限+25s 投递超时）
'@ | Select-Object -First 2

Set-Location C:\agent-gateway
git add -A
git commit -m @'
feat(wx): 语音发送接入媒体管道（send_voice 模块 + 七动作装配）

- adapter-tools/wx：send-voice passthrough 模块注册（七动作 1:1，孤儿检测
  测试同步）；convertSend voice 分支平台无关零改动（本地绝对路径直达桥侧）
- test-media-send：wx 平台 chat_voice_send 路由用例（断言 send_voice 透传）
- test-qq-tools：wx 七动作断言同步
'@ | Select-Object -First 2

Write-Output '[3] 提交完成'

@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title wx AI 启动器（driver + bridge）
rem 2026-11-29: wx-bridge launcher (微信检查 -> driver(8377) -> bridge(3200)).
set "PYTHON=C:\Users\user\AppData\Local\Programs\Python\Python310\python.exe"
set "NODE=C:\DeepSeekHarness\node\node.exe"
set "ROOT=%~dp0"

echo ============================================================
echo   wx AI 启动器
echo   顺序: 微信检查 - driver(8377, 读 DB/UIA) - bridge(3200, 轮询上行)
echo ============================================================
echo.

rem 微信必须已登录运行：driver 读写微信 DB、UIA 长按发送都依赖微信窗口。
tasklist /FI "IMAGENAME eq Weixin.exe" /NH 2>nul | find /I "Weixin.exe" >nul
if errorlevel 1 (
  tasklist /FI "IMAGENAME eq WeChat.exe" /NH 2>nul | find /I "WeChat.exe" >nul
  if errorlevel 1 (
    echo [1/3] [未运行] 微信
    echo.
    echo       driver 需要微信已登录（DB 读取 + UIA 发送），请在 PC 微信
    echo       完成登录后重新运行本脚本。
    echo.
    pause
    exit /b 1
  )
)
echo [1/3] 微信正在运行  OK

call :portup 8377
if not errorlevel 1 (
  echo [2/3] driver 已在运行  OK（跳过启动）
) else (
  if not exist "%ROOT%driver\server.py" (
    echo [失败] 找不到 %ROOT%driver\server.py
    pause
    exit /b 1
  )
  echo [2/3] 启动 driver（8377），输出写入 state\driver-stdout.log
  cd /d "%ROOT%driver"
  rem 群消息唤醒（2026-11-29 socialV2 同构）：判定权威已迁桥接侧唤醒引擎
  rem （chat/wake.js，qq 同构——8 触发器判定+限频+沉睡保护），require_at 必须
  rem 关闭让群消息全部上行到桥，由桥判定后才投递 gateway（未命中不上行）。
  rem bot 名默认从微信 DB 自动拉（get_self_info，qq get_login_info 同款零配置）。
  rem 群白名单由 bridge config.json allowGroup 统一裁决，driver 侧留空（全放行）。
  set "WX_BOT_NICKNAME="
  set "WX_REQUIRE_AT=off"
  start "wx-driver" cmd /k ""%PYTHON%" server.py >> "%ROOT%state\driver-stdout.log" 2> "%ROOT%state\driver-stderr.log""
)

call :portup 3200
if not errorlevel 1 (
  echo [3/3] bridge 已在运行  OK（跳过启动）
) else (
  if not exist "%ROOT%src\bridge.js" (
    echo [失败] 找不到 %ROOT%src\bridge.js
    pause
    exit /b 1
  )
  echo [3/3] 启动 bridge（3200，2s 轮询 driver 上行 gateway），输出写入 state\bridge-stdout.log
  cd /d "%ROOT%"
  rem 2026-12-05 审计 P1-1：改经 run-bridge-loop.bat 循环启动——bridge 崩溃 5s 自动拉起
  rem （原一次性 cmd /k，主循环外异常即永久下线）。
  start "wx-bridge" cmd /k "call "%ROOT%scripts\run-bridge-loop.bat" "%NODE%""
)

echo.
echo ============================================================
echo   driver HTTP   http://127.0.0.1:8377（/health）
echo   bridge        http://127.0.0.1:3200
echo   gateway/DSH/memory 由各自进程独立管理（不在本脚本范围）
echo ============================================================
echo.
echo 服务在独立窗口运行，关窗口即停对应服务。
echo 按任意键关闭本窗口（不影响已启动的服务）。
pause >nul
exit /b 0

:portup
netstat -ano -p TCP | findstr "LISTENING" | findstr /C:":%1 " >nul
if errorlevel 1 exit /b 1
exit /b 0

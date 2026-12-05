@echo off
chcp 65001 >nul
rem 2026-12-05 审计 P1-1：bridge 崩溃自动重启循环（qq-bridge start-bridge.bat :loop 同款移植）。
rem start.bat 以独立窗口启动本脚本；bridge 退出（含 uncaughtException process.exit(1)）
rem 后 5 秒拉起，不再无人值守下线。日志重定向沿用原 start.bat 的路径。
cd /d "%~dp0.."
set "NODE=%~1"
if "%NODE%"=="" set "NODE=C:\DeepSeekHarness\node\node.exe"

:loop
"%NODE%" src\bridge.js >> state\bridge-stdout.log 2> state\bridge-stderr.log
set code=%errorlevel%
echo [%date% %time%] bridge exited (code %code%), restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop

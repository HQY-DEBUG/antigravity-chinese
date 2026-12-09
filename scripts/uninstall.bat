@echo off
rem Antigravity 简体中文汉化套件：一键还原英文原版
rem 可选参数 --skip-process-check（跳过进程检查，仅用于测试或自动化）
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0.."
title Antigravity 简体中文汉化 - 还原英文原版

set "SKIP_PROCESS_CHECK=0"
for %%A in (%*) do (
    if /I "%%~A"=="--skip-process-check" set "SKIP_PROCESS_CHECK=1"
)

echo ==============================================
echo   Antigravity 简体中文汉化 - 还原英文原版
echo ==============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org
    goto :fail
)

if "%SKIP_PROCESS_CHECK%"=="1" goto :restore
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if errorlevel 1 goto :restore
echo 检测到 Antigravity 正在运行。还原前必须先关闭它，会中断正在进行的对话与任务。
choice /C YN /M "是否现在强制关闭 Antigravity"
if errorlevel 2 (
    echo 已取消。请手动完全退出 Antigravity 后重新运行本脚本。
    goto :fail
)
taskkill /IM Antigravity.exe /T /F >nul 2>nul
timeout /t 3 /nobreak >nul

:restore
node bin\agy-zh.mjs restore
if errorlevel 1 (
    echo.
    echo [错误] 还原失败，请查看上方提示。
    goto :fail
)

node bin\agy-zh.mjs auto-patch disable >nul 2>nul

echo.
echo 还原完成。已清理自动守护任务，重新启动 Antigravity 后即为英文原版。
echo.
pause
exit /b 0

:fail
echo.
pause
exit /b 1

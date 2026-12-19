@echo off
rem Antigravity 简体中文汉化套件：一键安装脚本
rem 用法：双击运行；可选参数 --skip-plugin（不安装插件）、--skip-process-check（跳过进程检查，仅用于测试或自动化）
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0.."
title Antigravity 简体中文汉化 - 一键安装

set "SKIP_PLUGIN=0"
set "SKIP_PROCESS_CHECK=0"
for %%A in (%*) do (
    if /I "%%~A"=="--skip-plugin" set "SKIP_PLUGIN=1"
    if /I "%%~A"=="--skip-process-check" set "SKIP_PROCESS_CHECK=1"
)

echo ==============================================
echo   Antigravity 简体中文汉化 - 一键安装
echo ==============================================
echo.

rem ---- 1. 检查 Node.js ----
where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org
    goto :fail
)
for /f "delims=" %%V in ('node -v') do set "NODE_VERSION=%%V"
echo [1/4] Node.js 版本：%NODE_VERSION%

rem ---- 2. 安装 Antigravity 插件 ----
if "%SKIP_PLUGIN%"=="1" (
    echo [2/4] 已跳过插件安装
    goto :after_plugin
)
where agy >nul 2>nul
if errorlevel 1 (
    echo [2/4] 未找到 agy 命令，跳过插件安装。可稍后手动执行：agy plugin install "%CD%"
    goto :after_plugin
)
echo [2/4] 正在安装/更新 Antigravity 插件...
agy plugin uninstall antigravity-chinese >nul 2>nul
agy plugin install "%CD%"
if errorlevel 1 (
    echo [提示] 插件安装未成功，可能已安装过。将继续汉化客户端。
)
:after_plugin

rem ---- 3. 确认 Antigravity 已退出 ----
if "%SKIP_PROCESS_CHECK%"=="1" goto :patch
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if errorlevel 1 goto :patch
echo.
echo [3/4] 检测到 Antigravity 正在运行。修改 app.asar 前必须先关闭它。
echo       关闭会中断正在进行的对话与任务，请先保存好工作。
choice /C YN /M "是否现在强制关闭 Antigravity"
if errorlevel 2 (
    echo 已取消。请手动完全退出 Antigravity（含右下角托盘图标）后重新运行本脚本。
    goto :fail
)
taskkill /IM Antigravity.exe /T /F >nul 2>nul
timeout /t 3 /nobreak >nul
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if not errorlevel 1 (
    echo [错误] 无法关闭 Antigravity，请手动退出后重试。
    goto :fail
)

rem ---- 4. 备份并注入汉化 ----
:patch
echo.
echo [4/4] 正在备份并注入中文汉化...
node bin\agy-zh.mjs install
if errorlevel 1 (
    echo.
    echo [错误] 汉化安装失败，请查看上方提示。
    goto :fail
)
echo.
node bin\agy-zh.mjs verify
if errorlevel 1 (
    echo.
    echo [错误] 完整性自检未通过。可运行 scripts\uninstall.bat 还原英文原版。
    goto :fail
)

echo.
echo [5/5] 正在启用版本更新自动重汉化守护（退出即盯防 + 每 5 分钟后台静默检测）...
node bin\agy-zh.mjs auto-patch enable
node bin\agy-zh.mjs launcher >nul 2>nul

echo.
echo ==============================================
echo   安装完成！请重新启动 Antigravity 使汉化生效。
echo   已启用三重防失效机制：
echo   1) 升级重启时退出盯防自动抢先重汉化
echo   2) 桌面已生成“Antigravity (中文启动)”快捷方式
echo   3) 后台每 5 分钟无窗口巡检兜底
echo   还原英文原版：运行 scripts\uninstall.bat
echo ==============================================
echo.
pause
exit /b 0

:fail
echo.
pause
exit /b 1

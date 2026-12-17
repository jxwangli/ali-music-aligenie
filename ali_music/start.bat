@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动天猫精灵本地音乐服务...
python server.py
pause

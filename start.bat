@echo off
chcp 65001 >nul
title Game Center FIFA
cd /d "%~dp0"
node --no-warnings server.js
echo.
echo Server stopped.
pause

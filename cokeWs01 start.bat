@echo off
title cokeWs
cd /d "%~dp0"
SET UV_THREADPOOL_SIZE=8
node index.js
pause

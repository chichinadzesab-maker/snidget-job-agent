@echo off
rem Double-click to open the Job Agent control panel in your browser.
cd /d "%~dp0"
title Job Agent (keep this window open, close it to stop)
node --disable-warning=ExperimentalWarning src\ui\server.ts
pause

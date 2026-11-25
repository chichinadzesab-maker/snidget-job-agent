@echo off
REM Starts the online version (Scoutly) on this PC for testing. No accounts needed.
cd /d "%~dp0"
if not exist node_modules (echo Installing once... & call npm install)
node --disable-warning=ExperimentalWarning src/main.ts preview
pause

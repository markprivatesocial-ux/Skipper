@echo off
cd /d "%~dp0.."
set NODE=node
if exist runtime\node.exe set NODE=runtime\node.exe
"%NODE%" scripts\speed-test.js
pause

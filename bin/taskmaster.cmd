@echo off
setlocal
set "NODE_OPTIONS="
set "NODE_PATH="
node.exe "%~dp0..\src\cli.mjs" %*
exit /b %errorlevel%

@echo off
setlocal
set "NODE_HOME=%~dp0..\tools\node\current"
set "PATH=%NODE_HOME%;%PATH%"
if "%~1"=="" (
  echo Usage: scripts\use-node.cmd ^<command^> [args...]
  echo Example: scripts\use-node.cmd npm run dev
  exit /b 1
)
%*

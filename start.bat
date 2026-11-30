@echo off
REM Djari sur cet ordinateur (Windows) : double-cliquez sur ce fichier.
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Djari a besoin de Node.js 20 ou plus recent : https://nodejs.org ^(version LTS^), puis relancez.
  pause
  exit /b 1
)
node scripts\start.mjs
pause

@echo off
setlocal
cd /d %~dp0
where node >nul 2>nul || (echo Node.js 20+ is required. & pause & exit /b 1)
if not exist .env copy .env.example .env
if not exist node_modules (
  echo Installing dependencies...
  call npm install || (echo npm install failed. Check internet/npm configuration. & pause & exit /b 1)
)
echo Setup complete.
echo Start with: npm start
echo Open: http://localhost:3000
pause

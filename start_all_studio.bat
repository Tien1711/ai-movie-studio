@echo off
chcp 65001 >nul
setlocal

set "BASE_DIR=%~dp0"
if "%BASE_DIR:~-1%"=="\" set "BASE_DIR=%BASE_DIR:~0,-1%"
cd /d "%BASE_DIR%"

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

set "PYTHON_EXE=C:\Users\Admin\AppData\Local\Programs\Python\Python310\python.exe"
if not exist "%PYTHON_EXE%" set "PYTHON_EXE=python"

set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

echo ================================================================
echo  AI Movie Studio - Khoi dong Gateway + Web Studio (Man hinh chinh)
echo ================================================================
echo.

echo [1/3] Kiem tra va khoi dong Muse Browser Gateway (cong 18787)...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 18787 -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 } else { exit 1 }"
if errorlevel 1 (
    start "AI Movie Studio - Muse Browser Gateway" /min /D "%BASE_DIR%" cmd /k ""%NODE_EXE%" --env-file=.env scripts\muse_browser_gateway.mjs"
    ping -n 3 127.0.0.1 >nul
) else (
    echo       Gateway 18787 dang chay san.
)

if /I "%~1"=="production" goto production
echo [2/3] Kiem tra va khoi dong AI Movie Studio Web Server (cong 8000)...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 } else { exit 1 }"
if errorlevel 1 (
    start "AI Movie Studio - Web Server" /min /D "%BASE_DIR%" cmd /k ""%PYTHON_EXE%" app.py"
) else (
    echo       Studio 8000 dang chay san.
)

echo [3/3] Dang cho AI Movie Studio san sang tren cong 8000...
powershell -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { $c = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 }; Start-Sleep -Seconds 1 }; exit 1"
if errorlevel 1 (
    echo [LOI] Studio chua len cong 8000 sau 30 giay. Hay xem cua so "AI Movie Studio - Web Server" duoi Taskbar!
    pause
    exit /b 1
)

set "STUDIO_PYTHON=%PYTHON_EXE%"
start "Muse worker recovery" /min "%NODE_EXE%" --env-file=.env scripts\muse_pool_watch.mjs 8000 "%BASE_DIR%" --supervise
call :wait_workers 8000
if errorlevel 1 echo [CANH BAO] Kiem tra phien ban va ket noi Muse o tren. Studio van mo de xem du an.
set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
set "CHROME_FLAGS=--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion"

echo Dang mo http://127.0.0.1:8000 ...
if exist "%CHROME%" (
    start "" "%CHROME%" %CHROME_FLAGS% --profile-directory="Default" "http://127.0.0.1:8000"
) else (
    start "" "http://127.0.0.1:8000"
)
endlocal
exit /b 0

:production
set "RELEASE=%STUDIO_RELEASE_DIR%"
if not defined RELEASE set "RELEASE=E:\AI-Movie-Studio-Production"
if not exist "%RELEASE%\app.py" (
    echo [LOI] Khong tim thay ban Studio 8001 tai %RELEASE%
    exit /b 1
)
set "PORT=8001"
set "STUDIO_HOST=127.0.0.1"
set "TEMP=%RELEASE%\workspace"
set "TMP=%TEMP%"
curl.exe -s -o NUL --max-time 5 http://127.0.0.1:8001/api/health
if errorlevel 1 (
    start "AI Movie Studio 8001" /min /D "%RELEASE%" "%PYTHON_EXE%" -m dotenv -f "%BASE_DIR%\.env" run --no-override -- "%PYTHON_EXE%" app.py
    ping -n 6 127.0.0.1 >nul
)
set "STUDIO_PYTHON=%PYTHON_EXE%"
start "Muse worker recovery" /min "%NODE_EXE%" --env-file=.env scripts\muse_pool_watch.mjs 8001 "%RELEASE%" --supervise
call :wait_workers 8001
if errorlevel 1 (
    echo Studio chua san sang. Xem cac loi phia tren truoc khi dung phim.
    pause
    exit /b 1
)
start "" "http://127.0.0.1:8001/"
endlocal
exit /b 0

:wait_workers
setlocal
set "MUSE_RECOVER_ONLY=1"
call "%BASE_DIR%\start_muse_browsers_silent.bat"
"%PYTHON_EXE%" scripts\check_muse_ready.py --port %1 --wait 60
if not errorlevel 1 exit /b 0
rem Allow the extension to recover its existing tab.
"%PYTHON_EXE%" scripts\check_muse_ready.py --port %1 --wait 35
exit /b %errorlevel%

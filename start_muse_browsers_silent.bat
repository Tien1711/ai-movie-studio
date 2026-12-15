@echo off
chcp 65001 >nul
setlocal
rem Never spawn another tab to recover an already open Muse document.
if /I "%~1"=="--repair-stalled" exit /b 0

echo ================================================================
echo  AI Movie Studio - Mo Muse tren cac Chrome profile
echo  - KHONG tat trinh duyet Chrome ca nhan dang mo!
echo  - Kiem tra 5 profile: 1234, 1231, a, 1232, 1233
echo  - Tai su dung tab Muse va giu nguyen ban nhap
echo ================================================================
echo.

set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" (
    echo [LOI] Khong tim thay chrome.exe!
    pause
    exit /b 1
)

set "FLAGS=--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion --window-size=1100,800"

echo Dang chon tab Muse va mo cac profile con thieu...
pushd "%~dp0" || exit /b 1
set "ENV_FLAG="
if exist ".env" set "ENV_FLAG=--env-file=.env"
for /f "delims=" %%P in ('node %ENV_FLAG% scripts\muse_worker_profiles.mjs') do (
    start "" "%CHROME%" %FLAGS% --profile-directory="Profile %%P"
    ping -n 2 127.0.0.1 >nul
)
popd
echo Da gui lenh mo. Xem trang thai ket noi trong Studio.
endlocal

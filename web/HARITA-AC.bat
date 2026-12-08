@echo off
rem Harita sayfasini Microsoft Edge'de acar (Web Serial icin Edge/Chrome gerekli)
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if exist "%EDGE%" (
  start "" "%EDGE%" "%~dp0index.html"
) else (
  start "" msedge "%~dp0index.html"
)

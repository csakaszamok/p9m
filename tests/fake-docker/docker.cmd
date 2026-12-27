@echo off
rem The stand-in for docker beside this, run by the sh of Git (tests/launcher.ps1)
setlocal
set "HERE=%~dp0"
"%P9M_TEST_SH%" "%HERE:\=/%docker" %*

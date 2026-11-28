@echo off
setlocal
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" -B run_local.py %*
) else (
    where uv >nul 2>&1
    if errorlevel 1 (
        echo Install the Python dependencies as described in README.md, then start Fieldshift again.
        exit /b 1
    )
    uv run --no-project --python 3.12 --with-requirements requirements.txt python -B run_local.py %*
)
exit /b %errorlevel%

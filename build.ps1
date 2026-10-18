# Builds dist\ClipQueue.exe (one file, no console).
# Optional keys.json next to this script is bundled as the built-in API keys:
# {"tiktok_client_key": "", "tiktok_client_secret": "", "google_client_id": "", "google_client_secret": ""}
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$venv = Join-Path $PSScriptRoot ".build-venv"
if (-not (Test-Path "$venv\Scripts\python.exe")) {
    python -m venv $venv
    & "$venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q pyinstaller==6.11.1
}

$args = @("--noconfirm", "--clean", "--onefile", "--windowed", "--name", "ClipQueue",
          "--icon", "clipqueue.ico", "--add-data", "web;web",
          "--distpath", "dist", "--workpath", "build", "--specpath", "build")
if (Test-Path "keys.json") {
    $args += @("--add-data", "$PSScriptRoot\keys.json;.")
    Write-Host "Bundling keys.json"
} else {
    Write-Host "No keys.json: the build will ask users for their own API keys"
}
# --specpath moves relative paths, so pass absolute ones
$args = $args -replace '^web;web$', "$PSScriptRoot\web;web" -replace '^clipqueue\.ico$', "$PSScriptRoot\clipqueue.ico"
& "$venv\Scripts\python.exe" -m PyInstaller @args ClipQueue.pyw
Get-Item dist\ClipQueue.exe | Select-Object Name, Length, LastWriteTime

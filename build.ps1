# Builds dist\ClipQueue.exe (one file, no console).
# Optional keys.json next to this script is bundled as the built-in API keys:
# {"tiktok_client_key": "", "tiktok_client_secret": "", "tiktok_relay_url": "", "google_client_id": "", "google_client_secret": ""}
# The TikTok client secret is never bundled (see below); tiktok_client_secret only serves runs from source.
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
    # TikTok forbids shipping the client secret in an open-source app: the exe gets the client key
    # and "tiktok_relay_url" (relay/worker.js adds the secret on the server side) instead.
    $keys = Get-Content "keys.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $keys.PSObject.Properties.Remove("tiktok_client_secret")
    if ($keys.tiktok_client_key -and -not $keys.tiktok_relay_url) {
        Write-Warning "keys.json has no tiktok_relay_url: TikTok sign-in will not work in this build"
    }
    $keyDir = Join-Path $PSScriptRoot ".build-keys"
    New-Item -ItemType Directory -Force $keyDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $keyDir "keys.json"), ($keys | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
    $args += @("--add-data", "$keyDir\keys.json;.")
    Write-Host "Bundling keys.json without the TikTok client secret"
} else {
    Write-Host "No keys.json: the build will ask users for their own API keys"
}
# --specpath moves relative paths, so pass absolute ones
$args = $args -replace '^web;web$', "$PSScriptRoot\web;web" -replace '^clipqueue\.ico$', "$PSScriptRoot\clipqueue.ico"
& "$venv\Scripts\python.exe" -m PyInstaller @args ClipQueue.pyw
Get-Item dist\ClipQueue.exe | Select-Object Name, Length, LastWriteTime

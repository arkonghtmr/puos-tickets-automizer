$ErrorActionPreference = "Stop"

Write-Host "=== PUOS Tickets Extension Updater (GitHub) ===" -ForegroundColor Cyan

$baseDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$currentDir = Join-Path $baseDir "current"
$cfgPath = Join-Path $currentDir "github.json"

if (-not (Test-Path $cfgPath)) {
    Write-Host "[ERROR] File current\github.json not found!" -ForegroundColor Red
    exit 1
}

$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$repo = ([string]$cfg.repo).Trim()
$branch = if ($cfg.branch) { ([string]$cfg.branch).Trim() } else { "main" }
$subPath = if ($null -ne $cfg.path) { ([string]$cfg.path).Trim("/", "\") } else { "current" }

if (-not $repo -or $repo -notmatch "/") {
    Write-Host "[ERROR] Set your GitHub repo in current\github.json first (example: username/puos-tickets-automizer)" -ForegroundColor Red
    exit 1
}

$zipUrl = "https://github.com/$repo/archive/refs/heads/$branch.zip"
$tmpDir = Join-Path $env:TEMP ("puos_update_" + [guid]::NewGuid().ToString("N"))
$zipFile = Join-Path $tmpDir "repo.zip"
New-Item -ItemType Directory -Path $tmpDir | Out-Null

try {
    Write-Host "Downloading $zipUrl ..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipFile -UseBasicParsing
    Expand-Archive -Path $zipFile -DestinationPath $tmpDir -Force

    $rootDir = Get-ChildItem -Path $tmpDir -Directory | Select-Object -First 1
    $srcDir = if ($subPath) { Join-Path $rootDir.FullName $subPath } else { $rootDir.FullName }

    if (-not (Test-Path (Join-Path $srcDir "manifest.json"))) {
        throw "manifest.json not found in $srcDir"
    }

    $remoteCfgPath = Join-Path $srcDir "github.json"
    Copy-Item -Path (Join-Path $srcDir "*") -Destination $currentDir -Recurse -Force
    if (Test-Path $remoteCfgPath) {
        $remoteCfg = Get-Content $remoteCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not ([string]$remoteCfg.repo).Trim()) {
            $cfg | ConvertTo-Json | Set-Content -Path $cfgPath -Encoding UTF8
        }
    }

    $newVer = (Get-Content (Join-Path $currentDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
    Write-Host ""
    Write-Host "OK! Updated to version v$newVer." -ForegroundColor Green
    Write-Host "Now click the Reload button directly inside the extension panel in your browser." -ForegroundColor Cyan
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    if (Test-Path $tmpDir) {
        Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
    }
}

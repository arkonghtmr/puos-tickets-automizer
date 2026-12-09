$ErrorActionPreference = "Stop"

$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-ExactBytes([System.IO.Stream]$stream, [int]$count) {
    $buffer = New-Object byte[] $count
    $offset = 0
    while ($offset -lt $count) {
        $read = $stream.Read($buffer, $offset, $count - $offset)
        if ($read -le 0) { return $null }
        $offset += $read
    }
    return $buffer
}

function Send-NativeMessage($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 6
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $lenBytes = [BitConverter]::GetBytes([uint32]$bytes.Length)
    $stdout.Write($lenBytes, 0, 4)
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

try {
    $lenBytes = Read-ExactBytes $stdin 4
    if (-not $lenBytes) { exit 0 }
    $msgLen = [BitConverter]::ToUInt32($lenBytes, 0)
    if ($msgLen -le 0 -or $msgLen -gt 1048576) {
        Send-NativeMessage @{ ok = $false; error = "Invalid message length" }
        exit 0
    }
    $msgBytes = Read-ExactBytes $stdin ([int]$msgLen)
    $msgJson = [System.Text.Encoding]::UTF8.GetString($msgBytes)
    $req = $msgJson | ConvertFrom-Json

    if ($req.action -eq "ping") {
        Send-NativeMessage @{ ok = $true; ready = $true }
        exit 0
    }

    if ($req.action -eq "update") {
        $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
        $baseDir = Split-Path -Parent $scriptDir
        $currentDir = Join-Path $baseDir "current"
        $cfgPath = Join-Path $currentDir "github.json"

        $cfgRepo = ""
        $cfgBranch = "main"
        $cfgPathSub = "current"
        if (Test-Path $cfgPath) {
            $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($cfg.repo) { $cfgRepo = ([string]$cfg.repo).Trim() }
            if ($cfg.branch) { $cfgBranch = ([string]$cfg.branch).Trim() }
            if ($null -ne $cfg.path) { $cfgPathSub = ([string]$cfg.path).Trim("/", "\") }
        }

        $repoName = if ($req.repo) { ([string]$req.repo).Trim() } else { $cfgRepo }
        $branch = if ($req.branch) { ([string]$req.branch).Trim() } else { $cfgBranch }
        $subPath = if ($null -ne $req.path -and ([string]$req.path).Trim()) { ([string]$req.path).Trim("/", "\") } else { $cfgPathSub }

        if (-not $repoName -or $repoName -notmatch "/") {
            throw "Repository not configured"
        }

        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $zipUrl = "https://github.com/$repoName/archive/refs/heads/$branch.zip"
        $tmpDir = Join-Path $env:TEMP ("puos_upd_" + [guid]::NewGuid().ToString("N"))
        $zipFile = Join-Path $tmpDir "repo.zip"
        New-Item -ItemType Directory -Path $tmpDir | Out-Null

        try {
            Invoke-WebRequest -Uri $zipUrl -OutFile $zipFile -UseBasicParsing
            Expand-Archive -Path $zipFile -DestinationPath $tmpDir -Force
            $rootDir = Get-ChildItem -Path $tmpDir -Directory | Select-Object -First 1
            $srcDir = if ($subPath) { Join-Path $rootDir.FullName $subPath } else { $rootDir.FullName }
            if (-not (Test-Path (Join-Path $srcDir "manifest.json"))) {
                throw "manifest.json not found in downloaded archive"
            }

            if (-not (Test-Path $currentDir)) {
                New-Item -ItemType Directory -Path $currentDir | Out-Null
            }
            Copy-Item -Path (Join-Path $srcDir "*") -Destination $currentDir -Recurse -Force

            $newVer = (Get-Content (Join-Path $currentDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
            Send-NativeMessage @{ ok = $true; version = [string]$newVer }
        } finally {
            if (Test-Path $tmpDir) {
                Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
            }
        }
        exit 0
    }

    Send-NativeMessage @{ ok = $false; error = "Unknown action" }
} catch {
    Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
}

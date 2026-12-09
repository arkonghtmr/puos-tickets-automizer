$ErrorActionPreference = "Stop"

$updaterDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostCmd = Join-Path $updaterDir "native_host.cmd"
$manifestPath = Join-Path $updaterDir "com.puos.tickets_updater.json"

$manifestObj = @{
    name = "com.puos.tickets_updater"
    description = "PUOS Tickets Extension Auto-Updater"
    path = $hostCmd
    type = "stdio"
    allowed_origins = @("chrome-extension://mphcojodjommhkkfpniljdclhfnpnmoa/")
}

$manifestObj | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8

$regKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.puos.tickets_updater",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.puos.tickets_updater",
    "HKCU:\Software\Yandex\YandexBrowser\NativeMessagingHosts\com.puos.tickets_updater"
)

foreach ($key in $regKeys) {
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name "(Default)" -Value $manifestPath
}

Write-Host "OK! PUOS Auto-updater registered for Chrome, Edge and Yandex Browser." -ForegroundColor Green
Write-Host "Host manifest: $manifestPath"
Write-Host "Now you can update the extension in 1 click directly inside your browser!" -ForegroundColor Cyan

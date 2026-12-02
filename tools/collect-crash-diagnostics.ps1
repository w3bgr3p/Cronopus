# Collect evidence on the affected server without changing application settings.
[CmdletBinding()]
param(
    [ValidateRange(1, 90)][int]$Days = 7,
    [string]$OutputDirectory = (Join-Path $env:TEMP ('Cronopus-diagnostics-' + (Get-Date -Format 'yyyyMMdd-HHmmss')))
)
$ErrorActionPreference = 'Stop'
$null = New-Item -ItemType Directory -Path $OutputDirectory -Force
$report = Join-Path $OutputDirectory 'diagnostics.txt'
function Section([string]$Name, [scriptblock]$Read) {
    Add-Content -LiteralPath $report -Encoding UTF8 -Value "`r`n=== $Name ==="
    try { (& $Read | Format-List | Out-String -Width 240) | Add-Content -LiteralPath $report -Encoding UTF8 }
    catch { Add-Content -LiteralPath $report -Encoding UTF8 -Value $_.Exception.Message }
}
Section 'Collection time' { Get-Date -Format o; [TimeZoneInfo]::Local.Id; "Lookback days: $Days" }
Section 'Operating system and memory (current, not crash-time)' {
    Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, OSArchitecture,
        LastBootUpTime, TotalVisibleMemorySize, FreePhysicalMemory, TotalVirtualMemorySize, FreeVirtualMemory
    Get-CimInstance Win32_ComputerSystem | Select-Object AutomaticManagedPagefile, TotalPhysicalMemory
    Get-CimInstance Win32_PageFileUsage | Select-Object Name, AllocatedBaseSize, CurrentUsage, PeakUsage
    Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory |
        Select-Object AvailableMBytes, CommittedBytes, CommitLimit, PercentCommittedBytesInUse
}
Section 'Cronopus processes (current)' {
    Get-Process -Name Cronopus -ErrorAction SilentlyContinue | ForEach-Object {
        [pscustomobject]@{ Id = $_.Id; Path = $_.Path; StartTime = $_.StartTime;
            Version = $_.FileVersion; PrivateBytes = $_.PrivateMemorySize64;
            WorkingSetBytes = $_.WorkingSet64; Threads = $_.Threads.Count; Handles = $_.HandleCount }
    }
}
Section 'Application crash events' {
    Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddDays(-$Days);
        Id = @(1000, 1001, 1002, 1026) } -ErrorAction Stop |
        Where-Object { $_.Message -match '(?i)Cronopus|z3nDash' } |
        Select-Object -First 100 TimeCreated, Id, ProviderName, Message
}
Section 'System memory exhaustion events (crash-time evidence)' {
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = (Get-Date).AddDays(-$Days);
        Id = 2004; ProviderName = 'Microsoft-Windows-Resource-Exhaustion-Detector' } -ErrorAction Stop |
        Select-Object -First 30 TimeCreated, Id, Message
}
Section 'Existing crash dump settings (read only)' {
    Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps\Cronopus.exe' |
        Select-Object DumpFolder, DumpCount, DumpType
}
Section 'Existing dump files (not copied)' {
    Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'CrashDumps') -Filter 'Cronopus*.dmp' -ErrorAction Stop |
        Select-Object FullName, Length, LastWriteTimeUtc
}
Section 'Executable versions and crash.log' {
    $folders = @((Join-Path $env:LOCALAPPDATA 'Cronopus'))
    $folders += @(Get-Process -Name Cronopus -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Path) { Split-Path -Parent $_.Path }
    })
    foreach ($folder in ($folders | Select-Object -Unique)) {
        $exe = Join-Path $folder 'Cronopus.exe'
        if (Test-Path -LiteralPath $exe) {
            Get-Item -LiteralPath $exe | Select-Object FullName, LastWriteTimeUtc,
                @{Name='Version';Expression={$_.VersionInfo.FileVersion}}
        }
        $crash = Join-Path $folder 'crash.log'
        if (Test-Path -LiteralPath $crash) {
            "Crash log: $crash"
            Get-Content -LiteralPath $crash -Tail 150
        }
    }
}
Write-Output "Report: $report"

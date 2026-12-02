# Cronopus crash evidence

Run on the affected Windows server under the Cronopus user's account:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\collect-crash-diagnostics.ps1
```

The script prints the report path. It writes only that report directory;
it does not restart processes, change schedules, or change Windows settings.
Access failures and absent event records are recorded per section. `-Days 14`
extends the default seven-day event window. Current memory measurements do
not establish memory usage at the time of an earlier crash.

The Windows message "A new guard page for the stack cannot be created"
corresponds to `0xC00000FD` (`STATUS_STACK_OVERFLOW`). A recursive call chain
and exhaustion of system commit are different possible causes. Obtain the
faulting thread stack and crash-time memory evidence before choosing a fix.

If no crash dump exists, an administrator can enable Windows Error Reporting
dumps for Cronopus specifically in a 64-bit PowerShell session:

```powershell
$dumpKey = 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps\Cronopus.exe'
New-Item -Path $dumpKey -Force | Out-Null
New-ItemProperty -Path $dumpKey -Name DumpType -PropertyType DWord -Value 2 -Force | Out-Null
New-ItemProperty -Path $dumpKey -Name DumpCount -PropertyType DWord -Value 3 -Force | Out-Null
```

These commands explicitly change Windows dump settings and are separate from
the read-only collector. They retain the default dump folder and at most three
dumps. Existing application-specific values are overwritten. Save any prior
settings before changing them. At the next crash, look under
`%LOCALAPPDATA%\CrashDumps` for the account running Cronopus, or the configured
`DumpFolder`. Full dumps can be large and contain process data; keep them private.

References: [stack overflow causes](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/debugging-a-stack-overflow),
[WER dump settings](https://learn.microsoft.com/en-us/windows/win32/wer/collecting-user-mode-dumps).
